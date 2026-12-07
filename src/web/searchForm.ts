import { SettingsSchema, type Settings } from "../config/settings.js";
import { isLinkedIn } from "../intake/intake.js";
import { BOARD_ID_PATTERNS, BOARD_KINDS, REMOTE_SOURCE_IDS, type Board, type BoardKind, type CompanyPref, type RemoteSourceId } from "../search/types.js";
import type { FieldErrors, RawBody } from "./setupForm.js";

/** Everything the search page shows, as the strings a user typed. Lists are one entry per line. */
export type SearchFormValues = {
  enabled: boolean;
  everyHours: string;
  maxAgeDays: string;
  maxNewJobsPerRun: string;
  maxNewJobsPerDay: string;
  remoteOnly: boolean;
  country: string;
  roles: string;
  locations: string;
  regions: string;
  excludeKeywords: string;
  sources: Record<RemoteSourceId, boolean>;
  boards: string;
  companies: string;
  webEnabled: boolean;
  webMaxSearchesPerDay: string;
  webGeneralSearchesPerRun: string;
  digestEnabled: boolean;
  digestHour: string;
};

export type TermField = "roles" | "locations" | "regions" | "excludeKeywords";

export const TERM_LABELS: Record<TermField, string> = {
  roles: "Roles",
  locations: "Locations",
  regions: "Regions",
  excludeKeywords: "Exclude words",
};

// Mirrors the limits in SettingsSchema, so the messages can say them in plain words.
const MAX_TERMS = 30;
const MAX_TERM_CHARS = 100;
const MAX_LABEL_CHARS = 100;

type IntField = "everyHours" | "maxAgeDays" | "maxNewJobsPerRun" | "maxNewJobsPerDay" | "webMaxSearchesPerDay" | "webGeneralSearchesPerRun" | "digestHour";

const INT_FIELDS: Record<IntField, { label: string; min: number; max: number; stored(s: Settings["search"]): number }> = {
  everyHours: { label: "Search every", min: 3, max: 24, stored: (s) => s.everyHours },
  maxAgeDays: { label: "Skip jobs older than", min: 1, max: 60, stored: (s) => s.maxAgeDays },
  maxNewJobsPerRun: { label: "New jobs per run", min: 1, max: 100, stored: (s) => s.maxNewJobsPerRun },
  maxNewJobsPerDay: { label: "New jobs per day", min: 1, max: 300, stored: (s) => s.maxNewJobsPerDay },
  webMaxSearchesPerDay: { label: "Web searches per day", min: 1, max: 50, stored: (s) => s.webSearch.maxSearchesPerDay },
  webGeneralSearchesPerRun: { label: "Searches per run", min: 0, max: 10, stored: (s) => s.webSearch.generalSearchesPerRun },
  digestHour: { label: "Digest hour", min: 0, max: 23, stored: (s) => s.digest.hour },
};

const BOARD_ID_HINTS: Record<BoardKind, string> = {
  greenhouse: "greenhouse id must be a board token such as acme",
  lever: "lever id must be a site name such as acme or eu:acme",
  ashby: "ashby id must be a board name such as acme",
  workday: "workday id must look like host/tenant/site",
};

const BARE_HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

const LINKEDIN_WORD = /linkedin|lnkd/i;

const lines = (text: string): string[] => text.split(/\r\n?|\n/);

const toText = (values: readonly string[]): string => values.join("\n");

export function boardLine(b: Board): string {
  return `${b.kind} ${b.id} ${b.label}`;
}

export function companyLine(c: CompanyPref): string {
  return c.careersDomain !== undefined ? `${c.name} | ${c.careersDomain}` : c.name;
}

export function searchFormFromSettings(settings: Settings): SearchFormValues {
  const s = settings.search;
  return {
    enabled: s.enabled,
    everyHours: String(s.everyHours),
    maxAgeDays: String(s.maxAgeDays),
    maxNewJobsPerRun: String(s.maxNewJobsPerRun),
    maxNewJobsPerDay: String(s.maxNewJobsPerDay),
    remoteOnly: s.remoteOnly,
    country: s.country,
    roles: toText(s.roles),
    locations: toText(s.locations),
    regions: toText(s.regions),
    excludeKeywords: toText(s.excludeKeywords),
    sources: { ...s.sources },
    boards: toText(s.boards.map(boardLine)),
    companies: toText(s.companies.map(companyLine)),
    webEnabled: s.webSearch.enabled,
    webMaxSearchesPerDay: String(s.webSearch.maxSearchesPerDay),
    webGeneralSearchesPerRun: String(s.webSearch.generalSearchesPerRun),
    digestEnabled: s.digest.enabled,
    digestHour: String(s.digest.hour),
  };
}

