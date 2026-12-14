import type { Triage } from "../ai/types.js";
import type { ApplicationRow, JobRow } from "../db/jobs.js";
import { isSecretLabel } from "../pipeline/secretLabel.js";
import type { Profile } from "../profile/schema.js";
import type { FieldErrors, SetupForm } from "./setupForm.js";

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const e = escapeHtml;

const CSS = `
body{font-family:system-ui,sans-serif;max-width:60rem;margin:1.5rem auto;padding:0 1rem;line-height:1.45;color:#1b1b1b}
nav a{margin-right:1rem}
h1,h2{margin-top:1.5rem}
fieldset{margin:1rem 0;padding:.75rem 1rem;border:1px solid #bbb}
label{display:block;margin:.5rem 0 .15rem;font-weight:600}
input[type=text],input[type=email],input[type=password],input[type=number],textarea{width:100%;box-sizing:border-box;padding:.35rem;font:inherit}
textarea{min-height:6rem}
table{border-collapse:collapse;width:100%}
th,td{border-bottom:1px solid #ddd;padding:.35rem .5rem;text-align:left;vertical-align:top}
button{padding:.4rem .9rem;font:inherit;cursor:pointer}
pre{white-space:pre-wrap;background:#f6f6f6;padding:.6rem;border:1px solid #ddd}
.error{color:#a40000}
.notice{background:#eef6ee;border:1px solid #9c9;padding:.5rem .75rem}
.warn{background:#fff7e0;border:1px solid #d8b84a;padding:.5rem .75rem}
.errbox{background:#fdeaea;border:1px solid #c66;padding:.5rem .75rem}
.row{display:grid;grid-template-columns:repeat(auto-fit,minmax(9rem,1fr));gap:.5rem;margin-bottom:.5rem}
.hint{color:#555;font-size:.9em}
.state{font-weight:700}
.question{white-space:pre-wrap}
.shot{max-width:100%;border:1px solid #bbb}
`;

export function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${e(title)} - JobAutomate</title><style>${CSS}</style></head>
<body><nav><a href="/jobs">Jobs</a><a href="/search">Search</a><a href="/logins">Logins</a><a href="/setup">Setup</a></nav>
${body}
</body></html>`;
}

function fieldError(errors: FieldErrors, key: string): string {
  const msg = errors[key];
  return msg === undefined ? "" : `<div class="error">${e(msg)}</div>`;
}

function rowErrors(errors: FieldErrors, group: string, index: number): string {
  const prefix = `${group}.${index}.`;
  return Object.entries(errors)
    .filter(([k]) => k.startsWith(prefix))
    .map(([k, msg]) => `<div class="error">${e(k.slice(prefix.length))}: ${e(msg)}</div>`)
    .join("");
}

function textInput(name: string, label: string, value: string, errors: FieldErrors, type = "text"): string {
  return `<label for="${e(name)}">${e(label)}</label>
<input type="${type}" id="${e(name)}" name="${e(name)}" value="${e(value)}">${fieldError(errors, name)}`;
}

function cell(name: string, placeholder: string, value: string): string {
  return `<input type="text" name="${e(name)}" placeholder="${e(placeholder)}" aria-label="${e(placeholder)}" value="${e(value)}">`;
}

export type SetupView = {
  form: SetupForm;
  errors: FieldErrors;
  notice?: string;
  hasApiKey: boolean;
  /** How many extra Anthropic API keys are stored. The keys themselves are never rendered. */
  extraKeyCount: number;
  /** True when a main or extra API key is saved; the subscription backup needs one. */
  hasAnyApiKey: boolean;
  /** How many Claude subscription tokens are stored. The tokens themselves are never rendered. */
  subscriptionTokenCount: number;
  /** The latest Claude Code check, or null before the first one. Its message never holds a secret. */
  claudeCheck: { ok: boolean; message: string } | null;
  hasAppPassword: boolean;
  hasBotToken: boolean;
  /** Shown so the user can send `/start <code>` to the bot. */
  pairingCode: string;
  /** True once a chat is bound. The chat id itself is never rendered. */
  paired: boolean;
  hasExtensionToken: boolean;
  /** Set only on the one page view right after the token was created. */
  newExtensionToken?: string;
  resumes: Profile["resumes"];
  resumeError?: string;
};

function secretInput(
  name: string,
  label: string,
  stored: boolean,
  errors: FieldErrors,
  required = true,
  emptyHint?: string,
): string {
  const hint = stored ? "A value is stored. Leave blank to keep it." : (emptyHint ?? (required ? "Required." : "Optional."));
  // No value attribute, ever: stored secrets are never sent back to the browser.
  return `<label for="${name}">${e(label)}</label>
<input type="password" id="${name}" name="${name}" value="" autocomplete="off">
<div class="hint">${hint}</div>${fieldError(errors, name)}`;
}

// The textarea is always rendered empty: stored keys are never sent back to the browser, only their count.
function extraKeysInput(count: number, errors: FieldErrors): string {
  const stored =
    count > 0
      ? `${count} more ${count === 1 ? "key" : "keys"} saved. Leave blank to keep them; keys typed here replace them.`
      : "Optional.";
  const remove =
    count > 0
      ? `<label><input type="checkbox" name="removeExtraAnthropicApiKeys" value="on"> Remove the saved extra keys</label>`
      : "";
  return `<label for="extraAnthropicApiKeys">More Anthropic API keys (optional, one per line)</label>
<textarea id="extraAnthropicApiKeys" name="extraAnthropicApiKeys" autocomplete="off" spellcheck="false"></textarea>
<div class="hint">${e(stored)} Claude calls use the main key first and move to the next key when a key is rejected, rate limited or out of credit. Keys from one Anthropic organization share the same limits.</div>
${remove}${fieldError(errors, "extraAnthropicApiKeys")}`;
}

// Always rendered empty, like the extra keys: only the count of stored tokens is shown.
function subscriptionTokensInput(count: number, errors: FieldErrors): string {
  const stored =
    count > 0
      ? `${count} ${count === 1 ? "token" : "tokens"} saved. Leave blank to keep them; tokens typed here replace them.`
      : "Optional. Without tokens, the app uses the account Claude Code is logged in with on this computer.";
  const remove =
    count > 0
      ? `<label><input type="checkbox" name="removeClaudeSubscriptionTokens" value="on"> Remove the saved tokens</label>`
      : "";
  return `<label for="claudeSubscriptionTokens">Claude subscription tokens (optional, one per line)</label>
