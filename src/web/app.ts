import fs from "node:fs";
import path from "node:path";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ClaudeCodeChecker } from "../ai/claudeCode/check.js";
import { TriageSchema, type Triage } from "../ai/types.js";
import { generateExtensionToken, loadSecrets, saveSecrets, type Secrets } from "../config/secrets.js";
import { saveSettings } from "../config/settings.js";
import type { JobRow } from "../db/jobs.js";
import { IntakeError, normaliseIntake, type FetchFn, type JobInput } from "../intake/intake.js";
import { pickApplyUrl } from "../pipeline/applyForm.js";
import {
  NO_RESUME_QUESTION,
  PipelineClosedError,
  StaleAnswerError,
  answerQuestion,
  canMarkDone,
  canRetryFormOnce,
  canRetryPortalOnce,
  channelMemosOf,
  handoverChannel,
  markFormDone,
  RetryError,
  pendingKindOf,
  processJob,
  retryFormOnce,
  retryJob,
  retryKind,
  retryPortalOnce,
  type PipelineDeps,
} from "../pipeline/processJob.js";
import { portalActive } from "../pipeline/portal.js";
import { addResume, loadProfile, resumePath, saveProfile } from "../profile/store.js";
import { resolveCompanies } from "../search/companies.js";
import type { SearchRepo } from "../search/repo.js";
import type { SearchScheduler } from "../search/scheduler.js";
import { deriveSearchTerms } from "../search/terms.js";
import { getPairingCode, rotatePairingCode } from "../telegram/pairing.js";
import { createTelegramState } from "../telegram/state.js";
import { INTAKE_PATH, mountIntakeApi } from "./api.js";
import { mountAssets } from "./assets.js";
import { createExtensionGuards } from "./extensionGuards.js";
import { PORTAL_REPORT_PATH, mountPortalApi, type PortalApiDeps } from "./portalApi.js";
import { parseSearchForm, searchFormFromSettings, type SearchFormValues } from "./searchForm.js";
import { renderSearch, sourceLabel } from "./searchViews.js";
import { formFromStored, parseSetup, readSetupBody, type FieldErrors, type SetupForm } from "./setupForm.js";
import {
  renderJob,
  renderJobs,
  renderLogins,
  renderReveal,
  renderSetup,
  type FoundVia,
  type JobSummary,
  type PortalHandoff,
  type PortalWait,
} from "./views.js";

export type AppDeps = PipelineDeps & {
  fetchFn: FetchFn;
  onSecretsChanged(s: Secrets): void;
  /** Host header values the server answers to, e.g. "127.0.0.1:4477" and "localhost:4477". */
  allowedHosts: string[];
  /** The portal task queue and its decision function. Without it the /api/portal routes are not mounted. */
  portal?: PortalApiDeps;
  /** Auto search storage and timer. Without it the Search page still saves settings, but "Search now" is refused. */
  search?: { repo: SearchRepo; scheduler: SearchScheduler };
  /** Checks the local Claude Code for subscription mode. Without it the setup page cannot run the check. */
  claudeCodeCheck?: ClaudeCodeChecker;
};

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
// A little above the file cap so multipart framing and the text fields still fit.
const MAX_REQUEST_BYTES = MAX_UPLOAD_BYTES + 1024 * 1024;

const PDF_MIME = "application/pdf";
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
// Some browsers send no type, or a generic one, for a file they do not recognise; the extension still has to match.
const UNKNOWN_MIMES = new Set(["", "application/octet-stream"]);

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self'; font-src 'self'; connect-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  // Not "no-referrer": with it, browsers send `Origin: null` on the app's own form posts, and the CSRF guard refuses them.
  // "same-origin" still sends nothing to other sites.
  "Referrer-Policy": "same-origin",
};

const LINKEDIN_MESSAGE =
  "LinkedIn links can't be opened by the tool. Paste the post text or upload a screenshot.";

