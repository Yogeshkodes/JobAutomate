import { SubscriptionLimitError } from "../ai/claudeCode/errors.js";
import type { ClaudeCodeRunner } from "../ai/claudeCode/run.js";
import type { Settings } from "../config/settings.js";
import type { SearchTerms } from "./terms.js";
import {
  MAX_FINDS_PER_REQUEST,
  SYSTEM_RULES,
  WebSearchError,
  describeRequest,
  normaliseUrl,
  parseJobLines,
  type JobSearchAi,
  type WebFind,
} from "./webSearch.js";

// A search request can chain many WebSearch and WebFetch turns, so it gets far longer than an AI job.
const REQUEST_TIMEOUT_MS = 600_000;

type RequestKind = "general" | { name: string; domains: string[] };

/** The tool-level allowance of the API path does not exist here, so the prompt asks for it. */
function systemPrompt(maxUses: number): string {
  return `${SYSTEM_RULES}\nUse at most ${maxUses} web searches.`;
}

function errorClass(err: unknown): string {
  return err instanceof Error ? err.name : "unknown error";
}

/**
 * Web search through Claude Code (subscription mode). Same loop and accounting as `createClaudeJobSearch`;
 * a JOB line is accepted only when its URL appeared in a tool result of that request.
 */
export function createClaudeCodeJobSearch(
  runner: ClaudeCodeRunner,
  getSettings: () => Settings,
  log: (line: string) => void = (line) => console.warn(line),
): JobSearchAi {
  async function runRequest(kind: RequestKind, maxUses: number, terms: SearchTerms): Promise<{ finds: WebFind[]; searchesUsed: number }> {
    const res = await runner.run({
      model: getSettings().models.triage,
      systemPrompt: systemPrompt(maxUses),
      content: [{ type: "text", text: describeRequest(kind, terms) }],
      tools: "web",
      priority: "search",
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
    // The billing-relevant count comes first: a refused reply may still have searched.
    const searchesUsed = res.webSearchCalls;
    if (res.refused) return { finds: [], searchesUsed };

    // The URLs the tools really returned, by normalised form. A model-written URL outside this set is never accepted.
    const seen = new Map<string, string>();
    for (const url of res.toolResultUrls) {
      const key = normaliseUrl(url);
      if (key !== null && !seen.has(key)) seen.set(key, url);
    }

    const finds = new Map<string, WebFind>();
    for (const line of parseJobLines(res.text)) {
      const key = normaliseUrl(line.url);
      if (key === null || finds.has(key)) continue;
      const url = seen.get(key);
      if (url === undefined) continue;
      const company = line.company === "" || /^(unknown|n\/a|-)$/i.test(line.company) ? null : line.company;
      finds.set(key, { url, title: line.title || "Job opening", company });
    }
    return { finds: [...finds.values()].slice(0, MAX_FINDS_PER_REQUEST), searchesUsed };
  }

  return {
    async findJobs(plan, terms) {
      const requests: { kind: RequestKind; maxUses: number }[] = [
        ...plan.companies.map((company) => ({ kind: { name: company.name, domains: company.domains }, maxUses: company.maxUses })),
        ...(plan.general ? [{ kind: "general" as const, maxUses: plan.general.maxUses }] : []),
      ];
      // The plan fits the day's budget; a request that used more than it was given takes it out of the later ones.
      const planned = requests.reduce((sum, request) => sum + request.maxUses, 0);

      const finds = new Map<string, WebFind>();
      let searchesUsed = 0;
      let firstError: unknown = null;
      let succeeded = 0;
      for (const request of requests) {
        const maxUses = Math.min(request.maxUses, planned - searchesUsed);
        if (maxUses <= 0) break;
        try {
          const outcome = await runRequest(request.kind, maxUses, terms);
          succeeded += 1;
          searchesUsed += outcome.searchesUsed;
          for (const find of outcome.finds) {
            const key = normaliseUrl(find.url);
            if (key !== null && !finds.has(key)) finds.set(key, find);
          }
        } catch (err) {
          // The limit stops the whole run: further requests would only be refused, and the caller must see it as it is.
          if (err instanceof SubscriptionLimitError) throw err;
          firstError ??= err;
          log(`web search request failed: ${errorClass(err)}`);
        }
      }
      // One failed request keeps the others' finds; when every request failed the caller has to hear about it.
      if (succeeded === 0 && firstError !== null) throw new WebSearchError(firstError, searchesUsed);
      return { finds: [...finds.values()], searchesUsed };
    },
  };
}
