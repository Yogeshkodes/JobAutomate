import { SubscriptionLimitError } from "../ai/claudeCode/errors.js";
import type { ClaudeCodeRunner } from "../ai/claudeCode/run.js";
import type { Settings } from "../config/settings.js";
import type { SearchTerms } from "./terms.js";
import {
  MAX_FINDS_PER_REQUEST,
  SYSTEM_RULES,
  describeRequest,
  normaliseUrl,
  parseJobLines,
  runSearchPlan,
  type JobSearchAi,
  type RequestKind,
  type WebFind,
} from "./webSearch.js";

// A search request can chain many WebSearch and WebFetch turns, so it gets far longer than an AI job.
const REQUEST_TIMEOUT_MS = 600_000;

/** The tool-level allowance of the API path does not exist here, so the prompt asks for it. */
function systemPrompt(maxUses: number): string {
  return `${SYSTEM_RULES}\nUse at most ${maxUses} web searches.`;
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
    // The limit stops the whole run (further requests would only be refused). It is wrapped, with the
    // limit as `cause`, so the searches already spent still count toward the daily budget.
    findJobs: (plan, terms) =>
      runSearchPlan(
        plan,
        (kind, maxUses) => runRequest(kind, maxUses, terms),
        log,
        (err) => err instanceof SubscriptionLimitError,
      ),
  };
}
