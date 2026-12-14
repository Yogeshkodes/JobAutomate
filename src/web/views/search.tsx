import type { Child } from "hono/jsx";
import type { JSX } from "hono/jsx/jsx-runtime";
import type { Board, HitRow, RemoteSourceId, SourceId, SourceState, SourceStatus } from "../../search/types.js";
import { REMOTE_SOURCE_IDS } from "../../search/types.js";
import { TERM_LABELS, type SearchFormValues, type TermField } from "../searchForm.js";
import type { FieldErrors } from "../setupForm.js";
import { Banner, Button, Checkbox, EmptyState, Field, PageHeader, Pill, Table, TextArea, TextInput, type Tone } from "../ui/components.js";
import { renderDocument } from "../ui/document.js";
import { Shell } from "../ui/shell.js";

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

const STATUS_TONE: Record<SourceStatus, Tone> = {
  ok: "ok",
  not_modified: "neutral",
  blocked: "danger",
  blocked_robots: "danger",
  rate_limited: "warn",
  error: "danger",
  unexpected_shape: "danger",
  no_search_terms: "warn",
  needs_web_search: "warn",
};

const HIT_TONE: Record<string, Tone> = {
  admitted: "ok",
  filtered: "neutral",
  duplicate: "neutral",
  deferred: "warn",
  failed: "danger",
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

const LINK_CLASS = "text-accent underline-offset-2 hover:underline";
const CODE_CLASS = "rounded bg-raised px-1.5 py-0.5 text-text";

/** Every error whose key is `key` or starts with `key.` (board and company lines). */
function groupErrors(errors: FieldErrors, key: string): JSX.Element[] {
  return Object.entries(errors)
    .filter(([k]) => k === key || k.startsWith(`${key}.`))
    .map(([, msg]) => <div class="error text-xs font-medium text-danger-text">{msg}</div>);
}

function Section(props: { legend: string; children?: Child }): JSX.Element {
  return (
    <fieldset class="space-y-4 rounded-xl border border-line bg-panel p-5">
      <legend class="px-2 text-sm font-semibold text-white">{props.legend}</legend>
      {props.children}
    </fieldset>
  );
}

function Hint(props: { children?: Child }): JSX.Element {
  return <div class="hint text-xs leading-relaxed text-muted">{props.children}</div>;
}

function NumberField(props: { name: string; label: string; value: string; errors: FieldErrors }): JSX.Element {
  return (
    <Field id={props.name} label={props.label} error={props.errors[props.name]}>
      <TextInput type="number" id={props.name} name={props.name} value={props.value} class="max-w-48" />
    </Field>
  );
}

function TermsField(props: { field: TermField; view: SearchPageView }): JSX.Element {
  const { field, view } = props;
  const errs = groupErrors(view.errors, field);
  return (
    <div class="space-y-1.5">
      <label for={field} class="block text-sm font-medium text-text">
        {TERM_LABELS[field]}
      </label>
      <TextArea id={field} name={field} placeholder={view.placeholders[field].join("\n")} value={view.form[field]} />
      {errs}
    </div>
  );
}

/** An outside link that opens in a new tab; anything that is not http(s) is shown as plain text. */
function OutsideLink(props: { url: string; text: string }): JSX.Element {
  return /^https?:\/\//i.test(props.url) ? (
    <a href={props.url} rel="noopener noreferrer" target="_blank" class={LINK_CLASS}>
      {props.text}
    </a>
  ) : (
    <>{props.text}</>
  );
}

function StatusTable(props: { view: SearchPageView }): JSX.Element {
  const { view } = props;
  if (view.sources.length === 0) return <EmptyState icon="search" title="No source has run yet." />;
  return (
    <Table head={["Source", "Status", "Last run", "Next run", "Found last run", "Last detail"]}>
      {view.sources.map((s) => (
        <tr>
          <td class="font-medium text-white">{s.label}</td>
          <td>
            <Pill tone={s.lastStatus ? (STATUS_TONE[s.lastStatus] ?? "neutral") : "neutral"}>
              {s.lastStatus ? (STATUS_TEXT[s.lastStatus] ?? s.lastStatus) : "not run yet"}
            </Pill>
          </td>
          <td class="whitespace-nowrap text-muted">{s.lastRunAt ?? ""}</td>
          <td class="whitespace-nowrap text-muted">{s.nextRunAt ?? "as soon as it is due"}</td>
          <td class="tabular-nums">{s.foundLastRun}</td>
          <td class="text-muted">{s.lastDetail ?? ""}</td>
        </tr>
      ))}
    </Table>
  );
}

