import { beforeEach, describe, expect, test, vi, type Mock } from "vitest";
import { SubscriptionLimitError, ClaudeCodeError } from "../../src/ai/claudeCode/errors.js";
import type { ClaudeCodeCall, ClaudeCodeResult, ClaudeCodeRunner } from "../../src/ai/claudeCode/run.js";
import { LOGIN_GATE_OFF } from "../helpers/fakeClaudeCodeRunner.js";
import { DEFAULT_SETTINGS, type Settings } from "../../src/config/settings.js";
import { emptyProfile, type Profile } from "../../src/profile/schema.js";
import { createClaudeCodeJobSearch } from "../../src/search/claudeCodeSearch.js";
import { deriveSearchTerms, type SearchTerms } from "../../src/search/terms.js";
import { SYSTEM_RULES, WebSearchError, searchesUsedBy, type WebSearchPlan } from "../../src/search/webSearch.js";

const profile: Profile = {
  ...emptyProfile(),
  fullName: "Asha Verma",
  email: "asha.verma@example.com",
  phone: "+91 90000 12345",
  location: "Pune, India",
  skills: ["React", "TypeScript"],
  experience: [{ title: "Frontend Developer", company: "Acme Pvt Ltd", start: "2021-01", end: "Present", highlights: [] }],
};

const GENERAL: WebSearchPlan = { general: { maxUses: 3 }, companies: [] };

function result(r: Partial<ClaudeCodeResult>): ClaudeCodeResult {
  return { structuredOutput: undefined, text: "", toolResultUrls: [], webSearchCalls: 1, refused: false, ...r };
}

type Setup = {
  run: Mock<(call: ClaudeCodeCall) => Promise<ClaudeCodeResult>>;
  ai: ReturnType<typeof createClaudeCodeJobSearch>;
  log: Mock<(line: string) => void>;
  terms: SearchTerms;
  call(n?: number): ClaudeCodeCall;
};

function setup(): Setup {
  const run = vi.fn<(call: ClaudeCodeCall) => Promise<ClaudeCodeResult>>();
  const runner: ClaudeCodeRunner = { run, close: async () => {}, limitedUntil: () => null, setLoginBlock: () => {}, ...LOGIN_GATE_OFF };
  const log = vi.fn<(line: string) => void>();
  const settings: Settings = DEFAULT_SETTINGS;
  return {
    run,
    log,
    ai: createClaudeCodeJobSearch(runner, () => settings, log),
    terms: deriveSearchTerms(profile, settings.search),
    call: (n = 0) => run.mock.calls[n]?.[0] as ClaudeCodeCall,
  };
}

const textOf = (call: ClaudeCodeCall): string =>
  call.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");