<textarea id="claudeSubscriptionTokens" name="claudeSubscriptionTokens" autocomplete="off" spellcheck="false"></textarea>
<div class="hint">${e(stored)} Make one per Claude account with <code>claude setup-token</code>. The app uses the first token and moves to the next when its limit is reached.</div>
${remove}${fieldError(errors, "claudeSubscriptionTokens")}`;
}

/** Plain text; escaped when rendered. */
export const AI_CHOICE_TEXT = {
  legend: "How should the app reach Claude?",
  subscription: "My Claude subscription (uses the Claude Code installed on this computer)",
  api: "Anthropic API keys (pay as you go)",
  note: "Uses the same limits as your own Claude use. When the limit is reached, jobs fail until it resets and you press Retry.",
  backup: "When the subscription limit is reached, use the API keys",
};

// The Check button submits a separate form (see the empty forms after the main one), like Unpair.
function claudeSection(view: SetupView): string {
  const { form, errors } = view;
  const radio = (value: string, label: string): string =>
    `<label><input type="radio" name="aiMode" value="${e(value)}"${form.aiMode === value ? " checked" : ""}> ${e(label)}</label>`;
  const check = view.claudeCheck;
  const checkLine = check
    ? `<p class="${check.ok ? "hint" : "warn"}">${e(check.message)}</p>`
    : `<p class="hint">Claude Code has not been checked yet.</p>`;
  const backupHint = view.hasAnyApiKey
    ? "Off by default. When ticked, a call the subscription limit refused is sent with your API keys, which spends API credit."
    : "Save at least one API key below to use this.";
  return `<fieldset><legend>${e(AI_CHOICE_TEXT.legend)}</legend>
${radio("subscription", AI_CHOICE_TEXT.subscription)}
${radio("api", AI_CHOICE_TEXT.api)}${fieldError(errors, "aiMode")}
<div class="hint">${e(AI_CHOICE_TEXT.note)}</div>
${textInput("claudeCommand", "Claude Code command (subscription only)", form.claudeCommand, errors)}
<div class="hint">Usually just claude. Enter the full path if the app cannot find it.</div>
${subscriptionTokensInput(view.subscriptionTokenCount, errors)}
${checkLine}
<button type="submit" form="claude-check-form">Check Claude Code</button>
<div class="hint">The check uses the saved command. Save first if you changed it.</div>
<label><input type="checkbox" name="useApiKeysWhenLimited" value="on"${form.useApiKeysWhenLimited && view.hasAnyApiKey ? " checked" : ""}${view.hasAnyApiKey ? "" : " disabled"}> ${e(AI_CHOICE_TEXT.backup)}</label>
<div class="hint">${e(backupHint)}</div>
</fieldset>`;
}

// The Unpair and Regenerate buttons sit inside their fieldsets but submit separate forms (see the
// empty forms after the main one), because forms cannot be nested.
function telegramSection(view: SetupView): string {
  return `<fieldset><legend>Telegram</legend>
<div class="hint">Optional. Create a bot with @BotFather, paste its token here and save. Then send <code>/start ${e(view.pairingCode)}</code> to the bot from the chat that should control this tool. Only that chat is ever answered.</div>
${secretInput("telegramBotToken", "Telegram bot token", view.hasBotToken, view.errors, false)}
<p>Pairing code: <code>${e(view.pairingCode)}</code><br>
Paired: <strong>${view.paired ? "yes" : "no"}</strong></p>
<button type="submit" form="unpair-form">Unpair</button>
<div class="hint">Unpair removes the bound chat and creates a new pairing code. The bot token stays.</div>
</fieldset>`;
}

function extensionSection(view: SetupView): string {
  const token = view.newExtensionToken;
  const state =
    token !== undefined
      ? `<div class="notice"><strong>Your extension token. It is shown only this once, so copy it now:</strong><br><code>${e(token)}</code></div>`
      : view.hasExtensionToken
        ? `<p>Token: <code>................</code><br><span class="hint">A token is stored. It is only shown right after it is created.</span></p>`
        : `<p class="hint">A token is created the first time you save this page.</p>`;
  const regenerate = view.hasExtensionToken
    ? `<button type="submit" form="extension-form">Regenerate</button>
<div class="hint">Regenerate creates a new token and the old one stops working. Paste the new one into the extension's options page.</div>`
    : "";
  return `<fieldset><legend>Browser extension</legend>
<div class="hint">The extension sends the page you are reading to this app. It needs this token and this app's port (the number in your address bar).</div>
${state}
${regenerate}
</fieldset>`;
}

/** Shown on the setup page above the portal settings. Plain text; escaped when rendered. */
export const PORTAL_RISK_TEXT = [
  "Applying through a job portal such as Naukri with automation may break the terms of use of the portal and can get your account restricted.",
  "Assisted (the default) fills in what it can and stops before the final click, so you finish each application yourself.",
  "Auto submits applications by itself, so it uses a low daily cap and slow pacing. Keep both low.",
  "The browser with the JobAutomate extension must stay open while this runs.",
];

function portalSection(form: SetupForm, errors: FieldErrors): string {
  const option = (value: string, label: string): string =>
    `<option value="${e(value)}"${form.portalApplyMode === value ? " selected" : ""}>${e(label)}</option>`;
  return `<fieldset><legend>Portal applications</legend>
<div class="warn">${PORTAL_RISK_TEXT.map((line) => `<p>${e(line)}</p>`).join("")}</div>
<label for="portalApplyMode">Portal apply mode</label>
<select id="portalApplyMode" name="portalApplyMode">${option("off", "Off (never touch a portal)")}${option("assisted", "Assisted (you click the final button)")}${option("auto", "Auto (submits by itself)")}</select>${fieldError(errors, "portalApplyMode")}
<label for="dailyPortalCap">Daily portal cap</label>
<input type="number" id="dailyPortalCap" name="dailyPortalCap" value="${e(form.dailyPortalCap)}">${fieldError(errors, "dailyPortalCap")}
<label for="portalPacingSeconds">Seconds between two portal applications (at least 45)</label>
<input type="number" id="portalPacingSeconds" name="portalPacingSeconds" value="${e(form.portalPacingSeconds)}">${fieldError(errors, "portalPacingSeconds")}
</fieldset>`;
}

