import type { Child } from "hono/jsx";
import type { JSX } from "hono/jsx/jsx-runtime";
import type { Triage } from "../../ai/types.js";
import type { ApplicationRow, JobRow } from "../../db/jobs.js";
import { isSecretLabel } from "../../pipeline/secretLabel.js";
import { Banner, Button, Card, OutsideLink, PageHeader, Pill, Table, TextInput, cx } from "../ui/components.js";
import { renderDocument } from "../ui/document.js";
import { Shell } from "../ui/shell.js";
import { PORTAL_FALLBACK_HELP, PORTAL_WAIT_NOTE, type PortalWait, answerLabel, portalHelp, reasonHelp } from "./jobHelp.js";
import { type FoundVia, FoundViaText, PROSE_LINKS, stateTone } from "./jobs.js";

export { PORTAL_FALLBACK_HELP, type PortalWait, portalHelp } from "./jobHelp.js";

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
            <OutsideLink url={a.target} />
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
          <OutsideLink url={textField(p, "url") || a.target} />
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

/** The portal handed the job over: its reason code and the portal page. */
export type PortalHandoff = { reason: string | null; url: string | null };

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
            Naukri page: <OutsideLink url={portal.url} />
          </p>
        )}
        {companyLink && (
          <p>
            Company apply link: <OutsideLink url={companyLink} />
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
          Application page: <OutsideLink url={props.applyLink} />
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
  const note = PORTAL_WAIT_NOTE[props.wait];
  return (
    <Banner tone={props.wait === "waiting_for_user" ? "warn" : "notice"} class={BOX_FLOW}>
      <strong>{note.title}</strong>
      <p>{note.text}</p>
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
            <OutsideLink url={a.target} />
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
          <OutsideLink url={textField(p, "url") || a.target} />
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
              <OutsideLink url={url} />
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
                  <OutsideLink url={job.sourceUrl} />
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
