import type { Board, HitRow, RemoteSourceId, SourceId, SourceState, SourceStatus } from "../search/types.js";
import { REMOTE_SOURCE_IDS } from "../search/types.js";
import { TERM_LABELS, type SearchFormValues, type TermField } from "./searchForm.js";
import type { FieldErrors } from "./setupForm.js";
import { escapeHtml, layout } from "./views.js";

const e = escapeHtml;

/** Name and the one-line terms note (link back, credit, pacing) for each free board. */
export const FREE_BOARDS: Record<RemoteSourceId, { name: string; note: string }> = {
  remotive: {
    name: "Remotive",
    note: "Each job links back to Remotive and names it. Read at most 4 times a day. Its robots.txt blocks the API at the moment, so it stays idle.",
  },
  remoteok: { name: "Remote OK", note: "Each job links back to Remote OK and names it. Read at most every 6 hours." },
  himalayas: {
    name: "Himalayas",
    note: "Credits Himalayas, and you apply only through its own link. Read at most every 2 hours.",
  },
  jobicy: { name: "Jobicy", note: "Credits Jobicy, and you apply only through its own link. Read at most once an hour." },
  arbeitnow: {
    name: "Arbeitnow",
    note: "Free for personal use. Mostly jobs in Europe; your locations filter the rest. Read at most every 3 hours.",
  },
  weworkremotely: {
    name: "We Work Remotely",
    note: "Credits We Work Remotely. If it refuses the request, it is marked blocked and left alone for a day.",
  },
};

const STATUS_TEXT: Record<SourceStatus, string> = {
  ok: "OK",
  not_modified: "no change since the last run",
  blocked: "blocked by the site",
  blocked_robots: "blocked by robots.txt",
  rate_limited: "asked to slow down, waiting",
  error: "failed, will try again later",
  unexpected_shape: "the reply had an unexpected format",
  no_search_terms: "no roles to look for",
  needs_web_search: "needs web search",
};

/** The name shown for a source id: the free board's name, the board's own label, or the id itself. */
export function sourceLabel(id: SourceId, boards: Board[]): string {
  if (id === "websearch") return "Web search";
  if ((REMOTE_SOURCE_IDS as readonly string[]).includes(id)) return FREE_BOARDS[id as RemoteSourceId].name;
  const board = boards.find((b) => `${b.kind}:${b.id}`.toLowerCase() === id.toLowerCase());
  return board?.label ?? id;
}

export type SearchPageView = {
  form: SearchFormValues;
  errors: FieldErrors;
  notice?: string;
  error?: string;
  /** What is used when a list is left empty (from the profile), shown as placeholder text. */
  placeholders: Record<TermField, string[]>;
  /** Companies that can only be searched through web search, listed while web search is off. */
  needsWebSearch: string[];
  sources: (SourceState & { label: string })[];
  finds: HitRow[];
  /** False when the app was started without the search runtime: settings still save, nothing runs. */
  available: boolean;
  running: boolean;
};

function fieldError(errors: FieldErrors, key: string): string {
  const msg = errors[key];
  return msg === undefined ? "" : `<div class="error">${e(msg)}</div>`;
}

/** Every error whose key is `key` or starts with `key.` (board and company lines). */
function groupErrors(errors: FieldErrors, key: string): string {
  return Object.entries(errors)
    .filter(([k]) => k === key || k.startsWith(`${key}.`))
    .map(([, msg]) => `<div class="error">${e(msg)}</div>`)
    .join("");
}

function checkbox(name: string, on: boolean, label: string): string {
  return `<label><input type="checkbox" name="${e(name)}" value="on"${on ? " checked" : ""}> ${e(label)}</label>`;
}

function numberInput(name: string, label: string, value: string, errors: FieldErrors): string {
  return `<label for="${e(name)}">${e(label)}</label>
<input type="number" id="${e(name)}" name="${e(name)}" value="${e(value)}">${fieldError(errors, name)}`;
}

function termsArea(field: TermField, view: SearchPageView): string {
  const placeholder = view.placeholders[field].join("\n");
  return `<label for="${field}">${e(TERM_LABELS[field])}</label>
<textarea id="${field}" name="${field}" placeholder="${e(placeholder)}">${e(view.form[field])}</textarea>${groupErrors(view.errors, field)}`;
}

/** An outside link that opens in a new tab; anything that is not http(s) is shown as plain text. */
function outsideLink(url: string, text: string): string {
  return /^https?:\/\//i.test(url) ? `<a href="${e(url)}" rel="noopener noreferrer" target="_blank">${e(text)}</a>` : e(text);
}

function statusTable(view: SearchPageView): string {
  if (view.sources.length === 0) return "<p>No source has run yet.</p>";
  const rows = view.sources
    .map(
      (s) => `<tr><td>${e(s.label)}</td><td>${e(s.lastStatus ? STATUS_TEXT[s.lastStatus] ?? s.lastStatus : "not run yet")}</td>
<td>${e(s.lastRunAt ?? "")}</td><td>${e(s.nextRunAt ?? "as soon as it is due")}</td><td>${s.foundLastRun}</td><td>${e(s.lastDetail ?? "")}</td></tr>`,
    )
    .join("");
  return `<table><tr><th>Source</th><th>Status</th><th>Last run</th><th>Next run</th><th>Found last run</th><th>Last detail</th></tr>${rows}</table>`;
}