describe("what is accepted", () => {
  let t: Setup;
  beforeEach(() => {
    t = setup();
  });

  test("accepts a JOB line only when its URL appeared in a tool result", async () => {
    t.run.mockResolvedValue(
      result({
        toolResultUrls: ["https://jobs.example.com/real"],
        text: [
          "Found two:",
          "JOB https://jobs.example.com/real | Example | Frontend Engineer",
          "JOB https://jobs.example.com/made-up | Example | Backend Engineer",
        ].join("\n"),
      }),
    );
    const out = await t.ai.findJobs(GENERAL, t.terms);
    expect(out.finds).toEqual([{ url: "https://jobs.example.com/real", title: "Frontend Engineer", company: "Example" }]);
  });

  test("matches on the normalised URL but keeps the URL the tool returned", async () => {
    t.run.mockResolvedValue(
      result({
        toolResultUrls: ["https://jobs.example.com/real/#top"],
        text: "JOB https://jobs.example.com/real | Example | Frontend Engineer",
      }),
    );
    const out = await t.ai.findJobs(GENERAL, t.terms);
    expect(out.finds.map((f) => f.url)).toEqual(["https://jobs.example.com/real/#top"]);
  });

  test("drops LinkedIn URLs even when a tool result had them", async () => {
    t.run.mockResolvedValue(
      result({
        toolResultUrls: ["https://www.linkedin.com/jobs/view/1", "https://lnkd.in/abc", "https://jobs.example.com/ok"],
        text: [
          "JOB https://www.linkedin.com/jobs/view/1 | A | One",
          "JOB https://lnkd.in/abc | B | Two",
          "JOB https://jobs.example.com/ok | C | Three",
        ].join("\n"),
      }),
    );
    const out = await t.ai.findJobs(GENERAL, t.terms);
    expect(out.finds.map((f) => f.url)).toEqual(["https://jobs.example.com/ok"]);
  });

  test("a refused request returns no finds but still counts its searches", async () => {
    t.run.mockResolvedValue(
      result({ refused: true, webSearchCalls: 2, toolResultUrls: ["https://jobs.example.com/a"], text: "JOB https://jobs.example.com/a | X | Y" }),
    );
    const out = await t.ai.findJobs(GENERAL, t.terms);
    expect(out).toEqual({ finds: [], searchesUsed: 2 });
  });

  test("a missing company and title fall back like the API path", async () => {
    t.run.mockResolvedValue(
      result({ toolResultUrls: ["https://jobs.example.com/a"], text: "JOB https://jobs.example.com/a | unknown |" }),
    );
    const out = await t.ai.findJobs(GENERAL, t.terms);
    expect(out.finds).toEqual([{ url: "https://jobs.example.com/a", title: "Job opening", company: null }]);
  });

  test("the same URL from two requests is kept once", async () => {
    t.run.mockResolvedValue(
      result({ toolResultUrls: ["https://jobs.example.com/a"], text: "JOB https://jobs.example.com/a | X | Y" }),
    );
    const plan: WebSearchPlan = {
      general: { maxUses: 2 },
      companies: [{ name: "Example", domains: [], maxUses: 2 }],
    };
    const out = await t.ai.findJobs(plan, t.terms);
    expect(t.run).toHaveBeenCalledTimes(2);
    expect(out.finds).toHaveLength(1);
  });

  test("a request keeps at most 15 finds", async () => {
    const urls = Array.from({ length: 20 }, (_, i) => `https://jobs.example.com/${i}`);
    t.run.mockResolvedValue(result({ toolResultUrls: urls, text: urls.map((u) => `JOB ${u} | X | Y`).join("\n") }));
    const out = await t.ai.findJobs(GENERAL, t.terms);
    expect(out.finds).toHaveLength(15);
  });
});

describe("search accounting", () => {
  test("counts WebSearch calls as searchesUsed", async () => {
    const t = setup();
    t.run.mockResolvedValue(result({ webSearchCalls: 2 }));
    const out = await t.ai.findJobs(GENERAL, t.terms);
    expect(out.searchesUsed).toBe(2);
  });

  test("stops issuing requests once the plan's searches are used up", async () => {
    const t = setup();
    t.run.mockResolvedValue(result({ webSearchCalls: 3 }));
    const plan: WebSearchPlan = {
      general: { maxUses: 1 },
      companies: [
        { name: "Alpha", domains: [], maxUses: 2 },
        { name: "Beta", domains: [], maxUses: 2 },
      ],
    };
    // planned = 5; Alpha reports 3, Beta is allowed 2 and reports 3 → 6 ≥ 5, so the general request never runs.
    const out = await t.ai.findJobs(plan, t.terms);
    expect(t.run).toHaveBeenCalledTimes(2);
    expect(out.searchesUsed).toBe(6);
  });

  test("a later request gets only what the earlier ones left", async () => {
    const t = setup();
    t.run.mockResolvedValueOnce(result({ webSearchCalls: 2 })).mockResolvedValueOnce(result({ webSearchCalls: 0 }));
    const plan: WebSearchPlan = { general: { maxUses: 3 }, companies: [{ name: "Alpha", domains: [], maxUses: 2 }] };
    await t.ai.findJobs(plan, t.terms);
    expect(t.call(0).systemPrompt).toContain("Use at most 2 web searches.");
    expect(t.call(1).systemPrompt).toContain("Use at most 3 web searches.");
  });
});