export function renderSetup(view: SetupView): string {
  const { form, errors } = view;
  const summary = Object.keys(errors).length
    ? `<div class="errbox"><strong>Some fields need fixing.</strong> Nothing was saved. See the messages in red below.</div>`
    : "";
  const notice = view.notice ? `<div class="notice">${e(view.notice)}</div>` : "";

  const edu = form.education
    .map(
      (r, i) => `<div class="row">${cell("eduDegree", "Degree", r.degree)}${cell("eduField", "Field", r.field)}
${cell("eduInstitution", "Institution", r.institution)}${cell("eduStartYear", "Start year", r.startYear)}
${cell("eduEndYear", "End year", r.endYear)}${cell("eduScore", "Score (optional)", r.score)}</div>${rowErrors(errors, "education", i)}`,
    )
    .join("");
  const exp = form.experience
    .map(
      (r, i) => `<div class="row">${cell("expCompany", "Company", r.company)}${cell("expTitle", "Title", r.title)}
${cell("expStart", "Start (e.g. 2020-07)", r.start)}${cell("expEnd", "End (blank = current)", r.end)}</div>
<textarea name="expHighlights" placeholder="Highlights, one per line" aria-label="Highlights">${e(r.highlights)}</textarea>${rowErrors(errors, "experience", i)}`,
    )
    .join("");
  const answers = form.answers
    .map((r) => `<div class="row">${cell("answerKey", "Question", r.key)}${cell("answerValue", "Answer", r.value)}</div>`)
    .join("");

  const resumes = view.resumes.length
    ? `<table><tr><th>Label</th><th>File</th><th></th></tr>${view.resumes
        .map(
          (r) => `<tr><td>${e(r.label)}</td><td>${e(r.fileName)}</td>
<td><form method="post" action="/resumes/${encodeURIComponent(r.id)}/delete"><button>Delete</button></form></td></tr>`,
        )
        .join("")}</table>`
    : `<p class="warn">No resume yet. Upload at least one PDF or DOCX below.</p>`;
  const resumeError = view.resumeError ? `<div class="errbox">${e(view.resumeError)}</div>` : "";

  return layout(
    "Setup",
    `<h1>Setup</h1>${notice}${summary}
<form method="post" action="/setup">
${claudeSection(view)}
<fieldset><legend>Accounts</legend>
${secretInput("anthropicApiKey", "Anthropic API key", view.hasApiKey, errors, true, "Needed when the app uses API keys.")}
${extraKeysInput(view.extraKeyCount, errors)}
${textInput("gmailAddress", "Gmail address", form.gmailAddress, errors, "email")}
${secretInput("gmailAppPassword", "Gmail app password", view.hasAppPassword, errors)}
</fieldset>
${telegramSection(view)}
${extensionSection(view)}
<fieldset><legend>Profile</legend>
${textInput("fullName", "Full name", form.fullName, errors)}
${textInput("email", "Contact email", form.email, errors)}
${textInput("phone", "Phone", form.phone, errors)}
${textInput("location", "Location", form.location, errors)}
${textInput("linkedin", "LinkedIn profile URL", form.linkedin, errors)}
${textInput("github", "GitHub URL", form.github, errors)}
${textInput("portfolio", "Portfolio URL", form.portfolio, errors)}
<label for="summary">Summary</label><textarea id="summary" name="summary">${e(form.summary)}</textarea>${fieldError(errors, "summary")}
${textInput("skills", "Skills (comma separated)", form.skills, errors)}
</fieldset>
<fieldset><legend>Education</legend>${edu}<div class="hint">Save to get another empty row.</div></fieldset>
<fieldset><legend>Experience</legend>${exp}<div class="hint">Save to get another empty row.</div></fieldset>
<fieldset><legend>Common answers</legend>
<div class="hint">Used when a job post asks. Rows with an empty answer are ignored.</div>${answers}
</fieldset>
<fieldset><legend>Settings</legend>
<label><input type="checkbox" name="practiceMode" value="on"${form.practiceMode ? " checked" : ""}> Practice mode (write emails but do not send them)</label>
<label for="fitThreshold">Fit threshold (0-100)</label>
<input type="number" id="fitThreshold" name="fitThreshold" value="${e(form.fitThreshold)}">${fieldError(errors, "fitThreshold")}
<label for="dailyEmailCap">Daily email cap</label>
<input type="number" id="dailyEmailCap" name="dailyEmailCap" value="${e(form.dailyEmailCap)}">${fieldError(errors, "dailyEmailCap")}
<label for="dailyFormCap">Daily application form cap</label>
<input type="number" id="dailyFormCap" name="dailyFormCap" value="${e(form.dailyFormCap)}">${fieldError(errors, "dailyFormCap")}
<label><input type="checkbox" name="allowAccountCreation" value="on"${form.allowAccountCreation ? " checked" : ""}> Allow creating accounts on career sites (new logins are stored encrypted on this computer)</label>
<label><input type="checkbox" name="browserHeadless" value="on"${form.browserHeadless ? " checked" : ""}> Run the browser hidden (leave off to watch it fill in forms)</label>
</fieldset>
${portalSection(form, errors)}
<button type="submit">Save</button>
</form>
<form id="unpair-form" method="post" action="/telegram/unpair"></form>
<form id="claude-check-form" method="post" action="/setup/check-claude-code"></form>
<form id="extension-form" method="post" action="/extension/regenerate"></form>
<h2>Resumes</h2>${resumeError}${resumes}
<form method="post" action="/resumes" enctype="multipart/form-data">
<label for="label">Label</label><input type="text" id="label" name="label">
<label for="file">PDF or DOCX, up to 5 MB</label>
<input type="file" id="file" name="file" accept=".pdf,.docx">
<p><button type="submit">Upload resume</button></p>
</form>`,
  );
}