function str(body: RawBody, name: string): string {
  const v = body[name];
  const first = Array.isArray(v) ? v[0] : v;
  return typeof first === "string" ? first : "";
}

const checked = (body: RawBody, name: string): boolean => str(body, name) !== "";

export function readSearchBody(body: RawBody): SearchFormValues {
  const sources = Object.fromEntries(REMOTE_SOURCE_IDS.map((id) => [id, checked(body, `source_${id}`)])) as Record<RemoteSourceId, boolean>;
  return {
    enabled: checked(body, "enabled"),
    everyHours: str(body, "everyHours").trim(),
    maxAgeDays: str(body, "maxAgeDays").trim(),
    maxNewJobsPerRun: str(body, "maxNewJobsPerRun").trim(),
    maxNewJobsPerDay: str(body, "maxNewJobsPerDay").trim(),
    remoteOnly: checked(body, "remoteOnly"),
    country: str(body, "country").trim(),
    roles: str(body, "roles"),
    locations: str(body, "locations"),
    regions: str(body, "regions"),
    excludeKeywords: str(body, "excludeKeywords"),
    sources,
    boards: str(body, "boards"),
    companies: str(body, "companies"),
    webEnabled: checked(body, "webEnabled"),
    webMaxSearchesPerDay: str(body, "webMaxSearchesPerDay").trim(),
    webGeneralSearchesPerRun: str(body, "webGeneralSearchesPerRun").trim(),
    digestEnabled: checked(body, "digestEnabled"),
    digestHour: str(body, "digestHour").trim(),
  };
}

/** A blank field keeps the stored value (a page opened before the field existed posts nothing for it). */
function intField(form: SearchFormValues, field: IntField, stored: Settings["search"], errors: FieldErrors): number {
  const spec = INT_FIELDS[field];
  const raw = form[field];
  if (raw === "") return spec.stored(stored);
  const n = /^\d{1,6}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(n) || n < spec.min || n > spec.max) {
    errors[field] = `${spec.label}: a whole number from ${spec.min} to ${spec.max}`;
    return spec.stored(stored);
  }
  return n;
}

function parseTerms(form: SearchFormValues, field: TermField, errors: FieldErrors): string[] {
  const label = TERM_LABELS[field];
  const out: string[] = [];
  lines(form[field]).forEach((line, i) => {
    const term = line.trim().replace(/\s+/g, " ");
    if (term === "") return;
    if (term.length > MAX_TERM_CHARS) errors[`${field}.${i + 1}`] ??= `${label} line ${i + 1}: at most ${MAX_TERM_CHARS} characters`;
    out.push(term);
  });
  if (out.length > MAX_TERMS) errors[field] = `${label}: at most ${MAX_TERMS} lines`;
  return out;
}

/** The stored board a line names (same kind and id), so its `enabled` value survives a save. */
const boardKey = (kind: string, id: string): string => `${kind}:${id.toLowerCase()}`;
/** Company names match whatever their case or spacing. */
const companyKey = (name: string): string => name.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * The page has no switch per line: a line that names a stored board keeps that board's `enabled`
 * value (one switched off in settings.json stays off), and a new line is on.
 */
function parseBoards(text: string, stored: readonly Board[], errors: FieldErrors): Board[] {
  const wasEnabled = new Map(stored.map((board) => [boardKey(board.kind, board.id), board.enabled]));
  const boards: Board[] = [];
  lines(text).forEach((raw, i) => {
    const line = raw.trim();
    if (line === "") return;
    const n = i + 1;
    const fail = (message: string): void => {
      errors[`boards.${n}`] = `Board line ${n}: ${message}`;
    };
    const [kindRaw = "", id = "", ...rest] = line.split(/\s+/);
    const label = rest.join(" ");
    if (label === "") return fail("write it as kind id label, for example greenhouse acme Acme Corp");
    const kind = kindRaw.toLowerCase();
    if (!(BOARD_KINDS as readonly string[]).includes(kind)) return fail(`kind must be one of ${BOARD_KINDS.join(", ")}`);
    const boardKind = kind as BoardKind;
    if (LINKEDIN_WORD.test(id)) return fail("LinkedIn is not allowed");
    if (!BOARD_ID_PATTERNS[boardKind].test(id)) return fail(BOARD_ID_HINTS[boardKind]);
    if (label.length > MAX_LABEL_CHARS) return fail(`the label can be at most ${MAX_LABEL_CHARS} characters`);
    boards.push({ kind: boardKind, id, label, enabled: wasEnabled.get(boardKey(boardKind, id)) ?? true });
  });
  return boards;
}