// The tiny check call waits its turn behind a running Claude Code call, which can take minutes; the
// page does not wait that long. The result shows on the setup page once it is in.
const SETUP_CHECK_WAIT_MS = 15_000;

const STALE_ANSWER_MESSAGE = "That question changed — please answer the new one.";
const EXPIRED_MESSAGE = "This job expired. It can't be answered any more.";

/** Browsers post line breaks as CRLF; the stored question uses LF. */
const unifyBreaks = (text: string): string => text.replace(/\r\n?/g, "\n");

function readTriage(job: JobRow): Triage | null {
  if (job.triageJson === null) return null;
  try {
    const parsed = TriageSchema.safeParse(JSON.parse(job.triageJson));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function summarise(job: JobRow, foundVia: FoundVia | null): JobSummary {
  const triage = readTriage(job);
  return {
    id: job.id,
    createdAt: job.createdAt,
    company: triage?.company ?? "",
    role: triage?.role ?? "",
    fit: triage ? String(Math.round(triage.fitScore)) : "",
    state: job.state,
    reason: job.reason ?? "",
    foundVia,
  };
}

/** The listing's host, for a found job whose search record is missing. */
function hostOf(url: string | null): string | null {
  if (url === null) return null;
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

function parseId(raw: string): number | null {
  return /^\d{1,12}$/.test(raw) ? Number(raw) : null;
}

/** The apply link the form channel uses (same rule, same function). */
function applyUrlOf(triage: Triage | null): URL | null {
  return triage ? pickApplyUrl(triage.applyUrls) : null;
}

// Screenshots are written by the form channel as <jobId>-<n>.png, plus <jobId>-<n>-after.png.
const SCREENSHOT_NAME = /^\d+-\d+(-after)?\.png$/;

/** The bytes of a screenshot inside `dir`, or null. Links that lead outside `dir` are not followed. */
function readScreenshot(dir: string, name: string): Buffer | null {
  if (!SCREENSHOT_NAME.test(name)) return null;
  try {
    const root = fs.realpathSync(dir);
    const real = fs.realpathSync(path.join(root, name));
    const rel = path.relative(root, real);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel) || !SCREENSHOT_NAME.test(path.basename(real))) {
      return null;
    }
    if (!fs.statSync(real).isFile()) return null;
    return fs.readFileSync(real);
  } catch {
    // A missing or unreadable file is a plain 404 for the browser.
    return null;
  }
}

/** Re-runs jobs that were parked by the daily cap. The pipeline re-checks the cap itself. */
export async function runDailySweep(deps: PipelineDeps): Promise<number> {
  const parked = deps.repo.listByState("ready").filter((j) => j.reason === "daily_cap");
  for (const job of parked) await retryJob(job.id, deps);
  return parked.length;
}

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  const allowedHosts = new Set(deps.allowedHosts.map((h) => h.toLowerCase()));
  const allowedOrigins = new Set(deps.allowedHosts.map((h) => `http://${h.toLowerCase()}`));

  // The pages load only same-origin assets (CSS, htmx, font) and post same-origin forms. Denying everything
  // else, and refusing to be framed, stops a hostile page from embedding /jobs/N and tricking a click on Retry or Delete.
  app.use("*", async (c, next) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) c.header(name, value);
    await next();
  });

  // DNS-rebinding guard: a page on another site can point its own name at 127.0.0.1, but cannot fake this header.
  app.use("*", async (c, next) => {
    const host = (c.req.header("host") ?? new URL(c.req.url).host).toLowerCase();
    if (!allowedHosts.has(host)) return c.text("Forbidden: unknown host.", 403);
    await next();
  });

  // CSRF guard: a form posted from another site carries that site's Origin.
  // The extension routes (intake and portal report) are exempt: they check for an extension Origin and a bearer token themselves.
  app.use("*", async (c, next) => {
    if (c.req.method === "POST" && c.req.path !== INTAKE_PATH && c.req.path !== PORTAL_REPORT_PATH) {
      const origin = c.req.header("origin");
      if (origin !== undefined && !allowedOrigins.has(origin.toLowerCase())) {
        return c.text("Forbidden: cross-site request.", 403);
      }
    }
    await next();
  });

  mountAssets(app);
  // One guards object for every extension route, so intake and portal share one rate limit.
  const extensionGuards = createExtensionGuards(deps);
  mountIntakeApi(app, deps, extensionGuards);
  if (deps.portal) mountPortalApi(app, deps, deps.portal, extensionGuards);

  app.onError((err, c) => {
    if (err instanceof PipelineClosedError) return c.text("The app is shutting down. Try again after it restarts.", 503);
    // Log the error kind only; messages from lower layers could echo configuration.
    console.error(`Web request failed (${err.name}).`);
    return c.text("Something went wrong. Check the server log.", 500);
  });

  const upload = bodyLimit({
    maxSize: MAX_REQUEST_BYTES,
    onError: (c) => c.text("That upload is too large (5 MB limit).", 413),
  });

  // Nothing on these pages may be kept by the browser or a proxy: one of them can show a password
  // or the extension token.
  const noStore = async (c: Context, next: () => Promise<void>) => {
    await next();
    c.header("Cache-Control", "no-store");
  };
  app.use("/setup", noStore);

  // A freshly created extension token is shown on the next view of the setup page, once, and then
  // forgotten. It lives only in memory: after a restart the user regenerates instead.
  let freshExtensionToken: string | null = null;

  function setupPage(
    c: Context,
    opts: {
      form?: SetupForm;
      errors?: FieldErrors;
      notice?: string;
      checkRunning?: boolean;
      resumeError?: string;
      newExtensionToken?: string;
      status?: 200 | 400;
    } = {},
  ) {
    const secrets = loadSecrets(deps.paths);
    const profile = deps.getProfile();
    return c.html(
      renderSetup({
        form: opts.form ?? formFromStored(secrets, profile, deps.getSettings()),
        errors: opts.errors ?? {},
        ...(opts.notice !== undefined ? { notice: opts.notice } : {}),
        ...(opts.checkRunning === true ? { checkRunning: true } : {}),
        ...(opts.resumeError !== undefined ? { resumeError: opts.resumeError } : {}),
        hasApiKey: secrets?.anthropicApiKey !== undefined,
        extraKeyCount: secrets?.extraAnthropicApiKeys?.length ?? 0,
        hasAnyApiKey: secrets?.anthropicApiKey !== undefined || (secrets?.extraAnthropicApiKeys?.length ?? 0) > 0,
        subscriptionTokenCount: secrets?.claudeSubscriptionTokens?.length ?? 0,
        claudeCheck: deps.claudeCodeCheck?.last() ?? null,
        hasAppPassword: secrets !== null,
        hasBotToken: secrets?.telegramBotToken !== undefined,
        pairingCode: getPairingCode(deps.paths),
        paired: secrets?.telegramChatId !== undefined,
        hasExtensionToken: secrets?.extensionToken !== undefined,
        ...(opts.newExtensionToken !== undefined ? { newExtensionToken: opts.newExtensionToken } : {}),
        resumes: profile.resumes,
      }),
      opts.status ?? 200,
    );
  }

  function loginsPage(c: Context, opts: { error?: string; status?: 200 | 400 | 404 } = {}) {
    return c.html(
      renderLogins({
        logins: deps.vault.list(),
        vaultFile: deps.paths.vaultFile,
        vaultKeyFile: deps.paths.vaultKeyFile,
        ...(opts.error !== undefined ? { error: opts.error } : {}),
      }),
      opts.status ?? 200,
    );
  }

  /** D2 attribution for a job auto search found: the board's name and its listing page. Null for any other job. */
  function foundViaOf(job: JobRow): FoundVia | null {
    if (job.origin !== "search") return null;
    const hit = (deps.search?.repo ?? deps.searchHits)?.hitForJob(job.id) ?? null;
    if (hit !== null) return { label: hit.listing.sourceLabel, url: hit.listing.url };
    return { label: hostOf(job.sourceUrl) ?? "a job board", url: job.sourceUrl };
  }

  function jobsPage(c: Context, opts: { error?: string; text?: string; status?: 200 | 400 } = {}) {
    return c.html(
      renderJobs({
        jobs: deps.repo.list().map((job) => summarise(job, foundViaOf(job))),
        practiceMode: deps.getSettings().practiceMode,
        ...(opts.error !== undefined ? { error: opts.error } : {}),
        ...(opts.text !== undefined ? { text: opts.text } : {}),
      }),
      opts.status ?? 200,
    );
  }

  /** What the extension is doing for the job right now, from its open portal task (none: nothing open). */
  function portalWaitOf(job: JobRow): PortalWait | null {
    const open = deps.portalTasks?.forJob(job.id).find((t) => t.status === "open");
    if (open === undefined) return null;
    if (open.step === "waiting_for_user") return "waiting_for_user";
    return open.lastActionAt !== null ? "working" : "queued";
  }

  function jobPage(c: Context, job: JobRow, opts: { error?: string; status?: 200 | 400 | 409 } = {}) {
    const triage = readTriage(job);
    const applications = deps.repo.applicationsFor(job.id);
    const practiceMode = deps.getSettings().practiceMode;
    const retryPortalAllowed = canRetryPortalOnce(job, applications, false);
    const retryPortalHeldBack = !retryPortalAllowed ? null : practiceMode ? "practice" : !portalActive(deps) ? "off" : null;
    // The same rule "Mark as done" uses to pick the channel: the portal, when only the portal handed the job over.
    const portalMemo = channelMemosOf(job).portal;
    const portalHandoff: PortalHandoff | null =
      job.state === "needs_user" && portalMemo !== undefined && handoverChannel(job, applications) === "portal"
        ? { reason: portalMemo.reason, url: portalMemo.url !== "" ? portalMemo.url : null }
        : null;
    return c.html(
      renderJob({
        job,
        triage,
        applications,
        noResumeQuestion: NO_RESUME_QUESTION,
        pendingKind: pendingKindOf(job),
        retryAction: retryKind(job, practiceMode, applications),
        applyLink: applyUrlOf(triage)?.href ?? null,
        canRetryForm: canRetryFormOnce(job, applications, practiceMode),
        retryFormAfterPractice: practiceMode && canRetryFormOnce(job, applications, false),
        canMarkDone: canMarkDone(job, applications),
        portalHandoff,
        portalWait: portalWaitOf(job),
        canRetryPortal: retryPortalAllowed && retryPortalHeldBack === null,
        retryPortalHeldBack,
        foundVia: foundViaOf(job),
        ...(opts.error !== undefined ? { error: opts.error } : {}),
      }),
      opts.status ?? 200,
    );
  }

  const RECENT_FINDS = 50;

  function searchPage(
    c: Context,
    opts: { form?: SearchFormValues; errors?: FieldErrors; notice?: string; error?: string; status?: 200 | 400 | 503 } = {},
  ) {
    const settings = deps.getSettings();
    const search = settings.search;
    // Placeholders show what an empty list falls back to; regions follow the locations that apply.
    const fromProfile = deriveSearchTerms(deps.getProfile(), { ...search, roles: [], locations: [], regions: [] });
    const regions = deriveSearchTerms(deps.getProfile(), { ...search, regions: [] }).regions;
    const runtime = deps.search;
    return c.html(
      renderSearch({
        form: opts.form ?? searchFormFromSettings(settings),
        errors: opts.errors ?? {},
        ...(opts.notice !== undefined ? { notice: opts.notice } : {}),
        ...(opts.error !== undefined ? { error: opts.error } : {}),
        placeholders: {
          roles: fromProfile.roles,
          locations: fromProfile.locations,
          regions,
          excludeKeywords: [],
        },
        needsWebSearch: search.webSearch.enabled ? [] : resolveCompanies(search.companies).needsWebSearch,
        sources: (runtime?.repo.listSourceStates() ?? []).map((s) => ({ ...s, label: sourceLabel(s.sourceId, search.boards) })),
        finds: runtime?.repo.recentHits(RECENT_FINDS) ?? [],
        available: runtime !== undefined,
        running: runtime?.scheduler.isRunning() ?? false,
      }),
      opts.status ?? 200,
    );
  }

  app.get("/search", (c) => {
    const notice =
      c.req.query("saved") === "1"
        ? "Saved."
        : c.req.query("started") === "1"
          ? "Search started. Refresh this page in a minute to see what it found."
          : c.req.query("busy") === "1"
            ? "A search is already running. Wait for it to finish, then try again."
            : c.req.query("off") === "1"
              ? "Auto search is off. Turn it on and save first."
              : c.req.query("stopped") === "1"
                ? "The app is shutting down, so the search did not start."
                : undefined;
    return searchPage(c, notice !== undefined ? { notice } : {});
  });

  app.post("/search", async (c) => {
    const parsed = parseSearchForm(await c.req.parseBody(), deps.getSettings());
    if (!parsed.ok) return searchPage(c, { form: parsed.form, errors: parsed.errors, status: 400 });
    saveSettings(deps.paths, parsed.settings);
    return c.redirect("/search?saved=1");
  });

  app.post("/search/run", (c) => {
    const runtime = deps.search;
    if (runtime === undefined) {
      return searchPage(c, { error: "Auto search is not running in this app, so it cannot search now.", status: 503 });
    }
    // The runner would return at once without a run; say why instead of "started".
    if (!deps.getSettings().search.enabled) return c.redirect("/search?off=1");
    if (runtime.scheduler.isRunning()) return c.redirect("/search?busy=1");
    // The scheduler logs a failed run by error class and rejects; nothing waits on it here.
    void runtime.scheduler.runNow().catch(() => undefined);
    // `runNow` marks its run as running before it returns; a scheduler that has stopped starts nothing.
    return c.redirect(runtime.scheduler.isRunning() ? "/search?started=1" : "/search?stopped=1");
  });

  app.get("/", (c) => {
    const ready = loadSecrets(deps.paths) !== null && loadProfile(deps.paths) !== null;
    return c.redirect(ready ? "/jobs" : "/setup");
  });

  /** Runs the check with the tiny call; true when it finished within the time the page waits. */
  async function checkClaudeCodeBriefly(checker: ClaudeCodeChecker): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), SETUP_CHECK_WAIT_MS);
    });
    try {
      return await Promise.race([checker.run(true).then(() => true), waited]);
    } finally {
      clearTimeout(timer);
    }
  }

  app.get("/setup", (c) => {
    const newExtensionToken = freshExtensionToken ?? undefined;
    freshExtensionToken = null;
    const saved = c.req.query("saved") === "1";
    const checking = c.req.query("checking") === "1";
    // A check that outlived the wait is reported once, in the check status panel, not in the notice.
    return setupPage(c, {
      ...(saved ? { notice: "Saved." } : {}),
      ...(checking ? { checkRunning: true } : {}),
      ...(newExtensionToken !== undefined ? { newExtensionToken } : {}),
    });
  });

  app.post("/setup", async (c) => {
    const submitted = readSetupBody(await c.req.parseBody({ all: true }));
    const stored = loadSecrets(deps.paths);
    const parsed = parseSetup(submitted, {
      secrets: stored,
      profile: deps.getProfile(),
      settings: deps.getSettings(),
    });
    if (!parsed.ok) return setupPage(c, { form: submitted.form, errors: parsed.errors, status: 400 });

    saveSecrets(deps.paths, parsed.secrets);
    // Only the first save creates a token; later saves keep the stored one and show nothing.
    if (stored?.extensionToken === undefined) freshExtensionToken = parsed.secrets.extensionToken ?? null;
    saveProfile(deps.paths, parsed.profile);
    saveSettings(deps.paths, parsed.settings);
    deps.onSecretsChanged(parsed.secrets);
    // Saving never waits on the check's outcome: a failed check shows as a warning on the page.
    if (parsed.settings.ai.mode === "subscription" && deps.claudeCodeCheck) {
      // The login may have changed since the last check (or the mode was API until now): calls wait for this check.
      deps.claudeCodeCheck.invalidate();
      if (!(await checkClaudeCodeBriefly(deps.claudeCodeCheck))) return c.redirect("/setup?saved=1&checking=1");
    }
    return c.redirect("/setup?saved=1");
  });

  app.post("/setup/check-claude-code", async (c) => {
    if (!deps.claudeCodeCheck) return c.text("This app was started without the Claude Code check.", 404);
    return c.redirect((await checkClaudeCodeBriefly(deps.claudeCodeCheck)) ? "/setup" : "/setup?checking=1");
  });

  app.post("/telegram/unpair", (c) => {
    const secrets = loadSecrets(deps.paths);
    if (secrets !== null) {
      const { telegramChatId: _bound, ...rest } = secrets;
      saveSecrets(deps.paths, rest);
      deps.onSecretsChanged(rest);
    }
    rotatePairingCode(deps.paths);
    // The remembered question and hand-off messages belong to the chat that was just unbound.
    createTelegramState(deps.paths).clearChatLinks();
    return c.redirect("/setup?saved=1");
  });

  app.post("/extension/regenerate", (c) => {
    const secrets = loadSecrets(deps.paths);
    if (secrets === null) {
      return setupPage(c, { notice: "Save your setup first. The extension token is created with it.", status: 400 });
    }
    const updated = { ...secrets, extensionToken: generateExtensionToken() };
    saveSecrets(deps.paths, updated);
    deps.onSecretsChanged(updated);
    freshExtensionToken = updated.extensionToken;
    return c.redirect("/setup?saved=1");
  });

  app.post("/resumes", upload, async (c) => {
    const body = await c.req.parseBody();
    const file = body["file"];
    const reject = (message: string) => setupPage(c, { resumeError: message, status: 400 });

    if (!(file instanceof File) || file.size === 0) return reject("Choose a PDF or DOCX file to upload.");
    const ext = path.extname(file.name).toLowerCase();
    if (ext !== ".pdf" && ext !== ".docx") return reject("Only PDF or DOCX files are accepted.");
    const type = file.type.toLowerCase();
    const expected = ext === ".pdf" ? PDF_MIME : DOCX_MIME;
    if (type !== expected && !UNKNOWN_MIMES.has(type)) {
      return reject("The file type does not match a PDF or DOCX document.");
    }
    if (file.size > MAX_UPLOAD_BYTES) return reject("Resumes can be at most 5 MB.");

    const rawLabel = body["label"];
    const label = (typeof rawLabel === "string" ? rawLabel.trim() : "") || file.name;
    addResume(deps.paths, label, file.name, new Uint8Array(await file.arrayBuffer()));
    return c.redirect("/setup?saved=1");
  });

  app.post("/resumes/:id/delete", (c) => {
    const id = c.req.param("id");
    const profile = loadProfile(deps.paths);
    if (!profile?.resumes.some((r) => r.id === id)) return c.text("Resume not found.", 404);
    const file = resumePath(deps.paths, id);
    saveProfile(deps.paths, { ...profile, resumes: profile.resumes.filter((r) => r.id !== id) });
    fs.rmSync(file, { force: true });
    return c.redirect("/setup?saved=1");
  });

  app.use("/logins", noStore);
  app.use("/logins/*", noStore);

  app.get("/logins", (c) => loginsPage(c));

  // POST with the host in the body, so a password page can never be reached by a link or from history.
  app.post("/logins/reveal", async (c) => {
    const rawHost = (await c.req.parseBody())["host"];
    const host = typeof rawHost === "string" ? rawHost.trim() : "";
    if (host === "") return loginsPage(c, { error: "Choose a site to reveal.", status: 400 });
    let login: { username: string; password: string } | null;
    try {
      login = deps.vault.get(host);
    } catch {
      // The vault's own message can name files; show a fixed one.
      return loginsPage(c, {
        error: "That login could not be opened. Check the host, and that the key file is still next to the vault file.",
        status: 400,
      });
    }
    if (login === null) return loginsPage(c, { error: "No login is saved for that site.", status: 404 });
    return c.html(renderReveal({ host, ...login }));
  });

  app.get("/jobs", (c) => jobsPage(c));

  app.post("/jobs", upload, async (c) => {
    const body = await c.req.parseBody();
    const rawText = body["text"];
    const text = typeof rawText === "string" ? rawText : "";
    const file = body["screenshot"];

    let image: { mediaType: string; bytes: Uint8Array } | undefined;
    if (file instanceof File && file.size > 0) {
      if (file.size > MAX_UPLOAD_BYTES) {
        return jobsPage(c, { error: "Screenshots can be at most 5 MB.", text, status: 400 });
      }
      image = { mediaType: file.type, bytes: new Uint8Array(await file.arrayBuffer()) };
    }

    let input: JobInput;
    try {
      input = await normaliseIntake(image ? { text, image } : { text }, deps.fetchFn);
    } catch (err) {
      if (!(err instanceof IntakeError)) throw err;
      const message = err.code === "linkedin_url" ? LINKEDIN_MESSAGE : err.message;
      return jobsPage(c, { error: message, text, status: 400 });
    }

    const job = deps.repo.insertJob({
      sourceKind: input.kind === "image" ? "image" : input.url ? "url" : "text",
      sourceText: input.kind === "image" ? input.note : input.text,
      sourceUrl: input.kind === "text" ? input.url : null,
    });
    await processJob(job.id, input, deps);
    return c.redirect(`/jobs/${job.id}`);
  });

  app.get("/jobs/:id", (c) => {
    const id = parseId(c.req.param("id"));
    const job = id === null ? null : deps.repo.get(id);
    return job ? jobPage(c, job) : c.text("Job not found.", 404);
  });

  app.post("/jobs/:id/answer", async (c) => {
    const id = parseId(c.req.param("id"));
    const job = id === null ? null : deps.repo.get(id);
    if (!job) return c.text("Job not found.", 404);
    if (job.state === "expired") return jobPage(c, job, { error: EXPIRED_MESSAGE, status: 400 });
    if (job.state !== "needs_input" || job.pendingQuestion === null) {
      return jobPage(c, job, { error: "This job is not waiting for an answer.", status: 400 });
    }

    const body = await c.req.parseBody();
    const rawAnswer = body["answer"];
    const answer = typeof rawAnswer === "string" ? rawAnswer.trim() : "";
    // The form names the question it showed. An answer for any other question (an old tab, a
    // second click after the job moved on) must not be filed under the one that is open now.
    const shown = body["expectedQuestion"];
    if (typeof shown !== "string" || unifyBreaks(shown) !== unifyBreaks(job.pendingQuestion)) {
      return jobPage(c, job, { error: STALE_ANSWER_MESSAGE, status: 409 });
    }
    if (answer === "" && job.pendingQuestion !== NO_RESUME_QUESTION) {
      return jobPage(c, job, { error: "Type an answer first.", status: 400 });
    }
    try {
      // Checked again inside the pipeline queue, where this answer may have waited behind other runs.
      await answerQuestion(job.id, answer, deps, { expectedQuestion: job.pendingQuestion });
    } catch (err) {
      if (!(err instanceof StaleAnswerError)) throw err;
      const now = deps.repo.get(job.id) ?? job;
      return now.state === "expired"
        ? jobPage(c, now, { error: EXPIRED_MESSAGE, status: 400 })
        : jobPage(c, now, { error: STALE_ANSWER_MESSAGE, status: 409 });
    }
    return c.redirect(`/jobs/${job.id}`);
  });

  app.post("/jobs/:id/retry", async (c) => {
    const id = parseId(c.req.param("id"));
    const job = id === null ? null : deps.repo.get(id);
    if (!job) return c.text("Job not found.", 404);
    if (retryKind(job, deps.getSettings().practiceMode, deps.repo.applicationsFor(job.id)) === null) {
      return jobPage(c, job, { error: "This job cannot be retried.", status: 400 });
    }
    try {
      await retryJob(job.id, deps);
    } catch (err) {
      if (!(err instanceof RetryError)) throw err;
      return jobPage(c, job, { error: err.message, status: 400 });
    }
    return c.redirect(`/jobs/${job.id}`);
  });

  // Only the job pages link here, and only for files the form channel wrote.
  app.get("/screenshots/:file", (c) => {
    const bytes = readScreenshot(deps.paths.screenshotsDir, c.req.param("file"));
    if (bytes === null) return c.text("Screenshot not found.", 404);
    c.header("Content-Type", "image/png");
    c.header("Cache-Control", "no-store");
    return c.body(new Uint8Array(bytes));
  });

  app.post("/jobs/:id/done", async (c) => {
    const id = parseId(c.req.param("id"));
    const job = id === null ? null : deps.repo.get(id);
    if (!job) return c.text("Job not found.", 404);
    if (!canMarkDone(job, deps.repo.applicationsFor(job.id))) {
      return jobPage(c, job, { error: "This job is not waiting for you.", status: 400 });
    }
    try {
      // Checked again inside the pipeline queue: a run may have finished the job meanwhile.
      await markFormDone(job.id, deps);
    } catch (err) {
      if (!(err instanceof RetryError)) throw err;
      return jobPage(c, deps.repo.get(job.id) ?? job, { error: err.message, status: 400 });
    }
    return c.redirect(`/jobs/${job.id}`);
  });

  app.post("/jobs/:id/retry-form", async (c) => {
    const id = parseId(c.req.param("id"));
    const job = id === null ? null : deps.repo.get(id);
    if (!job) return c.text("Job not found.", 404);
    if (deps.getSettings().practiceMode) {
      return jobPage(c, job, { error: "Turn practice mode off in Setup first: Retry form once is for a real submit.", status: 400 });
    }
    if (!canRetryFormOnce(job, deps.repo.applicationsFor(job.id), false)) {
      return jobPage(c, job, { error: "The form can't be retried: it did not end unconfirmed, or its one retry is used.", status: 400 });
    }
    try {
      await retryFormOnce(job.id, deps);
    } catch (err) {
      if (!(err instanceof RetryError)) throw err;
      return jobPage(c, job, { error: err.message, status: 400 });
    }
    return c.redirect(`/jobs/${job.id}`);
  });

  app.post("/jobs/:id/retry-portal", async (c) => {
    const id = parseId(c.req.param("id"));
    const job = id === null ? null : deps.repo.get(id);
    if (!job) return c.text("Job not found.", 404);
    if (deps.getSettings().practiceMode) {
      return jobPage(c, job, { error: "Turn practice mode off in Setup first: Retry portal once is for a real application.", status: 400 });
    }
    if (!canRetryPortalOnce(job, deps.repo.applicationsFor(job.id), false)) {
      return jobPage(c, job, {
        error: "The portal application can't be retried: it did not end unconfirmed, or its one retry is used.",
        status: 400,
      });
    }
    try {
      // Checked again inside the pipeline queue; it also refuses while portal applications are off.
      await retryPortalOnce(job.id, deps);
    } catch (err) {
      if (!(err instanceof RetryError)) throw err;
      return jobPage(c, deps.repo.get(job.id) ?? job, { error: err.message, status: 400 });
    }
    return c.redirect(`/jobs/${job.id}`);
  });

  return app;
}