export type LoginsView = {
  logins: { host: string; username: string; createdAt: string }[];
  vaultFile: string;
  vaultKeyFile: string;
  error?: string;
};

export function renderLogins(view: LoginsView): string {
  const error = view.error ? `<div class="errbox">${e(view.error)}</div>` : "";
  const rows = view.logins
    .map(
      (l) => `<tr><td>${e(l.host)}</td><td>${e(l.username)}</td><td>${e(l.createdAt)}</td>
<td><form method="post" action="/logins/reveal"><input type="hidden" name="host" value="${e(l.host)}"><button type="submit">Reveal</button></form></td></tr>`,
    )
    .join("");
  return layout(
    "Logins",
    `<h1>Logins</h1>${error}
<p>Accounts the tool created on career sites. Passwords are stored encrypted and are only shown when you press Reveal.</p>
${
  view.logins.length
    ? `<table><tr><th>Site</th><th>Username</th><th>Created</th><th></th></tr>${rows}</table>`
    : "<p>No logins saved yet.</p>"
}
<p class="hint">Stored in <code>${e(view.vaultFile)}</code>. The key that opens it is <code>${e(view.vaultKeyFile)}</code>. Keep both private, and back them up together.</p>`,
  );
}

/** Shown once, as the direct answer to the Reveal POST. The password is never put in a URL. */
export function renderReveal(view: { host: string; username: string; password: string }): string {
  return layout(
    "Login",
    `<h1>Login for ${e(view.host)}</h1>
<table><tr><th>Username</th><td>${e(view.username)}</td></tr>
<tr><th>Password</th><td><code>${e(view.password)}</code></td></tr></table>
<p class="hint">This page is not saved by your browser. Go back to <a href="/logins">Logins</a> to hide it again.</p>`,
  );
}

export type JobSummary = {
  id: number;
  createdAt: string;
  company: string;
  role: string;
  fit: string;
  state: string;
  reason: string;
  /** Set for a job auto search found: the board's name and its listing page. */
  foundVia?: FoundVia | null;
};

/** Where auto search found a job (D2 attribution): the board's name and the listing URL. */
export type FoundVia = { label: string; url: string | null };

/** "Found by search · via <board>", the board name linking to its listing page in a new tab. */
export function foundViaLine(via: FoundVia): string {
  const name = via.url !== null && /^https?:\/\//i.test(via.url)
    ? `<a href="${e(via.url)}" rel="noopener noreferrer" target="_blank">${e(via.label)}</a>`
    : e(via.label);
  return `Found by search · via ${name}`;
}

export function renderJobs(view: {
  jobs: JobSummary[];
  practiceMode: boolean;
  error?: string;
  text?: string;
}): string {
  const banner = view.practiceMode
    ? `<p class="warn">Practice mode is on. Emails are written and recorded, but not sent. Turn it off in <a href="/setup">Setup</a>.</p>`
    : "";
  const error = view.error ? `<div class="errbox">${e(view.error)}</div>` : "";
  const rows = view.jobs
    .map(
      (j) => `<tr><td>${e(j.createdAt)}</td><td>${e(j.company)}</td><td>${e(j.role)}${j.foundVia ? `<div class="hint">${foundViaLine(j.foundVia)}</div>` : ""}</td><td>${e(j.fit)}</td>
<td class="state">${e(j.state)}</td><td>${e(j.reason)}</td><td><a href="/jobs/${j.id}">Open</a></td></tr>`,
    )
    .join("");
  return layout(
    "Jobs",
    `<h1>Jobs</h1>${banner}
<h2>Add a job post</h2>${error}
<form method="post" action="/jobs" enctype="multipart/form-data">
<label for="text">Paste the post text, or a link to a public job page</label>
<textarea name="text" id="text">${e(view.text ?? "")}</textarea>
<label for="screenshot">Or upload a screenshot (PNG, JPEG or WebP, up to 5 MB)</label>
<input type="file" id="screenshot" name="screenshot" accept="image/png,image/jpeg,image/webp">
<p><button type="submit">Process</button></p>
</form>
<h2>All jobs</h2>
${
  view.jobs.length
    ? `<table><tr><th>Created</th><th>Company</th><th>Role</th><th>Fit</th><th>State</th><th>Reason</th><th></th></tr>${rows}</table>`
    : "<p>No jobs yet.</p>"
}`,
  );
}

function safeLink(url: string): string {
  return /^https?:\/\//i.test(url) ? `<a href="${e(url)}" rel="noreferrer noopener">${e(url)}</a>` : e(url);
}

function textField(record: Record<string, unknown>, key: string): string {
  const v = record[key];
  return typeof v === "string" ? v : "";
}