function findsTable(view: SearchPageView): string {
  if (view.finds.length === 0) return "<p>Nothing found yet.</p>";
  const rows = view.finds
    .map((h) => {
      const job = h.status === "admitted" && h.jobId !== null ? `<a href="/jobs/${h.jobId}">Open job</a>` : "";
      return `<tr><td>${e(h.foundAt)}</td><td>${e(h.listing.sourceLabel)}</td><td>${e(h.listing.company)}</td>
<td>${outsideLink(h.listing.url, h.listing.title)}</td><td>${e(h.status)}</td><td>${e(h.reason ?? "")}</td><td>${job}</td></tr>`;
    })
    .join("");
  return `<table><tr><th>Found</th><th>Source</th><th>Company</th><th>Title</th><th>Status</th><th>Reason</th><th></th></tr>${rows}</table>`;
}

export function renderSearch(view: SearchPageView): string {
  const { form, errors } = view;
  const messages = Object.values(errors);
  const summary = messages.length
    ? `<div class="errbox"><strong>Some fields need fixing.</strong> Nothing was saved.<ul>${messages.map((m) => `<li>${e(m)}</li>`).join("")}</ul></div>`
    : "";
  const notice = view.notice ? `<div class="notice">${e(view.notice)}</div>` : "";
  const error = view.error ? `<div class="errbox">${e(view.error)}</div>` : "";
  const unavailable = view.available
    ? ""
    : `<p class="warn">Auto search is not running in this app, so nothing is searched. Settings saved here are used after a restart.</p>`;
  const needsWeb = view.needsWebSearch.length
    ? `<div class="warn"><p>These companies need web search, which is off, so they are not searched:</p><ul>${view.needsWebSearch
        .map((n) => `<li>${e(n)}</li>`)
        .join("")}</ul></div>`
    : "";

  const freeBoards = REMOTE_SOURCE_IDS.map(
    (id) => `${checkbox(`source_${id}`, form.sources[id], FREE_BOARDS[id].name)}<div class="hint">${e(FREE_BOARDS[id].note)}</div>`,
  ).join("\n");

  const runNote = !view.available
    ? ""
    : view.running
      ? `<p class="hint">A search is running now. Refresh this page to see when it ends.</p>`
      : !form.enabled
        ? `<p class="hint">Auto search is off. Turn it on above and save before you search.</p>`
        : `<p class="hint">Reads every source that is due now. Sources still wait for their minimum gap and any backoff.</p>`;
  const runForm = view.available
    ? `<form method="post" action="/search/run"><button type="submit">Search now</button></form>${runNote}`
    : "";

  return layout(
    "Search",
    `<h1>Search</h1>${notice}${error}${summary}${unavailable}
<form method="post" action="/search">
<fieldset><legend>On/off and schedule</legend>
${checkbox("enabled", form.enabled, "Search for jobs automatically")}
${numberInput("everyHours", "Search every (hours, 3 to 24)", form.everyHours, errors)}
${numberInput("maxAgeDays", "Skip jobs older than (days, 1 to 60)", form.maxAgeDays, errors)}
${numberInput("maxNewJobsPerRun", "New jobs per run (1 to 100)", form.maxNewJobsPerRun, errors)}
${numberInput("maxNewJobsPerDay", "New jobs per day (1 to 300)", form.maxNewJobsPerDay, errors)}
<div class="hint">Found jobs go through the same steps as jobs you paste: practice mode, caps and the fit threshold from Setup still apply.</div>
</fieldset>
<fieldset><legend>What to look for</legend>
<div class="hint">One per line. A list left empty uses what is shown in grey, taken from your profile.</div>
${termsArea("roles", view)}
${termsArea("locations", view)}
${termsArea("regions", view)}
${termsArea("excludeKeywords", view)}
${checkbox("remoteOnly", form.remoteOnly, "Remote jobs only")}
<label for="country">Country (two letters, such as IN; blank for any)</label>
<input type="text" id="country" name="country" value="${e(form.country)}">${fieldError(errors, "country")}
</fieldset>
<fieldset><legend>Free job boards</legend>
${freeBoards}
</fieldset>
<fieldset><legend>Company job boards</legend>
<label for="boards">One per line: kind id label. Kinds: greenhouse, lever, ashby, workday.</label>
<textarea id="boards" name="boards" placeholder="greenhouse acme Acme Corp">${e(form.boards)}</textarea>${groupErrors(errors, "boards")}
<div class="hint">Examples: <code>greenhouse acme Acme Corp</code>, <code>lever eu:acme Acme</code>, <code>workday acme.wd5.myworkdayjobs.com/acme/External Acme</code>. Remove a line to stop reading that board.</div>
</fieldset>
<fieldset><legend>Companies</legend>
<label for="companies">One per line: a name, or a name and its careers site, such as <code>Acme | careers.acme.com</code></label>
<textarea id="companies" name="companies" placeholder="Infosys">${e(form.companies)}</textarea>${groupErrors(errors, "companies")}
<div class="hint">Known names (such as TCS, Infosys, Deloitte) use their careers sites. Any other company is looked up by name with web search.</div>
${needsWeb}
</fieldset>
<fieldset><legend>Web search</legend>
${checkbox("webEnabled", form.webEnabled, "Use Claude web search (paid)")}
<div class="hint">Costs about USD 0.01 per search plus tokens, billed to your Anthropic key. Runs at most once a day.</div>
${numberInput("webMaxSearchesPerDay", "Web searches per day (1 to 50)", form.webMaxSearchesPerDay, errors)}
${numberInput("webGeneralSearchesPerRun", "Searches per run for your roles (0 to 10)", form.webGeneralSearchesPerRun, errors)}
</fieldset>
<fieldset><legend>Digest</legend>
${checkbox("digestEnabled", form.digestEnabled, "Send a daily Telegram summary of found jobs")}
${numberInput("digestHour", "Send it after (hour of the day, 0 to 23)", form.digestHour, errors)}
</fieldset>
<button type="submit">Save</button>
</form>
<h2>Sources</h2>
${statusTable(view)}
${runForm}
<h2>Last 50 finds</h2>
${findsTable(view)}`,
  );
}