function FindsTable(props: { view: SearchPageView }): JSX.Element {
  const { view } = props;
  if (view.finds.length === 0) return <EmptyState icon="search" title="Nothing found yet." />;
  return (
    <Table head={["Found", "Source", "Company", "Title", "Status", "Reason", <span class="sr-only">Job</span>]}>
      {view.finds.map((h) => (
        <tr>
          <td class="whitespace-nowrap text-muted">{h.foundAt}</td>
          <td>{h.listing.sourceLabel}</td>
          <td class="font-medium text-white">{h.listing.company}</td>
          <td>
            <OutsideLink url={h.listing.url} text={h.listing.title} />
          </td>
          <td>
            <Pill tone={HIT_TONE[h.status] ?? "neutral"}>{h.status}</Pill>
          </td>
          <td class="text-muted">{h.reason ?? ""}</td>
          <td class="whitespace-nowrap">
            {h.status === "admitted" && h.jobId !== null ? (
              <a href={`/jobs/${h.jobId}`} class={LINK_CLASS}>
                Open job
              </a>
            ) : null}
          </td>
        </tr>
      ))}
    </Table>
  );
}

function SearchPage(props: { view: SearchPageView }): JSX.Element {
  const { view } = props;
  const { form, errors } = view;
  const messages = Object.values(errors);

  const runNote = !view.available
    ? ""
    : view.running
      ? "A search is running now. Refresh this page to see when it ends."
      : !form.enabled
        ? "Auto search is off. Turn it on above and save before you search."
        : "Reads every source that is due now. Sources still wait for their minimum gap and any backoff.";

  return (
    <Shell title="Search" active="search">
      <PageHeader title="Search" />
      <div class="space-y-6">
        {view.notice ? <Banner tone="notice">{view.notice}</Banner> : null}
        {view.error ? <Banner tone="error">{view.error}</Banner> : null}
        {messages.length ? (
          <Banner tone="error">
            <strong>Some fields need fixing.</strong> Nothing was saved.
            <ul class="mt-1 list-disc space-y-0.5 pl-5">
              {messages.map((m) => (
                <li>{m}</li>
              ))}
            </ul>
          </Banner>
        ) : null}
        {view.available ? null : (
          <Banner tone="warn">
            Auto search is not running in this app, so nothing is searched. Settings saved here are used after a restart.
          </Banner>
        )}

        <form method="post" action="/search" class="space-y-5">
          <Section legend="On/off and schedule">
            <Checkbox name="enabled" value="on" checked={form.enabled}>
              Search for jobs automatically
            </Checkbox>
            <NumberField name="everyHours" label="Search every (hours, 3 to 24)" value={form.everyHours} errors={errors} />
            <NumberField name="maxAgeDays" label="Skip jobs older than (days, 1 to 60)" value={form.maxAgeDays} errors={errors} />
            <NumberField name="maxNewJobsPerRun" label="New jobs per run (1 to 100)" value={form.maxNewJobsPerRun} errors={errors} />
            <NumberField name="maxNewJobsPerDay" label="New jobs per day (1 to 300)" value={form.maxNewJobsPerDay} errors={errors} />
            <Hint>
              Found jobs go through the same steps as jobs you paste: practice mode, caps and the fit threshold from Setup still apply.
            </Hint>
          </Section>

          <Section legend="What to look for">
            <Hint>One per line. A list left empty uses what is shown in grey, taken from your profile.</Hint>
            <TermsField field="roles" view={view} />
            <TermsField field="locations" view={view} />
            <TermsField field="regions" view={view} />
            <TermsField field="excludeKeywords" view={view} />
            <Checkbox name="remoteOnly" value="on" checked={form.remoteOnly}>
              Remote jobs only
            </Checkbox>
            <Field id="country" label="Country (two letters, such as IN; blank for any)" error={errors["country"]}>
              <TextInput id="country" name="country" value={form.country} class="max-w-48" />
            </Field>
          </Section>

          <Section legend="Free job boards">
            {REMOTE_SOURCE_IDS.map((id) => (
              <div class="space-y-1">
                <Checkbox name={`source_${id}`} value="on" checked={form.sources[id]}>
                  {FREE_BOARDS[id].name}
                </Checkbox>
                <Hint>{FREE_BOARDS[id].note}</Hint>
              </div>
            ))}
          </Section>

          <Section legend="Company job boards">
            <div class="space-y-1.5">
              <label for="boards" class="block text-sm font-medium text-text">
                One per line: kind id label. Kinds: greenhouse, lever, ashby, workday.
              </label>
              <TextArea id="boards" name="boards" placeholder="greenhouse acme Acme Corp" value={form.boards} />
              {groupErrors(errors, "boards")}
            </div>
            <Hint>
              Examples: <code class={CODE_CLASS}>greenhouse acme Acme Corp</code>, <code class={CODE_CLASS}>lever eu:acme Acme</code>,{" "}
              <code class={CODE_CLASS}>workday acme.wd5.myworkdayjobs.com/acme/External Acme</code>. Remove a line to stop reading
              that board.
            </Hint>
          </Section>

          <Section legend="Companies">
            <div class="space-y-1.5">
              <label for="companies" class="block text-sm font-medium text-text">
                One per line: a name, or a name and its careers site, such as <code class={CODE_CLASS}>Acme | careers.acme.com</code>
              </label>
              <TextArea id="companies" name="companies" placeholder="Infosys" value={form.companies} />
              {groupErrors(errors, "companies")}
            </div>
            <Hint>
              Known names (such as TCS, Infosys, Deloitte) use their careers sites. Any other company is looked up by name with web
              search.
            </Hint>
            {view.needsWebSearch.length ? (
              <Banner tone="warn">
                <p>These companies need web search, which is off, so they are not searched:</p>
                <ul class="mt-1 list-disc space-y-0.5 pl-5">
                  {view.needsWebSearch.map((n) => (
                    <li>{n}</li>
                  ))}
                </ul>
              </Banner>
            ) : null}
          </Section>

          <Section legend="Web search">
            <Checkbox name="webEnabled" value="on" checked={form.webEnabled}>
              Use Claude web search (paid)
            </Checkbox>
            <Hint>Costs about USD 0.01 per search plus tokens, billed to your Anthropic key. Runs at most once a day.</Hint>
            <NumberField name="webMaxSearchesPerDay" label="Web searches per day (1 to 50)" value={form.webMaxSearchesPerDay} errors={errors} />
            <NumberField
              name="webGeneralSearchesPerRun"
              label="Searches per run for your roles (0 to 10)"
              value={form.webGeneralSearchesPerRun}
              errors={errors}
            />
          </Section>

          <Section legend="Digest">
            <Checkbox name="digestEnabled" value="on" checked={form.digestEnabled}>
              Send a daily Telegram summary of found jobs
            </Checkbox>
            <NumberField name="digestHour" label="Send it after (hour of the day, 0 to 23)" value={form.digestHour} errors={errors} />
          </Section>

          <Button type="submit" icon="check">
            Save
          </Button>
        </form>

        <section class="space-y-3">
          <h2 class="text-lg font-semibold text-white">Sources</h2>
          <StatusTable view={view} />
          {view.available ? (
            <>
              <form method="post" action="/search/run">
                <Button type="submit" icon="refresh">
                  Search now
                </Button>
              </form>
              <p class="hint text-xs leading-relaxed text-muted">{runNote}</p>
            </>
          ) : null}
        </section>

        <section class="space-y-3">
          <h2 class="text-lg font-semibold text-white">Last 50 finds</h2>
          <FindsTable view={view} />
        </section>
      </div>
    </Shell>
  );
}

export function renderSearch(view: SearchPageView): string {
  return renderDocument(<SearchPage view={view} />);
}