function parsePayload(json: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(json);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** An outside link that opens in a new tab. Anything that is not http(s) is shown as plain text. */
function blankLink(url: string): string {
  return /^https?:\/\//i.test(url) ? `<a href="${e(url)}" rel="noopener noreferrer" target="_blank">${e(url)}</a>` : e(url);
}

type Fill = { label: string; value: string };

function readFills(payload: Record<string, unknown>): Fill[] {
  const raw = payload["fills"];
  if (!Array.isArray(raw)) return [];
  const fills: Fill[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const { label, value } = item as Record<string, unknown>;
    if (typeof label === "string" && typeof value === "string") fills.push({ label, value });
  }
  return fills;
}

function screenshotName(payload: Record<string, unknown>): string | null {
  const name = textField(payload, "screenshotPath").split(/[\\/]/).pop() ?? "";
  return /^\d+-\d+(-after)?\.png$/.test(name) ? name : null;
}

function renderFormApplication(a: ApplicationRow, p: Record<string, unknown>): string {
  const legend = `${e(a.channel)} - ${e(a.status)} - ${e(a.createdAt)}`;
  const error = a.error ? `<p class="error"><strong>Error:</strong> ${e(a.error)}</p>` : "";
  if (p["markedByUser"] === true) {
    return `<fieldset><legend>${legend}</legend>
<p>You marked this application as done yourself.<br><strong>Form:</strong> ${blankLink(a.target)}</p>${error}</fieldset>`;
  }
  const fills = readFills(p);
  const rows = fills
    .map((f) => `<tr><td>${e(f.label)}</td>\n<td>${isSecretLabel(f.label) ? "(hidden)" : e(f.value)}</td></tr>`)
    .join("");
  const shot = screenshotName(p);
  const outcome = textField(p, "outcome");
  const detail = textField(p, "detail");
  const resume = textField(p, "resumeLabel");
  return `<fieldset><legend>${legend}</legend>
<p><strong>Form:</strong> ${blankLink(textField(p, "url") || a.target)}<br>
<strong>Resume:</strong> ${e(resume)}<br>
<strong>Outcome:</strong> ${e(outcome)}${detail ? ` - ${e(detail)}` : ""}</p>
${rows ? `<table><tr><th>Question</th><th>Answer</th></tr>${rows}</table>` : "<p>No answers were filled in.</p>"}
${shot ? `<p><a href="/screenshots/${shot}" target="_blank" rel="noopener noreferrer"><img src="/screenshots/${shot}" class="shot" alt="Screenshot of the application form"></a></p>` : ""}
${error}</fieldset>`;
}

function renderApplication(a: ApplicationRow): string {
  const p = parsePayload(a.payloadJson);
  if (a.channel === "form") return renderFormApplication(a, p);
  if (a.channel === "portal") return renderPortalApplication(a, p);
  const resume = [textField(p, "resumeLabel"), textField(p, "resumeFileName")].filter((s) => s !== "").join(" / ");
  return `<fieldset><legend>${e(a.channel)} - ${e(a.status)} - ${e(a.createdAt)}</legend>
<p><strong>To:</strong> ${e(a.target)}<br>
<strong>Subject:</strong> ${e(textField(p, "subject"))}<br>
<strong>Resume:</strong> ${e(resume)}</p>
<pre>${e(textField(p, "body"))}</pre>
${a.error ? `<p class="error"><strong>Error:</strong> ${e(a.error)}</p>` : ""}</fieldset>`;
}

function answerLabel(kind: "fact_check" | "recipient_confirm" | null): string {
  if (kind === "fact_check") {
    return "Type yes if these claims are true. Anything else rejects them: say what is true instead, for example: no, 3 years";
  }
  if (kind === "recipient_confirm") {
    return "Type yes only if each address matches the screenshot exactly. Anything else stops this job and nothing is sent";
  }
  return "Your answer (saved to your profile for next time)";
}

// Plain-language meaning of the reason codes the form channel leaves on a job.
// Every reason that stops before a submit click ends with "press Retry": the general Retry re-runs
// the form for those (RETRYABLE_HANDOFF_REASONS in pipeline/processJob.ts).
const FORM_REASON_HELP: Record<string, string> = {
  captcha: "The site shows a CAPTCHA (a test that checks you are a person). The tool never solves it. Finish this application yourself, or clear the CAPTCHA in the tool's browser and press Retry.",
  validation_error: "The site reported a problem with the answers after sending (a missing or invalid field). Check the screenshot, then finish the form yourself.",
  login_required: "The site wants you to log in first, and no saved login got through. Log in yourself and apply, or log in once in the tool's browser and press Retry.",
  register_required: "The site wants you to create an account first. Make one yourself and apply, or allow account creation in Setup and press Retry.",
  account_creation_disabled: "The site needs an account, and creating accounts is switched off in Setup. Make an account yourself, or switch it on in Setup and press Retry.",
  practice_mode: "Practice mode is on, so the tool did not log in or create an account. Turn practice mode off in Setup and press Retry to do it for real.",
  verification_timeout: "The tool created the account, but no verification mail arrived within 3 minutes. Confirm the mail yourself (the login is on the Logins page), then press Retry.",
  verification_failed: "The tool could not use the verification code or link from the mail. Confirm the account yourself (the login is on the Logins page), then press Retry.",
  registration_failed: "The tool could not create an account on the site (no usable sign-up form, or the site refused it). Nothing was sent. Make an account yourself, then press Retry.",
  registration_incomplete: "The sign-up form asks for something the tool has no answer for. Nothing was sent. Make the account yourself, then press Retry.",
  login_failed: "No saved login got past the site's login or sign-up page (no login form was found, or the site refused the login). Nothing was sent. Log in yourself in the tool's browser, then press Retry.",
  cross_site_redirect: "The site sent the browser to another website during the login, so the tool stopped and typed nothing there. Check the link, then apply yourself or press Retry.",
  combined_application_form: "The sign-in page is really an application form (it asks for a resume or many details). The tool does not send applications from a sign-in page. Apply yourself, or create the account yourself and press Retry.",
  not_found: "The tool could not find an application form on that page. Open the link and apply yourself, or press Retry if the page was only slow.",
  linkedin: "The only way to apply is through LinkedIn. The tool never opens LinkedIn, so apply there yourself.",
  setup_required: "Creating an account needs your Anthropic key and Gmail app password. Finish Setup and press Retry, or apply yourself.",
  linkedin_only: "The only apply link goes to LinkedIn. The tool never opens LinkedIn, so apply there yourself.",
  form_not_found: "The tool could not find an application form on that page. Open the link and apply yourself, or press Retry if the page was only slow.",
  browser_unavailable: "The browser could not start. If Chromium is not installed yet, run `npx playwright install chromium` in the project folder, then press Retry.",
  unconfirmed_submit: "The site gave no clear sign that the form went through. It may already have been received. Check the screenshot and the site before doing anything else.",
  form_error: "The form could not be filled in. Nothing was sent. Check the screenshot, then apply yourself or press Retry.",
};

/** Where the job's portal task stands, for the note on the job page. */
export type PortalWait = "queued" | "working" | "waiting_for_user";

/** The portal handed the job over: its reason code and the portal page. */
export type PortalHandoff = { reason: string | null; url: string | null };

// Plain-language meaning of the reason codes the portal channel leaves on a job (Naukri). Nothing
// here mentions a form screenshot: the portal channel keeps none.
const PORTAL_REASON_HELP: Record<string, string> = {
  portal_queued:
    "The application is queued for the browser extension. Keep the browser open with the JobAutomate extension turned on.",
  portal_login_required:
    "Naukri wants you to log in first. Log in to Naukri in the browser that has the JobAutomate extension, then press Retry. The tool never types, sends or stores your Naukri password.",
  portal_unknown_page:
    "The Naukri page did not look like anything the tool knows, so it stopped without clicking. Open the Naukri tab and apply yourself, then press Mark as done.",
  portal_fill_failed:
    "The tool could not fill in an answer on the Naukri page, so it stopped. Open the Naukri tab and finish the application yourself, then press Mark as done.",
  portal_page_changed:
    "The Naukri page changed while the tool was working on it, so it stopped and clicked nothing more. Open the Naukri tab and finish the application yourself.",
  portal_company_site:
    "Naukri sends applicants for this job to the company site, and the tool could not follow that link. Open the Naukri page, press Apply on company site and apply there yourself. Any apply links the tool found are listed under Triage below.",
  portal_unconfirmed:
    "The tool pressed the final button on Naukri but did not see Naukri confirm the application. It may have gone through. Open Naukri, check Applied jobs, and press Mark as done if it is listed.",
  portal_file_upload:
    "The Naukri page asks for a file upload (such as a resume), which the tool does not do. Open the Naukri tab and finish the application yourself.",
  portal_too_many_steps:
    "The Naukri questions kept going past the tool's step limit, so it stopped. Open the Naukri tab and finish the application yourself.",
  portal_off:
    "Portal applications are switched off in Setup, so nothing was queued for Naukri. Switch Portal apply mode on in Setup, or apply on Naukri yourself.",
  portal_job_not_ready:
    "The extension reported on this job while it was not waiting for a portal application, so the tool stopped. Apply on Naukri yourself, or press Retry if it is offered.",
  portal_url_rejected:
    "The page address is not one the extension may open (only pages on www.naukri.com are allowed), so nothing was opened. Apply on Naukri yourself.",
  portal_runner_error:
    "The browser extension could not finish its work on the Naukri page (it was switched off, the page loaded too slowly, the page moved to another address, or it lost contact with the app), so it stopped. Check that the extension is on, then open the Naukri tab and finish the application yourself and press Mark as done.",
  portal_task_closed:
    "The portal task ended without finishing, usually because the browser extension was not running. Keep the browser open with the extension on, then press Retry.",
  portal_waiting_for_other_question:
    "Another question for this job has to be answered first. The Naukri application starts again after you answer it.",
  decision_error:
    "The tool hit an unexpected error while deciding what to do on the Naukri page, so it stopped. Apply on Naukri yourself, or press Retry if it is offered.",
  unconfirmed_submit:
    "Naukri gave no clear sign that the application went through, so it may already have been sent. Open Naukri and check Applied jobs before doing anything else, then press Mark as done or Retry portal once.",
  fact_check_unresolved:
    "The generated answers could not be checked against your profile after several tries, so the tool stopped. Check your profile in Setup, or apply on Naukri yourself.",
  duplicate: "This role was already applied to (by this tool or by you), so the tool did not apply to it again.",
  daily_cap: "Today's portal cap is reached, so this application waits for tomorrow's sweep or a Retry.",
};

/** The portal line for a code. A timeout or restart reads differently when the user was the one being waited for. */
export function portalHelp(code: string, state: string): string | undefined {
  if (code === "portal_timeout") {
    return state === "needs_user"
      ? "The tool waited for you to finish on Naukri, but the time ran out. Finish the application in the Naukri tab JobAutomate opened, then press Mark as done below."
      : "The browser extension did not report back in time (it may be closed). Keep the browser open with the extension on, then press Retry.";
  }
  if (code === "portal_interrupted") {
    return state === "needs_user"
      ? "The app was restarted while the Naukri tab was waiting for you. Finish the application in the Naukri tab JobAutomate opened if it is not done, then press Mark as done below."
      : "The app was restarted while the extension was working on this application, so the tool stopped. Press Retry to queue it again, or apply on Naukri yourself.";
  }
  return PORTAL_REASON_HELP[code];
}

export const PORTAL_FALLBACK_HELP = "The tool stopped on the Naukri page and needs you to finish the application there.";

function reasonHelp(reason: string | null, state = ""): string {
  if (!reason) return "";
  return reason
    .split(";")
    .map((part) => {
      const match = /^(?:(email|form|portal):\s*)?(.*)$/.exec(part.trim());
      const code = match?.[2] ?? "";
      return match?.[1] === "portal" ? portalHelp(code, state) : FORM_REASON_HELP[code];
    })
    .filter((text): text is string => text !== undefined)
    .map((text) => `<p>${e(text)}</p>`)
    .join("");
}

/** The answers the tool prepared, from the newest application of `channel` that has any, as copyable lines. */
function preparedAnswers(applications: ApplicationRow[], channel: "form" | "portal" = "form"): string {
  const rows = applications.filter((a) => a.channel === channel);
  // The form shows its latest attempt; a portal retry that filled nothing must not hide earlier answers.
  const latest = channel === "form" ? rows.at(-1) : rows.reverse().find((a) => readFills(parsePayload(a.payloadJson)).length > 0);
  if (!latest) return "";
  return readFills(parsePayload(latest.payloadJson))
    .filter((f) => !isSecretLabel(f.label))
    .map((f) => `${f.label}: ${f.value}`)
    .join("\n");
}

function renderHandoff(
  id: number,
  view: { job: JobRow; applications: ApplicationRow[]; applyLink: string | null; portalHandoff: PortalHandoff | null },
): string {
  const portal = view.portalHandoff;
  if (portal !== null) {
    const code = (portal.reason ?? "").replace(/^portal:\s*/, "");
    const help = (code !== "" ? portalHelp(code, "needs_user") : undefined) ?? PORTAL_FALLBACK_HELP;
    const answers = preparedAnswers(view.applications, "portal");
    // After a company-site hand-off the job's own apply links are where to go.
    const companyLink = code === "portal_company_site" && view.applyLink ? `<p>Company apply link: ${blankLink(view.applyLink)}</p>` : "";
    return `<div class="warn"><strong>This application needs you.</strong>
<p>${e(help)}</p>
${portal.url ? `<p>Naukri page: ${blankLink(portal.url)}</p>` : ""}
${companyLink}
${answers ? `<p>Answers the tool prepared (select and copy them if you need them):</p><pre class="answers">${e(answers)}</pre>` : ""}
<form method="post" action="/jobs/${id}/done"><button type="submit">Mark as done</button></form>
<p class="hint">Press this after you finished the application yourself on Naukri. It is saved as sent and the job will not be tried again.</p></div>`;
  }
  const answers = preparedAnswers(view.applications);
  return `<div class="warn"><strong>This application needs you.</strong>
${reasonHelp(view.job.reason, view.job.state)}
${view.applyLink ? `<p>Application page: ${blankLink(view.applyLink)}</p>` : ""}
${answers ? `<p>Prepared answers (select and copy them into the form):</p><pre class="answers">${e(answers)}</pre>` : ""}
<form method="post" action="/jobs/${id}/done"><button type="submit">Mark as done</button></form>
<p class="hint">Press this after you sent the application yourself. It is saved as sent and the job will not be tried again.</p></div>`;
}

const PORTAL_WAIT_NOTE: Record<PortalWait, string> = {
  queued:
    `<div class="notice"><strong>Waiting for the browser extension.</strong>` +
    `<p>This application is queued for Naukri. The browser with the JobAutomate extension must be open to pick it up. Nothing happens until then.</p></div>`,
  working:
    `<div class="notice"><strong>Working on Naukri.</strong>` +
    `<p>The extension is working on this application in a Naukri tab. Leave that tab alone until it finishes.</p></div>`,
  waiting_for_user:
    `<div class="warn"><strong>Your turn on Naukri.</strong>` +
    `<p>Finish the application in the Naukri tab JobAutomate opened. The tool filled in what it could and stopped before the final click. It notices when Naukri confirms the application, and waits up to 30 minutes.</p></div>`,
};

type PortalQuestion = { label: string; kind: string; required: boolean; options: string[] };

function readQuestions(payload: Record<string, unknown>): PortalQuestion[] {
  const raw = payload["questions"];
  if (!Array.isArray(raw)) return [];
  const questions: PortalQuestion[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const { label, kind, required, options } = item as Record<string, unknown>;
    if (typeof label !== "string") continue;
    questions.push({
      label,
      kind: typeof kind === "string" ? kind : "",
      required: required === true,
      options: Array.isArray(options) ? options.filter((o): o is string => typeof o === "string") : [],
    });
  }
  return questions;
}

function renderPortalApplication(a: ApplicationRow, p: Record<string, unknown>): string {
  const legend = `${e(a.channel)} - ${e(a.status)} - ${e(a.createdAt)}`;
  const error = a.error ? `<p class="error"><strong>Error:</strong> ${e(a.error)}</p>` : "";
  if (p["markedByUser"] === true) {
    return `<fieldset><legend>${legend}</legend>
<p>You marked this application as done yourself.<br><strong>Page:</strong> ${blankLink(a.target)}</p>${error}</fieldset>`;
  }
  const mode = textField(p, "mode");
  const outcome = textField(p, "outcome");
  const detail = textField(p, "detail");
  const notes: string[] = [];
  if (mode === "practice") {
    notes.push("Practice mode: the tool only read the page. It did not click Apply, answer anything or submit.");
  }
  if (p["alreadyApplied"] === true) {
    notes.push("Naukri already showed this job as applied, so the tool did not apply again. It is recorded as sent.");
  }
  if (p["byUser"] === true) {
    notes.push("You finished this application yourself in the Naukri tab, and the tool saw Naukri confirm it.");
  }
  const questions = readQuestions(p);
  const fills = readFills(p);
  const questionRows = questions
    .map(
      (q) =>
        `<tr><td>${e(q.label)}</td><td>${e(q.kind)}</td><td>${q.required ? "yes" : "no"}</td><td>${e(q.options.join(", "))}</td></tr>`,
    )
    .join("");
  const fillRows = fills
    .map((f) => `<tr><td>${e(f.label)}</td><td>${isSecretLabel(f.label) ? "(hidden)" : e(f.value)}</td></tr>`)
    .join("");
  const sections: string[] = [];
  if (questionRows) {
    sections.push(`<p>Questions the page asked:</p><table><tr><th>Question</th><th>Type</th><th>Required</th><th>Options</th></tr>${questionRows}</table>`);
  } else if (mode === "practice") {
    sections.push("<p>No questions were read from the page.</p>");
  }
  if (fillRows) {
    sections.push(`<p>Answers given:</p><table><tr><th>Question</th><th>Answer</th></tr>${fillRows}</table>`);
  }
  return `<fieldset><legend>${legend}</legend>
<p><strong>Page:</strong> ${blankLink(textField(p, "url") || a.target)}<br>
<strong>Mode:</strong> ${e(mode)}<br>
<strong>Outcome:</strong> ${e(outcome)}${detail ? ` - ${e(detail)}` : ""}</p>
${notes.map((n) => `<p>${e(n)}</p>`).join("")}
${sections.join("\n")}
${error}</fieldset>`;
}

export function renderJob(view: {
  job: JobRow;
  triage: Triage | null;
  applications: ApplicationRow[];
  noResumeQuestion: string;
  /** Set when the job is parked on a yes/no confirmation instead of a free-text question. */
  pendingKind: "fact_check" | "recipient_confirm" | null;
  /** Which button the page offers for a stuck job, if any. */
  retryAction: "retry" | "send_for_real" | null;
  /** The apply page to open by hand (first usable link of the post), if any. */
  applyLink: string | null;
  /** True while the one manual retry of an unconfirmed form is still unused. */
  canRetryForm: boolean;
  /** True when that retry is only held back because practice mode is on. */
  retryFormAfterPractice?: boolean;
  /** True when the user may record the application as done by hand. */
  canMarkDone: boolean;
  /** Set when the portal channel handed the job over (a needs_user job whose form is not the one waiting). */
  portalHandoff?: PortalHandoff | null;
  /** The job's open portal task, if any: shown as a note about what the extension is doing. */
  portalWait?: PortalWait | null;
  /** True while the one manual retry of an unconfirmed portal submit is still unused and allowed now. */
  canRetryPortal?: boolean;
  /** Why an otherwise available "Retry portal once" is held back: practice mode, or portal apply switched off. */
  retryPortalHeldBack?: "practice" | "off" | null;
  /** Set when auto search found this job. */
  foundVia?: FoundVia | null;
  error?: string;
}): string {
  const { job, triage } = view;
  const id = job.id;
  const t = triage
    ? `<h2>Triage</h2><table>
<tr><th>Company</th><td>${e(triage.company)}</td></tr>
<tr><th>Role</th><td>${e(triage.role)}</td></tr>
<tr><th>Location</th><td>${e(triage.location ?? "")}${triage.isRemote ? " (remote)" : ""}</td></tr>
<tr><th>Fit</th><td>${e(String(triage.fitScore))} - ${e(triage.fitReason)}</td></tr>
<tr><th>Contact emails</th><td>${triage.contactEmails.map(e).join(", ")}</td></tr>
<tr><th>Apply links</th><td>${triage.applyUrls.map(safeLink).join("<br>")}</td></tr>
<tr><th>Requirements</th><td>${triage.requirements.map(e).join("<br>")}</td></tr></table>`
    : "";

  let action = "";
  if (job.state === "needs_input" && job.pendingQuestion !== null) {
    action =
      job.pendingQuestion === view.noResumeQuestion
        ? `<div class="warn"><strong>A resume is needed.</strong>
<p><a href="/setup">Upload a resume on the Setup page</a>, then retry.</p>
<form method="post" action="/jobs/${id}/answer"><input type="hidden" name="expectedQuestion" value="${e(job.pendingQuestion)}"><button type="submit">Retry</button></form></div>`
        : `<div class="warn"><strong>The tool needs an answer:</strong>
<p class="question">${e(job.pendingQuestion)}</p>
<form method="post" action="/jobs/${id}/answer">
<input type="hidden" name="expectedQuestion" value="${e(job.pendingQuestion)}">
<label for="answer">${answerLabel(view.pendingKind)}</label>
<input type="text" id="answer" name="answer" required>
<p><button type="submit">Save answer and continue</button></p></form></div>`;
  } else {
    const parts: string[] = [];
    if (job.state === "needs_user") parts.push(renderHandoff(id, { ...view, portalHandoff: view.portalHandoff ?? null }));
    if (view.retryAction !== null) {
      const label = view.retryAction === "send_for_real" ? "Send for real" : "Retry";
      parts.push(`<form method="post" action="/jobs/${id}/retry"><button type="submit">${label}</button></form>`);
    }
    if (job.state !== "needs_user" && view.canMarkDone) {
      parts.push(`<form method="post" action="/jobs/${id}/done"><button type="submit">Mark as done</button></form>`);
    }
    if (view.canRetryForm) {
      parts.push(`<form method="post" action="/jobs/${id}/retry-form"><button type="submit">Retry form once</button></form>
<p class="hint">The first try may have gone through. Check the screenshot and the site before you retry. This button works once.</p>`);
    }
    if (view.retryFormAfterPractice) {
      parts.push(`<p class="hint">Retry form once becomes available when you turn practice mode off in <a href="/setup">Setup</a>. Practice runs never use it up.</p>`);
    }
    if (view.canRetryPortal) {
      parts.push(`<form method="post" action="/jobs/${id}/retry-portal"><button type="submit">Retry portal once</button></form>
<p class="hint">The first try may have gone through. Open Naukri and check Applied jobs before you retry. This button works once.</p>`);
    }
    if (view.retryPortalHeldBack === "practice") {
      parts.push(`<p class="hint">Retry portal once becomes available when you turn practice mode off in <a href="/setup">Setup</a>. Practice runs never use it up.</p>`);
    }
    if (view.retryPortalHeldBack === "off") {
      parts.push(`<p class="hint">Retry portal once is unavailable while portal applications are switched off in Setup. Turn them on in <a href="/setup">Setup</a> first.</p>`);
    }
    action = parts.join("\n");
  }
  const portalNote = view.portalWait ? PORTAL_WAIT_NOTE[view.portalWait] : "";
  const unconfirmedNote =
    job.state === "failed"
      ? reasonHelp(job.reason, job.state)
      : job.state === "expired"
        ? `<div class="warn"><strong>This job expired.</strong>
<p>Nobody answered for 7 days, so the tool stopped waiting. Nothing more will happen on its own. If you still want to apply, paste the post again on the <a href="/jobs">Jobs page</a>.</p></div>`
        : "";

  const apps = view.applications.length
    ? view.applications.map(renderApplication).join("")
    : "<p>No applications recorded for this job.</p>";
  const error = view.error ? `<div class="errbox">${e(view.error)}</div>` : "";

  return layout(
    `Job ${id}`,
    `<h1>Job ${id}</h1>${error}
<p>State: <span class="state">${e(job.state)}</span>${job.reason ? ` - ${e(job.reason)}` : ""}<br>
Created: ${e(job.createdAt)}${job.sourceUrl ? `<br>Source: ${safeLink(job.sourceUrl)}` : ""}${view.foundVia ? `<br>${foundViaLine(view.foundVia)}` : ""}</p>
${portalNote}${unconfirmedNote}${action}${t}
<h2>Applications</h2>${apps}
<h2>Source text</h2><pre>${e(job.sourceText)}</pre>`,
  );
}
