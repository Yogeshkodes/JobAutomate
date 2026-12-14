import type { JSX } from "hono/jsx/jsx-runtime";
import {
  Banner,
  Button,
  CONTROL_CLASS,
  Card,
  EmptyState,
  PageHeader,
  Pill,
  Stat,
  Table,
  type Tone,
  cx,
} from "../ui/components.js";
import { renderDocument } from "../ui/document.js";
import { Shell } from "../ui/shell.js";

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

/** Which stats-row group each job state counts toward. */
export const STAT_GROUPS: Record<string, string> = {
  new: "New",
  ready: "In progress",
  needs_input: "Needs you",
  needs_user: "Needs you",
  sent: "Applied",
  // A practice run finished the job without sending; it is done as far as the tool is concerned.
  practiced: "Applied",
  dropped: "Skipped/failed",
  failed: "Skipped/failed",
  expired: "Skipped/failed",
};

/** The stats-row cards, in display order. */
const STAT_ORDER = ["New", "In progress", "Needs you", "Applied", "Skipped/failed"] as const;

/**
 * The status pill colour per job state, used by the Jobs list and the Job page header.
 * Set per state rather than per stats group: a dropped or expired job is a normal outcome,
 * so only `failed` is shown as an error.
 */
export const STATE_TONES: Record<string, Tone> = {
  new: "neutral",
  ready: "neutral",
  needs_input: "warn",
  needs_user: "warn",
  sent: "ok",
  practiced: "ok",
  dropped: "neutral",
  expired: "neutral",
  failed: "danger",
};

/** The pill colour for a job state; unknown states are neutral. */
export function stateTone(state: string): Tone {
  return STATE_TONES[state] ?? "neutral";
}

/** Unclassed links inside page text (job data, help lines) get the accent link look. */
export const PROSE_LINKS =
  "[&_a:not([class])]:text-accent [&_a:not([class])]:underline-offset-2 [&_a:not([class]):hover]:underline [&_a:not([class])]:break-all";

function isHttp(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/** "Found by search · via <board>", the board name linking to its listing page in a new tab. */
export function FoundViaText(props: { via: FoundVia }): JSX.Element {
  const { via } = props;
  return (
    <>
      Found by search · via{" "}
      {via.url !== null && isHttp(via.url) ? (
        <a href={via.url} rel="noopener noreferrer" target="_blank">
          {via.label}
        </a>
      ) : (
        via.label
      )}
    </>
  );
}

/** The attribution line as an HTML string (escaped), for callers outside JSX. */
export function foundViaLine(via: FoundVia): string {
  const html: unknown = (<FoundViaText via={via} />).toString();
  if (typeof html !== "string") throw new Error("foundViaLine rendered asynchronously");
  return html;
}

function FitScore(props: { fit: string }): JSX.Element {
  const score = Number(props.fit);
  const tone = props.fit === "" ? "text-muted" : score >= 70 ? "text-accent" : score >= 50 ? "text-text" : "text-muted";
  return (
    <span
      class={cx(
        "inline-grid h-7 min-w-9 place-items-center rounded-md bg-raised px-1.5 text-sm font-bold tabular-nums ring-1 ring-line",
        tone,
      )}
    >
      {props.fit}
    </span>
  );
}

const FILE_INPUT = cx(
  "block w-full text-sm text-muted",
  "file:mr-3 file:cursor-pointer file:rounded-lg file:border file:border-solid file:border-line file:bg-raised file:px-3 file:py-1.5 file:text-sm file:font-semibold file:text-text hover:file:border-muted/40",
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-bg rounded-lg",
);

const LABEL = "block text-sm font-medium text-text";

function JobRowView(props: { job: JobSummary }): JSX.Element {
  const j = props.job;
  return (
    <tr>
      <td>
        <FitScore fit={j.fit} />
      </td>
      <td class="min-w-48">
        <div class="font-medium text-white">{j.role}</div>
        {j.foundVia && (
          <div class="hint mt-0.5 text-xs text-muted">
            <FoundViaText via={j.foundVia} />
          </div>
        )}
      </td>
      <td class="text-muted">{j.company}</td>
      <td>
        <Pill tone={stateTone(j.state)} class="state">
          {j.state}
        </Pill>
      </td>
      <td class="max-w-64 break-words text-xs text-muted">{j.reason}</td>
      <td class="whitespace-nowrap text-xs tabular-nums text-muted">{j.createdAt}</td>
      <td class="text-right">
        <a
          href={`/jobs/${j.id}`}
          class="inline-flex items-center rounded-md px-2.5 py-1 text-sm font-semibold text-accent ring-1 ring-line transition hover:bg-raised hover:ring-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          Open
        </a>
      </td>
    </tr>
  );
}

export function renderJobs(view: {
  jobs: JobSummary[];
  practiceMode: boolean;
  error?: string;
  text?: string;
}): string {
  const counts = new Map<string, number>();
  for (const j of view.jobs) {
    const group = STAT_GROUPS[j.state];
    if (group !== undefined) counts.set(group, (counts.get(group) ?? 0) + 1);
  }
  return renderDocument(
    <Shell title="Jobs" active="jobs">
      <div class={cx("space-y-6", PROSE_LINKS)}>
        <PageHeader title="Jobs" />
        {view.practiceMode && (
          <Banner tone="warn">
            Practice mode is on. Emails are written and recorded, but not sent. Turn it off in <a href="/setup">Setup</a>.
          </Banner>
        )}
        <Card title="Add a job post">
          <div class="space-y-4">
            {view.error !== undefined && view.error !== "" && <Banner tone="error">{view.error}</Banner>}
            <form method="post" action="/jobs" enctype="multipart/form-data" class="space-y-4">
              <div class="space-y-1.5">
                <label for="text" class={LABEL}>
                  Paste the post text, or a link to a public job page
                </label>
                <textarea name="text" id="text" rows={5} class={cx(CONTROL_CLASS, "min-h-28 leading-relaxed")}>
                  {view.text ?? ""}
                </textarea>
              </div>
              <div class="space-y-1.5">
                <label for="screenshot" class={LABEL}>
                  Or upload a screenshot (PNG, JPEG or WebP, up to 5 MB)
                </label>
                <input
                  type="file"
                  id="screenshot"
                  name="screenshot"
                  accept="image/png,image/jpeg,image/webp"
                  class={FILE_INPUT}
                />
              </div>
              <div>
                <Button>Process</Button>
              </div>
            </form>
          </div>
        </Card>
        <div class="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
          {STAT_ORDER.map((label) => (
            <Stat label={label} value={counts.get(label) ?? 0} />
          ))}
        </div>
        <section class="space-y-3">
          <h2 class="text-lg font-semibold text-white">All jobs</h2>
          {view.jobs.length ? (
            <Table head={["Fit", "Role", "Company", "State", "Reason", "Created", <span class="sr-only">Open</span>]}>
              {view.jobs.map((j) => (
                <JobRowView job={j} />
              ))}
            </Table>
          ) : (
            <EmptyState title="No jobs yet." />
          )}
        </section>
      </div>
    </Shell>,
  );
}