/** A pasted careers URL is reduced to its host; anything else must already be a bare host name. */
function careersHost(raw: string): string | null {
  const text = raw.trim().toLowerCase();
  if (/^https?:\/\//.test(text)) {
    try {
      return new URL(text).hostname;
    } catch {
      return null;
    }
  }
  return text;
}

/** Like boards: a line that names a stored company keeps its `enabled` value; a new one is on. */
function parseCompanies(text: string, stored: readonly CompanyPref[], errors: FieldErrors): CompanyPref[] {
  const wasEnabled = new Map(stored.map((company) => [companyKey(company.name), company.enabled]));
  const companies: CompanyPref[] = [];
  lines(text).forEach((raw, i) => {
    const line = raw.trim();
    if (line === "") return;
    const n = i + 1;
    const fail = (message: string): void => {
      errors[`companies.${n}`] = `Company line ${n}: ${message}`;
    };
    const bar = line.indexOf("|");
    const name = (bar === -1 ? line : line.slice(0, bar)).trim().replace(/\s+/g, " ");
    const domainPart = bar === -1 ? "" : line.slice(bar + 1).trim();
    if (name === "") return fail("write a company name first, for example Acme or Acme | careers.acme.com");
    if (name.length > MAX_LABEL_CHARS) return fail(`the name can be at most ${MAX_LABEL_CHARS} characters`);
    const enabled = wasEnabled.get(companyKey(name)) ?? true;
    if (bar === -1 || domainPart === "") {
      companies.push({ name, enabled });
      return;
    }
    const host = careersHost(domainPart);
    if (host !== null && (LINKEDIN_WORD.test(host) || (BARE_HOSTNAME.test(host) && isLinkedIn(new URL(`https://${host}`))))) {
      return fail("LinkedIn is not allowed");
    }
    if (host === null || !BARE_HOSTNAME.test(host)) {
      return fail("the careers site must be a bare domain such as careers.example.com");
    }
    companies.push({ name, enabled, careersDomain: host });
  });
  return companies;
}

export type ParsedSearchForm = { ok: true; settings: Settings } | { ok: false; errors: FieldErrors; form: SearchFormValues };

/**
 * Validates the search page. Only `settings.search` changes; every other setting (practice mode,
 * caps, fit threshold, portal mode) is copied from `existing` untouched. Board and company errors
 * name the line the user typed, counting blank lines, so the number matches the text box.
 */
export function parseSearchForm(body: RawBody, existing: Settings): ParsedSearchForm {
  const form = readSearchBody(body);
  const stored = existing.search;
  const errors: FieldErrors = {};

  const country = form.country.toUpperCase();
  if (country !== "" && !/^[A-Z]{2}$/.test(country)) errors["country"] = "Country: a two-letter code such as IN or US, or blank";

  const search: Settings["search"] = {
    ...stored,
    enabled: form.enabled,
    everyHours: intField(form, "everyHours", stored, errors),
    maxAgeDays: intField(form, "maxAgeDays", stored, errors),
    maxNewJobsPerRun: intField(form, "maxNewJobsPerRun", stored, errors),
    maxNewJobsPerDay: intField(form, "maxNewJobsPerDay", stored, errors),
    remoteOnly: form.remoteOnly,
    country,
    roles: parseTerms(form, "roles", errors),
    locations: parseTerms(form, "locations", errors),
    regions: parseTerms(form, "regions", errors),
    excludeKeywords: parseTerms(form, "excludeKeywords", errors),
    sources: { ...form.sources },
    boards: parseBoards(form.boards, stored.boards, errors),
    companies: parseCompanies(form.companies, stored.companies, errors),
    webSearch: {
      enabled: form.webEnabled,
      maxSearchesPerDay: intField(form, "webMaxSearchesPerDay", stored, errors),
      generalSearchesPerRun: intField(form, "webGeneralSearchesPerRun", stored, errors),
    },
    digest: {
      enabled: form.digestEnabled,
      hour: intField(form, "digestHour", stored, errors),
    },
  };
  if (Object.keys(errors).length > 0) return { ok: false, errors, form };

  // The checks above cover every field; the schema is the last word in case they drift apart.
  const parsed = SettingsSchema.safeParse({ ...existing, search });
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      errors[issue.path.map(String).join(".") || "form"] ??= issue.message;
    }
    return { ok: false, errors, form };
  }
  return { ok: true, settings: parsed.data };
}
