/**
 * robots.txt parser and matcher following RFC 9309 (https://www.rfc-editor.org/rfc/rfc9309):
 * the group for our product token wins over `*`, the longest matching pattern wins, and `Allow`
 * wins a tie. `*` matches any run of characters and a trailing `$` anchors the end of the path.
 * Also reads `Crawl-delay` and `Content-Signal` (https://contentsignals.org) for one agent.
 */

/** A rule pattern split at its `*` wildcards; `anchored` is true when the pattern ended in a dollar sign. */
type Rule = { allow: boolean; pattern: string; segments: string[]; anchored: boolean };

type Group = {
  agents: string[];
  rules: Rule[];
  crawlDelay: number | null;
  signals: Record<string, string>;
};

export type RobotsRules = { groups: Group[] };

function compilePattern(pattern: string): Pick<Rule, "segments" | "anchored"> {
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  return { segments: body.split("*"), anchored };
}

/**
 * Wildcard match without a regex, so a hostile robots.txt cannot make it backtrack for minutes.
 * The first segment must open the path, later segments must follow in order (taking the earliest
 * hit is always enough), and with `$` the last segment must close the path.
 */
function ruleMatches(rule: Rule, path: string): boolean {
  const { segments, anchored } = rule;
  const first = segments[0] ?? "";
  if (segments.length === 1) return anchored ? path === first : path.startsWith(first);
  if (!path.startsWith(first)) return false;
  let pos = first.length;
  for (const segment of segments.slice(1, -1)) {
    const at = path.indexOf(segment, pos);
    if (at < 0) return false;
    pos = at + segment.length;
  }
  const last = segments[segments.length - 1] ?? "";
  if (anchored) return path.length - last.length >= pos && path.endsWith(last);
  return path.indexOf(last, pos) >= 0;
}

function parseSignals(value: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of value.split(",")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    const val = part.slice(eq + 1).trim().toLowerCase();
    if (key && val) out[key] = val;
  }
  return out;
}

export function parseRobots(text: string): RobotsRules {
  const groups: Group[] = [];
  let current: Group | null = null;
  // True while we are still reading the User-agent lines that open a group.
  let collectingAgents = false;

  for (const rawLine of text.replace(/^﻿/, "").split(/\r\n|\r|\n/)) {
    const hash = rawLine.indexOf("#");
    const line = (hash >= 0 ? rawLine.slice(0, hash) : rawLine).trim();
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (field === "user-agent") {
      if (!collectingAgents || current === null) {
        current = { agents: [], rules: [], crawlDelay: null, signals: {} };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      collectingAgents = true;
      continue;
    }
    if (current === null) continue;

    if (field === "allow" || field === "disallow") {
      collectingAgents = false;
      // An empty Disallow means "nothing is disallowed"; an empty Allow changes nothing either.
      if (value === "") continue;
      current.rules.push({ allow: field === "allow", pattern: value, ...compilePattern(value) });
    } else if (field === "crawl-delay") {
      collectingAgents = false;
      const seconds = Number(value);
      if (value !== "" && Number.isFinite(seconds) && seconds >= 0) current.crawlDelay = seconds;
    } else if (field === "content-signal") {
      collectingAgents = false;
      Object.assign(current.signals, parseSignals(value));
    }
  }
  return { groups };
}

/** Groups for the agent's product token (the part before "/" or a space), else the `*` groups, merged. */
function groupFor(rules: RobotsRules, agent: string): Group {
  const token = (agent.split(/[/\s]/)[0] ?? "").toLowerCase();
  let matching = rules.groups.filter((g) => g.agents.includes(token));
  if (matching.length === 0) matching = rules.groups.filter((g) => g.agents.includes("*"));
  const merged: Group = { agents: [], rules: [], crawlDelay: null, signals: {} };
  for (const g of matching) {
    merged.rules.push(...g.rules);
    merged.crawlDelay ??= g.crawlDelay;
    Object.assign(merged.signals, g.signals);
  }
  return merged;
}

/** `pathWithQuery` is the request path plus its query string, for example `/api/jobs?limit=100`. */
export function robotsAllows(rules: RobotsRules, agent: string, pathWithQuery: string): boolean {
  const target = pathWithQuery.startsWith("/") ? pathWithQuery : `/${pathWithQuery}`;
  let best: Rule | null = null;
  for (const rule of groupFor(rules, agent).rules) {
    if (!ruleMatches(rule, target)) continue;
    if (
      best === null ||
      rule.pattern.length > best.pattern.length ||
      (rule.pattern.length === best.pattern.length && rule.allow && !best.allow)
    ) {
      best = rule;
    }
  }
  return best === null || best.allow;
}

export function crawlDelaySeconds(rules: RobotsRules, agent: string): number | null {
  return groupFor(rules, agent).crawlDelay;
}

/** Content-Signal values (lowercase keys and values) that apply to the agent, for example `{ "ai-input": "no" }`. */
export function contentSignals(rules: RobotsRules, agent: string): Record<string, string> {
  return { ...groupFor(rules, agent).signals };
}
