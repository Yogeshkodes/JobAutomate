import type { Child } from "hono/jsx";
import type { JSX } from "hono/jsx/jsx-runtime";
import type { Triage } from "../../ai/types.js";
import type { ApplicationRow, JobRow } from "../../db/jobs.js";
import { isSecretLabel } from "../../pipeline/secretLabel.js";
import { Banner, Button, Card, PageHeader, Pill, Table, TextInput, cx } from "../ui/components.js";
import { renderDocument } from "../ui/document.js";
import { Shell } from "../ui/shell.js";
import { type FoundVia, FoundViaText, PROSE_LINKS, stateTone } from "./jobs.js";

function isHttp(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

function SafeLink(props: { url: string }): JSX.Element {
  return <>{isHttp(props.url) ? <a href={props.url} rel="noreferrer noopener">{props.url}</a> : props.url}</>;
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
function BlankLink(props: { url: string }): JSX.Element {
  return (
    <>
      {isHttp(props.url) ? (
        <a href={props.url} rel="noopener noreferrer" target="_blank">
          {props.url}
        </a>
      ) : (
        props.url
      )}
    </>
  );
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

/*
 * Help boxes keep plain <p>, <pre class="answers"> and <form> children (tests and the extension
 * read that markup), so their spacing and look come from descendant variants on the box.
 */
const BOX_FLOW = cx(
  "[&_strong]:text-white [&_p]:mt-2 [&_form]:mt-3",
  "[&_pre]:mt-2 [&_pre]:max-h-72 [&_pre]:overflow-auto [&_pre]:rounded-lg [&_pre]:border [&_pre]:border-line [&_pre]:bg-bg/70 [&_pre]:p-3 [&_pre]:font-mono [&_pre]:text-xs [&_pre]:whitespace-pre-wrap [&_pre]:text-text",
);

// Tests pin the question as exactly `<p class="question">`, so its look comes from the box.
const QUESTION_BOX =
  "[&_.question]:whitespace-pre-wrap [&_.question]:rounded-lg [&_.question]:border [&_.question]:border-line [&_.question]:bg-bg/70 [&_.question]:px-3 [&_.question]:py-2.5 [&_.question]:text-text";

const HINT = "hint mt-2 text-xs leading-relaxed text-muted";
const PRE = "max-h-96 overflow-auto rounded-lg border border-line bg-bg/70 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-text";

/** One "Label: value" line of an application record. */
function Line(props: { label: string; children?: Child }): JSX.Element {
  return (
    <div class="break-words">
      <strong class="font-medium text-muted">{props.label}</strong> {props.children}
    </div>
  );
}

function ErrorLine(props: { error: string | null }): JSX.Element | null {
  if (!props.error) return null;
  return (
    <p class="error mt-3 text-sm text-danger-text">
      <strong>Error:</strong> {props.error}
    </p>
  );
}

function ApplicationBox(props: { a: ApplicationRow; children?: Child }): JSX.Element {
  const { a } = props;
  return (
    <article class="rounded-lg border border-line-soft bg-bg/40">
      <h3 class="flex flex-wrap items-center gap-2 border-b border-line-soft px-4 py-2.5 text-sm font-semibold text-white">
        {a.channel} - {a.status} - {a.createdAt}
      </h3>
      <div class="space-y-3 px-4 py-3 text-sm">{props.children}</div>
    </article>
  );
}

function FillsTable(props: { fills: Fill[] }): JSX.Element {
  return (
    <Table head={["Question", "Answer"]}>
      {props.fills.map((f) => (
        <tr>
          <td>{f.label}</td>
          <td>{isSecretLabel(f.label) ? "(hidden)" : f.value}</td>
        </tr>
      ))}
    </Table>
  );
}

function FormApplication(props: { a: ApplicationRow; p: Record<string, unknown> }): JSX.Element {
  const { a, p } = props;
  if (p["markedByUser"] === true) {
    return (
      <ApplicationBox a={a}>
        <div>
          <p>You marked this application as done yourself.</p>
          <Line label="Form:">
            <BlankLink url={a.target} />
          </Line>
        </div>
        <ErrorLine error={a.error} />
      </ApplicationBox>
    );
  }
  const fills = readFills(p);
  const shot = screenshotName(p);
  const outcome = textField(p, "outcome");
  const detail = textField(p, "detail");
  return (
    <ApplicationBox a={a}>
      <div class="space-y-1">
        <Line label="Form:">
          <BlankLink url={textField(p, "url") || a.target} />
        </Line>
        <Line label="Resume:">{textField(p, "resumeLabel")}</Line>
        <Line label="Outcome:">
          {outcome}
          {detail ? ` - ${detail}` : ""}
        </Line>
      </div>
      {fills.length ? <FillsTable fills={fills} /> : <p class="text-muted">No answers were filled in.</p>}
      {shot && (
        <p>
          <a href={`/screenshots/${shot}`} target="_blank" rel="noopener noreferrer" class="inline-block rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
            <img src={`/screenshots/${shot}`} class="shot max-h-[32rem] max-w-full rounded-lg border border-line" alt="Screenshot of the application form" />
          </a>
        </p>
      )}
      <ErrorLine error={a.error} />
    </ApplicationBox>
  );
}

function Application(props: { a: ApplicationRow }): JSX.Element {
  const { a } = props;
  const p = parsePayload(a.payloadJson);
  if (a.channel === "form") return <FormApplication a={a} p={p} />;
  if (a.channel === "portal") return <PortalApplication a={a} p={p} />;
  const resume = [textField(p, "resumeLabel"), textField(p, "resumeFileName")].filter((s) => s !== "").join(" / ");
  return (
    <ApplicationBox a={a}>
      <div class="space-y-1">
        <Line label="To:">{a.target}</Line>
        <Line label="Subject:">{textField(p, "subject")}</Line>
        <Line label="Resume:">{resume}</Line>
      </div>
      <pre class={PRE}>{textField(p, "body")}</pre>
      <ErrorLine error={a.error} />
    </ApplicationBox>
  );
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

/** The plain-language help lines for a job's reason codes, in order (unknown codes have none). */
function reasonHelp(reason: string | null, state = ""): string[] {
  if (!reason) return [];
  return reason
    .split(";")
    .map((part) => {
      const match = /^(?:(email|form|portal):\s*)?(.*)$/.exec(part.trim());
      const code = match?.[2] ?? "";
      return match?.[1] === "portal" ? portalHelp(code, state) : FORM_REASON_HELP[code];
    })
    .filter((text): text is string => text !== undefined);
}

function Paragraphs(props: { texts: string[] }): JSX.Element {
  return (
    <>
      {props.texts.map((text) => (
        <p>{text}</p>
      ))}
    </>
  );
}

function DoneForm(props: { id: number }): JSX.Element {
  return (
    <form method="post" action={`/jobs/${props.id}/done`}>
      <Button icon="check">Mark as done</Button>
    </form>
  );
}

function Handoff(props: {
  id: number;
  job: JobRow;
  applications: ApplicationRow[];
  applyLink: string | null;
  portalHandoff: PortalHandoff | null;
}): JSX.Element {
  const { id } = props;
  const portal = props.portalHandoff;
  if (portal !== null) {
    const code = (portal.reason ?? "").replace(/^portal:\s*/, "");
    const help = (code !== "" ? portalHelp(code, "needs_user") : undefined) ?? PORTAL_FALLBACK_HELP;
    const answers = preparedAnswers(props.applications, "portal");
    // After a company-site hand-off the job's own apply links are where to go.
    const companyLink = code === "portal_company_site" ? props.applyLink : null;
    return (
      <Banner tone="warn" class={BOX_FLOW}>
        <strong>This application needs you.</strong>
        <p>{help}</p>
        {portal.url && (
          <p>
            Naukri page: <BlankLink url={portal.url} />
          </p>
        )}
        {companyLink && (
          <p>
            Company apply link: <BlankLink url={companyLink} />
          </p>
        )}
        {answers && (
          <>
            <p>Answers the tool prepared (select and copy them if you need them):</p>
            <pre class="answers">{answers}</pre>
          </>
        )}
        <DoneForm id={id} />
        <p class={HINT}>
          Press this after you finished the application yourself on Naukri. It is saved as sent and the job will not be
          tried again.
        </p>
      </Banner>
    );
  }
  const answers = preparedAnswers(props.applications);
  return (
    <Banner tone="warn" class={BOX_FLOW}>
      <strong>This application needs you.</strong>
      <Paragraphs texts={reasonHelp(props.job.reason, props.job.state)} />
      {props.applyLink && (
        <p>
          Application page: <BlankLink url={props.applyLink} />
        </p>
      )}
      {answers && (
        <>
          <p>Prepared answers (select and copy them into the form):</p>
          <pre class="answers">{answers}</pre>
        </>
      )}
      <DoneForm id={id} />
      <p class={HINT}>
        Press this after you sent the application yourself. It is saved as sent and the job will not be tried again.
      </p>
    </Banner>
  );
}

function PortalWaitNote(props: { wait: PortalWait }): JSX.Element {
  if (props.wait === "queued") {
    return (
      <Banner tone="notice" class={BOX_FLOW}>
        <strong>Waiting for the browser extension.</strong>
        <p>
          This application is queued for Naukri. The browser with the JobAutomate extension must be open to pick it up.
          Nothing happens until then.
        </p>
      </Banner>
    );
  }
  if (props.wait === "working") {
    return (
      <Banner tone="notice" class={BOX_FLOW}>
        <strong>Working on Naukri.</strong>
        <p>The extension is working on this application in a Naukri tab. Leave that tab alone until it finishes.</p>
      </Banner>
    );
  }
  return (
    <Banner tone="warn" class={BOX_FLOW}>
      <strong>Your turn on Naukri.</strong>
      <p>
        Finish the application in the Naukri tab JobAutomate opened. The tool filled in what it could and stopped before
        the final click. It notices when Naukri confirms the application, and waits up to 30 minutes.
      </p>
    </Banner>
  );
}

function PortalApplication(props: { a: ApplicationRow; p: Record<string, unknown> }): JSX.Element {
  const { a, p } = props;
  if (p["markedByUser"] === true) {
    return (
      <ApplicationBox a={a}>
        <div>
          <p>You marked this application as done yourself.</p>
          <Line label="Page:">
            <BlankLink url={a.target} />
          </Line>
        </div>
        <ErrorLine error={a.error} />
      </ApplicationBox>
    );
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
  return (
    <ApplicationBox a={a}>
      <div class="space-y-1">
        <Line label="Page:">
          <BlankLink url={textField(p, "url") || a.target} />
        </Line>
        <Line label="Mode:">{mode}</Line>
        <Line label="Outcome:">
          {outcome}
          {detail ? ` - ${detail}` : ""}
        </Line>
      </div>
      <Paragraphs texts={notes} />
      {questions.length > 0 ? (
        <div class="space-y-2">
          <p class="text-muted">Questions the page asked:</p>
          <Table head={["Question", "Type", "Required", "Options"]}>
            {questions.map((q) => (
              <tr>
                <td>{q.label}</td>
                <td>{q.kind}</td>
                <td>{q.required ? "yes" : "no"}</td>
                <td>{q.options.join(", ")}</td>
              </tr>
            ))}
          </Table>
        </div>
      ) : (
        mode === "practice" && <p class="text-muted">No questions were read from the page.</p>
      )}
      {fills.length > 0 && (
        <div class="space-y-2">
          <p class="text-muted">Answers given:</p>
          <FillsTable fills={fills} />
        </div>
      )}
      <ErrorLine error={a.error} />
    </ApplicationBox>
  );
}

/** One triage row: a muted label beside its value, stacked on a phone. */
function TriageRow(props: { label: string; children?: Child }): JSX.Element {
  return (
    <div class="grid gap-1 py-2.5 sm:grid-cols-[10rem_1fr] sm:gap-4">
      <dt class="text-xs font-medium text-muted sm:pt-0.5">{props.label}</dt>
      <dd class="min-w-0 break-words text-text">{props.children}</dd>
    </div>
  );
}

function TriageCard(props: { triage: Triage }): JSX.Element {
  const t = props.triage;
  return (
    <Card title="Triage">
      <dl class="divide-y divide-line-soft text-sm">
        <TriageRow label="Company">{t.company}</TriageRow>
        <TriageRow label="Role">{t.role}</TriageRow>
        <TriageRow label="Location">
          {t.location ?? ""}
          {t.isRemote ? " (remote)" : ""}
        </TriageRow>
        <TriageRow label="Fit">
          {String(t.fitScore)} - {t.fitReason}
        </TriageRow>
        <TriageRow label="Contact emails">{t.contactEmails.join(", ")}</TriageRow>
        <TriageRow label="Apply links">
          {t.applyUrls.map((url) => (
            <div>
              <SafeLink url={url} />
            </div>
          ))}
        </TriageRow>
        <TriageRow label="Requirements">
          {t.requirements.length > 0 && (
            <ul class="list-disc space-y-0.5 pl-4 marker:text-muted">
              {t.requirements.map((r) => (
                <li>{r}</li>
              ))}
            </ul>
          )}
        </TriageRow>
      </dl>
    </Card>
  );
}

/** A form with one button that posts to a job action route, plus its optional hint. */
function ActionForm(props: { action: string; label: string; icon?: "refresh" | "check"; hint?: Child }): JSX.Element {
  return (
    <div class="space-y-2">
      <form method="post" action={props.action}>
        <Button icon={props.icon} variant={props.icon === "check" ? "secondary" : "primary"}>
          {props.label}
        </Button>
      </form>
      {props.hint !== undefined && <p class={HINT}>{props.hint}</p>}
    </div>
  );
}

function NeedsInput(props: {
  id: number;
  question: string;
  noResumeQuestion: string;
  pendingKind: "fact_check" | "recipient_confirm" | null;
}): JSX.Element {
  const { id, question } = props;
  if (question === props.noResumeQuestion) {
    return (
      <Banner tone="warn" class={BOX_FLOW}>
        <strong>A resume is needed.</strong>
        <p>
          <a href="/setup">Upload a resume on the Setup page</a>, then retry.
        </p>
        <form method="post" action={`/jobs/${id}/answer`}>
          <input type="hidden" name="expectedQuestion" value={question} />
          <Button icon="refresh">Retry</Button>
        </form>
      </Banner>
    );
  }
  return (
    <Banner tone="warn" class={cx(BOX_FLOW, QUESTION_BOX)}>
      <strong>The tool needs an answer:</strong>
      <p class="question">{question}</p>
      <form method="post" action={`/jobs/${id}/answer`} class="space-y-2">
        <input type="hidden" name="expectedQuestion" value={question} />
        <label for="answer" class="block text-sm font-medium text-text">
          {answerLabel(props.pendingKind)}
        </label>
        <TextInput id="answer" name="answer" required />
        <p>
          <Button>Save answer and continue</Button>
        </p>
      </form>
    </Banner>
  );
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
  const needsInput = job.state === "needs_input" && job.pendingQuestion !== null;

  const actions: JSX.Element[] = [];
  if (!needsInput) {
    if (view.retryAction !== null) {
      const label = view.retryAction === "send_for_real" ? "Send for real" : "Retry";
      actions.push(<ActionForm action={`/jobs/${id}/retry`} label={label} icon="refresh" />);
    }
    if (job.state !== "needs_user" && view.canMarkDone) {
      actions.push(<ActionForm action={`/jobs/${id}/done`} label="Mark as done" icon="check" />);
    }
    if (view.canRetryForm) {
      actions.push(
        <ActionForm
          action={`/jobs/${id}/retry-form`}
          label="Retry form once"
          icon="refresh"
          hint="The first try may have gone through. Check the screenshot and the site before you retry. This button works once."
        />,
      );
    }
    if (view.retryFormAfterPractice) {
      actions.push(
        <p class={HINT}>
          Retry form once becomes available when you turn practice mode off in <a href="/setup">Setup</a>. Practice runs
          never use it up.
        </p>,
      );
    }
    if (view.canRetryPortal) {
      actions.push(
        <ActionForm
          action={`/jobs/${id}/retry-portal`}
          label="Retry portal once"
          icon="refresh"
          hint="The first try may have gone through. Open Naukri and check Applied jobs before you retry. This button works once."
        />,
      );
    }
    if (view.retryPortalHeldBack === "practice") {
      actions.push(
        <p class={HINT}>
          Retry portal once becomes available when you turn practice mode off in <a href="/setup">Setup</a>. Practice
          runs never use it up.
        </p>,
      );
    }
    if (view.retryPortalHeldBack === "off") {
      actions.push(
        <p class={HINT}>
          Retry portal once is unavailable while portal applications are switched off in Setup. Turn them on in{" "}
          <a href="/setup">Setup</a> first.
        </p>,
      );
    }
  }
  const failedHelp = job.state === "failed" ? reasonHelp(job.reason, job.state) : [];

  return renderDocument(
    <Shell title={`Job ${id}`} active="jobs">
      <div class={cx("space-y-6", PROSE_LINKS)}>
        <PageHeader title={`Job ${id}`} />
        {view.error !== undefined && view.error !== "" && <Banner tone="error">{view.error}</Banner>}
        <Card>
          <dl class="grid gap-x-8 gap-y-3 text-sm sm:grid-cols-2">
            <div class="min-w-0">
              <dt class="text-xs font-medium text-muted">State:</dt>
              <dd class="mt-1 break-words">
                <Pill tone={stateTone(job.state)} class="state">
                  {job.state}
                </Pill>
                {job.reason ? <span class="ml-2 text-muted"> - {job.reason}</span> : ""}
              </dd>
            </div>
            <div class="min-w-0">
              <dt class="text-xs font-medium text-muted">Created:</dt>
              <dd class="mt-1 tabular-nums">{job.createdAt}</dd>
            </div>
            {job.sourceUrl && (
              <div class="min-w-0 sm:col-span-2">
                <dt class="text-xs font-medium text-muted">Source:</dt>
                <dd class="mt-1 break-all">
                  <SafeLink url={job.sourceUrl} />
                </dd>
              </div>
            )}
            {view.foundVia && (
              <div class="hint min-w-0 text-muted sm:col-span-2">
                <FoundViaText via={view.foundVia} />
              </div>
            )}
          </dl>
        </Card>
        {view.portalWait && <PortalWaitNote wait={view.portalWait} />}
        {failedHelp.length > 0 && (
          <div class="space-y-2 rounded-xl border border-danger-text/30 bg-danger/60 px-4 py-3 text-sm leading-relaxed text-text">
            <Paragraphs texts={failedHelp} />
          </div>
        )}
        {job.state === "expired" && (
          <Banner tone="warn" class={BOX_FLOW}>
            <strong>This job expired.</strong>
            <p>
              Nobody answered for 7 days, so the tool stopped waiting. Nothing more will happen on its own. If you still
              want to apply, paste the post again on the <a href="/jobs">Jobs page</a>.
            </p>
          </Banner>
        )}
        {needsInput && job.pendingQuestion !== null && (
          <NeedsInput
            id={id}
            question={job.pendingQuestion}
            noResumeQuestion={view.noResumeQuestion}
            pendingKind={view.pendingKind}
          />
        )}
        {!needsInput && job.state === "needs_user" && (
          <Handoff
            id={id}
            job={job}
            applications={view.applications}
            applyLink={view.applyLink}
            portalHandoff={view.portalHandoff ?? null}
          />
        )}
        {actions.length > 0 && (
          <Card>
            <div class="flex flex-wrap items-start gap-x-6 gap-y-4 [&>*]:max-w-md">{actions}</div>
          </Card>
        )}
        {triage && <TriageCard triage={triage} />}
        <Card title="Applications">
          {view.applications.length ? (
            <div class="space-y-4">
              {view.applications.map((a) => (
                <Application a={a} />
              ))}
            </div>
          ) : (
            <p class="text-sm text-muted">No applications recorded for this job.</p>
          )}
        </Card>
        <Card title="Source text">
          <pre class={PRE}>{job.sourceText}</pre>
        </Card>
      </div>
    </Shell>,
  );
}