describe("request shape", () => {
  let t: Setup;
  beforeEach(() => {
    t = setup();
    t.run.mockResolvedValue(result({}));
  });

  test("each call is a web, search-priority, 10 minute call on the triage model", async () => {
    const plan: WebSearchPlan = { general: { maxUses: 3 }, companies: [{ name: "Alpha", domains: [], maxUses: 2 }] };
    await t.ai.findJobs(plan, t.terms);
    expect(t.run).toHaveBeenCalledTimes(2);
    for (const n of [0, 1]) {
      const call = t.call(n);
      expect(call.tools).toBe("web");
      expect(call.priority).toBe("search");
      expect(call.timeoutMs).toBe(600_000);
      expect(call.model).toBe(DEFAULT_SETTINGS.models.triage);
      expect(call.jsonSchema).toBeUndefined();
    }
  });

  test("the system prompt adds the search allowance after the shared rules", async () => {
    await t.ai.findJobs(GENERAL, t.terms);
    expect(t.call().systemPrompt).toContain(SYSTEM_RULES);
    expect(t.call().systemPrompt).toContain("Use at most 3 web searches.");
  });

  test("a company request names the careers domains in the prompt", async () => {
    const plan: WebSearchPlan = { general: null, companies: [{ name: "Example Corp", domains: ["careers.example.com", "example.com"], maxUses: 2 }] };
    await t.ai.findJobs(plan, t.terms);
    const prompt = textOf(t.call());
    expect(prompt).toContain("Example Corp");
    expect(prompt).toContain("careers.example.com, example.com");
  });

  test("the prompt carries search criteria and none of the profile's personal details", async () => {
    await t.ai.findJobs(GENERAL, t.terms);
    const everything = `${t.call().systemPrompt}\n${textOf(t.call())}`;
    expect(everything).not.toContain("Asha");
    expect(everything).not.toContain("asha.verma@example.com");
    expect(everything).not.toContain("90000");
  });
});

describe("failures", () => {
  test("one failing request keeps the other finds", async () => {
    const t = setup();
    t.run
      .mockRejectedValueOnce(new ClaudeCodeError("timeout"))
      .mockResolvedValueOnce(
        result({ toolResultUrls: ["https://jobs.example.com/a"], text: "JOB https://jobs.example.com/a | X | Y", webSearchCalls: 1 }),
      );
    const plan: WebSearchPlan = { general: { maxUses: 2 }, companies: [{ name: "Alpha", domains: [], maxUses: 2 }] };
    const out = await t.ai.findJobs(plan, t.terms);
    expect(out.finds).toHaveLength(1);
    expect(out.searchesUsed).toBe(1);
    expect(t.log).toHaveBeenCalledWith("web search request failed: ClaudeCodeError");
  });

  test("all requests failing throws WebSearchError", async () => {
    const t = setup();
    t.run.mockRejectedValue(new ClaudeCodeError("crash"));
    const plan: WebSearchPlan = { general: { maxUses: 2 }, companies: [{ name: "Alpha", domains: [], maxUses: 2 }] };
    const err = await t.ai.findJobs(plan, t.terms).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WebSearchError);
    expect((err as WebSearchError).cause).toBeInstanceOf(ClaudeCodeError);
    expect(t.run).toHaveBeenCalledTimes(2);
  });

  test("a limit stops the run, keeps the limit as the cause and counts the searches already spent", async () => {
    const t = setup();
    const limit = new SubscriptionLimitError(new Date(Date.now() + 3_600_000));
    t.run
      .mockResolvedValueOnce(result({ webSearchCalls: 2 }))
      .mockRejectedValueOnce(limit)
      .mockResolvedValue(result({}));
    const plan: WebSearchPlan = {
      general: { maxUses: 2 },
      companies: [
        { name: "Alpha", domains: [], maxUses: 2 },
        { name: "Beta", domains: [], maxUses: 2 },
      ],
    };
    const err = await t.ai.findJobs(plan, t.terms).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WebSearchError);
    expect(searchesUsedBy(err)).toBe(2);
    expect((err as WebSearchError).cause).toBe(limit);
    expect(t.run).toHaveBeenCalledTimes(2);
  });

  test("a limit on the first request counts no searches", async () => {
    const t = setup();
    const limit = new SubscriptionLimitError(new Date(Date.now() + 3_600_000));
    t.run.mockRejectedValue(limit);
    const err = await t.ai.findJobs(GENERAL, t.terms).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WebSearchError);
    expect(searchesUsedBy(err)).toBe(0);
    expect((err as WebSearchError).cause).toBe(limit);
    expect(t.run).toHaveBeenCalledTimes(1);
  });

  test("the failure log names the error class only", async () => {
    const t = setup();
    t.run.mockRejectedValue(new Error("secret prompt text"));
    await expect(t.ai.findJobs(GENERAL, t.terms)).rejects.toBeInstanceOf(WebSearchError);
    for (const [line] of t.log.mock.calls) expect(line).not.toContain("secret");
  });
});
