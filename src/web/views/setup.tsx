import type { Child } from "hono/jsx";
import type { JSX } from "hono/jsx/jsx-runtime";
import type { Profile } from "../../profile/schema.js";
import type { FieldErrors, SetupForm } from "../setupForm.js";
import {
  Banner,
  Button,
  Card,
  CONTROL_CLASS,
  cx,
  Field,
  PageHeader,
  Table,
  TextArea,
  TextInput,
} from "../ui/components.js";
import { renderDocument } from "../ui/document.js";
import { Icon } from "../ui/icons.js";
import { Shell } from "../ui/shell.js";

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

/** Plain text; escaped when rendered. */
export const AI_CHOICE_TEXT = {
  legend: "How should the app reach Claude?",
  subscription: "My Claude subscription (uses the Claude Code installed on this computer)",
  api: "Anthropic API keys (pay as you go)",
  note: "Uses the same limits as your own Claude use. When the limit is reached, jobs fail until it resets and you press Retry.",
  backup: "When the subscription limit is reached, use the API keys",
};

/** Shown on the setup page above the portal settings. Plain text; escaped when rendered. */
export const PORTAL_RISK_TEXT = [
  "Applying through a job portal such as Naukri with automation may break the terms of use of the portal and can get your account restricted.",
  "Assisted (the default) fills in what it can and stops before the final click, so you finish each application yourself.",
  "Auto submits applications by itself, so it uses a low daily cap and slow pacing. Keep both low.",
  "The browser with the JobAutomate extension must stay open while this runs.",
];

// The server puts this sentence in the page notice when it stops waiting for a check (app.ts).
// The status panel repeats it, because an htmx check swaps only the panel.
export const CHECK_RUNNING_TEXT = "The Claude Code check is still running. Reload this page in a minute to see its result.";

const HINT = "hint text-xs leading-relaxed text-muted";
const ERROR = "error text-xs font-medium text-danger-text";
const CODE = "rounded bg-raised px-1.5 py-0.5 font-mono text-[0.8em] text-text";

function FieldError(props: { errors: FieldErrors; name: string }): JSX.Element | null {
  const msg = props.errors[props.name];
  return msg === undefined ? null : <div class={ERROR}>{msg}</div>;
}

function RowErrors(props: { errors: FieldErrors; group: string; index: number }): JSX.Element {
  const prefix = `${props.group}.${props.index}.`;
  return (
    <>
      {Object.entries(props.errors)
        .filter(([k]) => k.startsWith(prefix))
        .map(([k, msg]) => (
          <div class={ERROR}>
            {k.slice(prefix.length)}: {msg}
          </div>
        ))}
    </>
  );
}

function Hint(props: { children?: Child }): JSX.Element {
  return <div class={HINT}>{props.children}</div>;
}

/**
 * A checkbox or radio wrapped in its label. The input itself carries no class (it is styled from the
 * label), so its markup stays the plain `type name value checked disabled` shape.
 */
function Choice(props: {
  type: "checkbox" | "radio";
  name: string;
  value: string;
  checked?: boolean;
  disabled?: boolean;
  tile?: boolean;
  children?: Child;
}): JSX.Element {
  return (
    <label
      class={cx(
        "flex cursor-pointer items-start gap-2.5 text-sm leading-snug text-text",
        "has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60",
        "[&_input]:mt-0.5 [&_input]:size-4 [&_input]:shrink-0 [&_input]:cursor-pointer [&_input]:accent-accent",
        "[&_input]:focus-visible:outline-2 [&_input]:focus-visible:outline-offset-2 [&_input]:focus-visible:outline-accent",
        props.tile === true &&
          "rounded-lg border border-line bg-bg px-3.5 py-3 transition-colors hover:border-muted/40 has-[:checked]:border-accent/70 has-[:checked]:bg-accent/5",
      )}
    >
      <input
        type={props.type}
        name={props.name}
        value={props.value}
        checked={props.checked === true}
        disabled={props.disabled === true}
      />
      <span>{props.children}</span>
    </label>
  );
}

function TextField(props: {
  name: string;
  label: string;
  value: string;
  errors: FieldErrors;
  type?: string;
  hint?: Child;
}): JSX.Element {
  return (
    <Field
      id={props.name}
      label={props.label}
      {...(props.hint !== undefined ? { hint: props.hint } : {})}
      {...(props.errors[props.name] !== undefined ? { error: props.errors[props.name] } : {})}
    >
      <TextInput type={props.type ?? "text"} id={props.name} name={props.name} value={props.value} />
    </Field>
  );
}

function SecretField(props: {
  name: string;
  label: string;
  stored: boolean;
  errors: FieldErrors;
  required?: boolean;
  emptyHint?: string;
}): JSX.Element {
  const required = props.required ?? true;
  const hint = props.stored
    ? "A value is stored. Leave blank to keep it."
    : (props.emptyHint ?? (required ? "Required." : "Optional."));
  return (
    <Field
      id={props.name}
      label={props.label}
      hint={hint}
      {...(props.errors[props.name] !== undefined ? { error: props.errors[props.name] } : {})}
    >
      {/* No value, ever: stored secrets are never sent back to the browser. */}
      <TextInput type="password" id={props.name} name={props.name} value="" autocomplete="off" />
    </Field>
  );
}

/** Always rendered empty: stored keys or tokens are never sent back to the browser, only their count. */
function SecretListField(props: {
  name: string;
  label: string;
  stored: string;
  rest: Child;
  removeName: string;
  removeLabel: string;
  count: number;
  errors: FieldErrors;
}): JSX.Element {
  return (
    <div class="space-y-1.5">
      <label for={props.name} class="block text-sm font-medium text-text">
        {props.label}
      </label>
      <TextArea id={props.name} name={props.name} value="" rows={3} autocomplete="off" spellcheck="false" class="font-mono" />
      <Hint>
        {props.stored} {props.rest}
      </Hint>
      {props.count > 0 && (
        <Choice type="checkbox" name={props.removeName} value="on">
          {props.removeLabel}
        </Choice>
      )}
      <FieldError errors={props.errors} name={props.name} />
    </div>
  );
}

function NumberField(props: { name: string; label: string; value: string; errors: FieldErrors }): JSX.Element {
  return <TextField type="number" name={props.name} label={props.label} value={props.value} errors={props.errors} />;
}

function CheckStatus(props: { check: SetupView["claudeCheck"]; running: boolean }): JSX.Element {
  const { check, running } = props;
  const tone = running
    ? "border-line bg-raised/60 text-text"
    : check === null
      ? "border-line bg-raised/60 text-muted"
      : check.ok
        ? "border-ok-text/25 bg-ok/60 text-ok-text"
        : "border-warn-text/25 bg-warn/60 text-warn-text";
  const icon = running ? "refresh" : check?.ok === true ? "check" : "alert";
  // The outer live region stays in the page so screen readers announce changes; the htmx check
  // swaps only the inner panel. Its lines are plain <p class="hint|warn"> elements placed in the
  // grid's second column; colour comes from the panel's tone.
  return (
    <div id="claude-check-status" role="status" aria-live="polite" class="min-w-0 flex-1">
      <div
        id="claude-check-panel"
        class={cx(
          "grid min-w-0 grid-cols-[auto_1fr] items-start gap-x-2.5 gap-y-1 rounded-lg border px-3.5 py-2.5 text-sm leading-relaxed",
          "[&_p]:col-start-2 [&_p]:min-w-0",
          tone,
        )}
      >
        <Icon name={icon} class={cx("row-span-2 mt-1 size-4 shrink-0", running && "animate-spin text-accent")} />
        {running && <p class="hint">{CHECK_RUNNING_TEXT}</p>}
        {check !== null ? (
          <p class={check.ok ? "hint" : "warn"}>{check.message}</p>
        ) : (
          !running && <p class="hint">Claude Code has not been checked yet.</p>
        )}
      </div>
    </div>
  );
}

// The Check button submits a separate form (see the empty forms after the main one), like Unpair.
// With htmx loaded it posts by itself instead, follows the redirect and swaps only the status panel.
function ClaudeSection(props: { view: SetupView }): JSX.Element {
  const { view } = props;
  const { form, errors } = view;
  const running = view.notice?.includes(CHECK_RUNNING_TEXT) === true;
  const tokens = view.subscriptionTokenCount;
  const backupHint = view.hasAnyApiKey
    ? "Off by default. When ticked, a call the subscription limit refused is sent with your API keys, which spends API credit."
    : "Save at least one API key below to use this.";
  return (
    <Card title={AI_CHOICE_TEXT.legend}>
      <div class="space-y-5">
        <div class="space-y-2">
          <div role="radiogroup" aria-label={AI_CHOICE_TEXT.legend} class="grid gap-2.5 sm:grid-cols-2">
            <Choice type="radio" name="aiMode" value="subscription" checked={form.aiMode === "subscription"} tile>
              {AI_CHOICE_TEXT.subscription}
            </Choice>
            <Choice type="radio" name="aiMode" value="api" checked={form.aiMode === "api"} tile>
              {AI_CHOICE_TEXT.api}
            </Choice>
          </div>
          <FieldError errors={errors} name="aiMode" />
          <Hint>{AI_CHOICE_TEXT.note}</Hint>
        </div>

        <TextField
          name="claudeCommand"
          label="Claude Code command (subscription only)"
          value={form.claudeCommand}
          errors={errors}
          hint="Usually just claude. Enter the full path if the app cannot find it."
        />

        <SecretListField
          name="claudeSubscriptionTokens"
          label="Claude subscription tokens (optional, one per line)"
          stored={
            tokens > 0
              ? `${tokens} ${tokens === 1 ? "token" : "tokens"} saved. Leave blank to keep them; tokens typed here replace them.`
              : "Optional. Without tokens, the app uses the account Claude Code is logged in with on this computer."
          }
          rest={
            <>
              Make one per Claude account with <code class={CODE}>claude setup-token</code>. The app uses the first token and
              moves to the next when its limit is reached.
            </>
          }
          removeName="removeClaudeSubscriptionTokens"
          removeLabel="Remove the saved tokens"
          count={tokens}
          errors={errors}
        />

        <div class="space-y-1.5">
          <div class="flex flex-col gap-2.5 sm:flex-row sm:items-center">
            <CheckStatus check={view.claudeCheck} running={running} />
            <Button
              variant="secondary"
              form="claude-check-form"
              icon="refresh"
              hx-post="/setup/check-claude-code"
              hx-target="#claude-check-status"
              hx-select="#claude-check-panel"
              hx-swap="innerHTML"
              hx-params="none"
              hx-disabled-elt="this"
            >
              Check Claude Code
            </Button>
          </div>
          <Hint>The check uses the saved command. Save first if you changed it.</Hint>
        </div>

        <div class="space-y-1.5 border-t border-line-soft pt-4">
          <Choice
            type="checkbox"
            name="useApiKeysWhenLimited"
            value="on"
            checked={form.useApiKeysWhenLimited && view.hasAnyApiKey}
            disabled={!view.hasAnyApiKey}
          >
            {AI_CHOICE_TEXT.backup}
          </Choice>
          <Hint>{backupHint}</Hint>
        </div>
      </div>
    </Card>
  );
}

function AccountsSection(props: { view: SetupView }): JSX.Element {
  const { view } = props;
  const { form, errors } = view;
  const count = view.extraKeyCount;
  return (
    <Card title="Accounts">
      <div class="space-y-5">
        <SecretField
          name="anthropicApiKey"
          label="Anthropic API key"
          stored={view.hasApiKey}
          errors={errors}
          emptyHint="Needed when the app uses API keys."
        />
        <SecretListField
          name="extraAnthropicApiKeys"
          label="More Anthropic API keys (optional, one per line)"
          stored={
            count > 0
              ? `${count} more ${count === 1 ? "key" : "keys"} saved. Leave blank to keep them; keys typed here replace them.`
              : "Optional."
          }
          rest="Claude calls use the main key first and move to the next key when a key is rejected, rate limited or out of credit. Keys from one Anthropic organization share the same limits."
          removeName="removeExtraAnthropicApiKeys"
          removeLabel="Remove the saved extra keys"
          count={count}
          errors={errors}
        />
        <div class="grid gap-5 sm:grid-cols-2">
          <TextField type="email" name="gmailAddress" label="Gmail address" value={form.gmailAddress} errors={errors} />
          <SecretField name="gmailAppPassword" label="Gmail app password" stored={view.hasAppPassword} errors={errors} />
        </div>
      </div>
    </Card>
  );
}

// The Unpair and Regenerate buttons sit inside their cards but submit separate forms (see the
// empty forms after the main one), because forms cannot be nested.
function TelegramSection(props: { view: SetupView }): JSX.Element {
  const { view } = props;
  return (
    <Card title="Telegram">
      <div class="space-y-5">
        <Hint>
          Optional. Create a bot with @BotFather, paste its token here and save. Then send{" "}
          <code class={CODE}>/start {view.pairingCode}</code> to the bot from the chat that should control this tool. Only
          that chat is ever answered.
        </Hint>
        <SecretField
          name="telegramBotToken"
          label="Telegram bot token"
          stored={view.hasBotToken}
          errors={view.errors}
          required={false}
        />
        <div class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line-soft bg-bg px-3.5 py-3">
          <p class="text-sm leading-relaxed text-muted [&_strong]:text-text">
            Pairing code: <code class={CODE}>{view.pairingCode}</code>
            <br />
            Paired: <strong>{view.paired ? "yes" : "no"}</strong>
          </p>
          <Button variant="secondary" form="unpair-form">
            Unpair
          </Button>
        </div>
        <Hint>Unpair removes the bound chat and creates a new pairing code. The bot token stays.</Hint>
      </div>
    </Card>
  );
}

function ExtensionSection(props: { view: SetupView }): JSX.Element {
  const { view } = props;
  const token = view.newExtensionToken;
  return (
    <Card title="Browser extension">
      <div class="space-y-4">
        <Hint>
          The extension sends the page you are reading to this app. It needs this token and this app's port (the number in
          your address bar).
        </Hint>
        {token !== undefined ? (
          <Banner tone="notice">
            <strong>Your extension token. It is shown only this once, so copy it now:</strong>
            <br />
            <code class="mt-1.5 block break-all font-mono text-xs text-white">{token}</code>
          </Banner>
        ) : view.hasExtensionToken ? (
          <p class="text-sm text-muted">
            Token: <code class={CODE}>................</code>
            <br />
            <span class="hint text-xs">A token is stored. It is only shown right after it is created.</span>
          </p>
        ) : (
          <p class="hint text-sm text-muted">A token is created the first time you save this page.</p>
        )}
        {view.hasExtensionToken && (
          <div class="space-y-1.5">
            <Button variant="secondary" form="extension-form" icon="refresh">
              Regenerate
            </Button>
            <Hint>
              Regenerate creates a new token and the old one stops working. Paste the new one into the extension's options
              page.
            </Hint>
          </div>
        )}
      </div>
    </Card>
  );
}

function ProfileSection(props: { form: SetupForm; errors: FieldErrors }): JSX.Element {
  const { form, errors } = props;
  return (
    <Card title="Profile">
      <div class="grid gap-5 sm:grid-cols-2">
        <TextField name="fullName" label="Full name" value={form.fullName} errors={errors} />
        <TextField name="email" label="Contact email" value={form.email} errors={errors} />
        <TextField name="phone" label="Phone" value={form.phone} errors={errors} />
        <TextField name="location" label="Location" value={form.location} errors={errors} />
        <TextField name="linkedin" label="LinkedIn profile URL" value={form.linkedin} errors={errors} />
        <TextField name="github" label="GitHub URL" value={form.github} errors={errors} />
        <TextField name="portfolio" label="Portfolio URL" value={form.portfolio} errors={errors} />
        <div class="sm:col-span-2">
          <Field
            id="summary"
            label="Summary"
            {...(errors["summary"] !== undefined ? { error: errors["summary"] } : {})}
          >
            <TextArea id="summary" name="summary" value={form.summary} rows={5} />
          </Field>
        </div>
        <div class="sm:col-span-2">
          <TextField name="skills" label="Skills (comma separated)" value={form.skills} errors={errors} />
        </div>
      </div>
    </Card>
  );
}

function Cell(props: { name: string; placeholder: string; value: string }): JSX.Element {
  return <TextInput name={props.name} placeholder={props.placeholder} aria-label={props.placeholder} value={props.value} />;
}

const ROW = "row space-y-3 rounded-lg border border-line-soft bg-bg/60 p-3";

function EducationSection(props: { form: SetupForm; errors: FieldErrors }): JSX.Element {
  return (
    <Card title="Education">
      <div class="space-y-3">
        {props.form.education.map((r, i) => (
          <div class={ROW}>
            <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <Cell name="eduDegree" placeholder="Degree" value={r.degree} />
              <Cell name="eduField" placeholder="Field" value={r.field} />
              <Cell name="eduInstitution" placeholder="Institution" value={r.institution} />
              <Cell name="eduStartYear" placeholder="Start year" value={r.startYear} />
              <Cell name="eduEndYear" placeholder="End year" value={r.endYear} />
              <Cell name="eduScore" placeholder="Score (optional)" value={r.score} />
            </div>
            <RowErrors errors={props.errors} group="education" index={i} />
          </div>
        ))}
        <Hint>Save to get another empty row.</Hint>
      </div>
    </Card>
  );
}

function ExperienceSection(props: { form: SetupForm; errors: FieldErrors }): JSX.Element {
  return (
    <Card title="Experience">
      <div class="space-y-3">
        {props.form.experience.map((r, i) => (
          <div class={ROW}>
            <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Cell name="expCompany" placeholder="Company" value={r.company} />
              <Cell name="expTitle" placeholder="Title" value={r.title} />
              <Cell name="expStart" placeholder="Start (e.g. 2020-07)" value={r.start} />
              <Cell name="expEnd" placeholder="End (blank = current)" value={r.end} />
            </div>
            <TextArea
              name="expHighlights"
              placeholder="Highlights, one per line"
              aria-label="Highlights"
              value={r.highlights}
              rows={3}
            />
            <RowErrors errors={props.errors} group="experience" index={i} />
          </div>
        ))}
        <Hint>Save to get another empty row.</Hint>
      </div>
    </Card>
  );
}

function AnswersSection(props: { form: SetupForm }): JSX.Element {
  return (
    <Card title="Common answers">
      <div class="space-y-3">
        <Hint>Used when a job post asks. Rows with an empty answer are ignored.</Hint>
        {props.form.answers.map((r) => (
          <div class="row grid gap-2 sm:grid-cols-[2fr_3fr]">
            <Cell name="answerKey" placeholder="Question" value={r.key} />
            <Cell name="answerValue" placeholder="Answer" value={r.value} />
          </div>
        ))}
      </div>
    </Card>
  );
}

function SettingsSection(props: { form: SetupForm; errors: FieldErrors }): JSX.Element {
  const { form, errors } = props;
  return (
    <Card title="Settings">
      <div class="space-y-5">
        <Choice type="checkbox" name="practiceMode" value="on" checked={form.practiceMode}>
          Practice mode (write emails but do not send them)
        </Choice>
        <div class="grid gap-5 sm:grid-cols-3">
          <NumberField name="fitThreshold" label="Fit threshold (0-100)" value={form.fitThreshold} errors={errors} />
          <NumberField name="dailyEmailCap" label="Daily email cap" value={form.dailyEmailCap} errors={errors} />
          <NumberField name="dailyFormCap" label="Daily application form cap" value={form.dailyFormCap} errors={errors} />
        </div>
        <div class="space-y-3">
          <Choice type="checkbox" name="allowAccountCreation" value="on" checked={form.allowAccountCreation}>
            Allow creating accounts on career sites (new logins are stored encrypted on this computer)
          </Choice>
          <Choice type="checkbox" name="browserHeadless" value="on" checked={form.browserHeadless}>
            Run the browser hidden (leave off to watch it fill in forms)
          </Choice>
        </div>
      </div>
    </Card>
  );
}

function PortalSection(props: { form: SetupForm; errors: FieldErrors }): JSX.Element {
  const { form, errors } = props;
  const option = (value: string, label: string): JSX.Element => (
    <option value={value} selected={form.portalApplyMode === value}>
      {label}
    </option>
  );
  return (
    <Card title="Portal applications">
      <div class="space-y-5">
        <Banner tone="warn">
          <div class="space-y-1.5">
            {PORTAL_RISK_TEXT.map((line) => (
              <p>{line}</p>
            ))}
          </div>
        </Banner>
        <div class="grid gap-5 sm:grid-cols-3">
          <Field
            id="portalApplyMode"
            label="Portal apply mode"
            {...(errors["portalApplyMode"] !== undefined ? { error: errors["portalApplyMode"] } : {})}
          >
            <select id="portalApplyMode" name="portalApplyMode" class={CONTROL_CLASS}>
              {option("off", "Off (never touch a portal)")}
              {option("assisted", "Assisted (you click the final button)")}
              {option("auto", "Auto (submits by itself)")}
            </select>
          </Field>
          <NumberField name="dailyPortalCap" label="Daily portal cap" value={form.dailyPortalCap} errors={errors} />
          <NumberField
            name="portalPacingSeconds"
            label="Seconds between two portal applications (at least 45)"
            value={form.portalPacingSeconds}
            errors={errors}
          />
        </div>
      </div>
    </Card>
  );
}

function ResumesSection(props: { view: SetupView }): JSX.Element {
  const { view } = props;
  return (
    <Card title="Resumes">
      <div class="space-y-5">
        {view.resumeError !== undefined && <Banner tone="error">{view.resumeError}</Banner>}
        {view.resumes.length > 0 ? (
          <Table head={["Label", "File", <span class="sr-only">Actions</span>]}>
            {view.resumes.map((r) => (
              <tr>
                <td class="font-medium text-white">{r.label}</td>
                <td class="text-muted">{r.fileName}</td>
                <td class="text-right">
                  <form method="post" action={`/resumes/${encodeURIComponent(r.id)}/delete`}>
                    <Button variant="danger" icon="trash" class="px-2.5 py-1.5 text-xs">
                      Delete
                    </Button>
                  </form>
                </td>
              </tr>
            ))}
          </Table>
        ) : (
          <p class="warn rounded-lg border border-warn-text/25 bg-warn/60 px-3.5 py-2.5 text-sm text-warn-text">
            No resume yet. Upload at least one PDF or DOCX below.
          </p>
        )}
        <form
          method="post"
          action="/resumes"
          enctype="multipart/form-data"
          class="grid gap-4 border-t border-line-soft pt-5 sm:grid-cols-[1fr_1.5fr_auto] sm:items-end"
        >
          <Field id="label" label="Label">
            <TextInput id="label" name="label" />
          </Field>
          <Field id="file" label="PDF or DOCX, up to 5 MB">
            <input
              type="file"
              id="file"
              name="file"
              accept=".pdf,.docx"
              class={cx(
                CONTROL_CLASS,
                "cursor-pointer py-1.5 file:mr-3 file:cursor-pointer file:rounded-md file:border-0 file:bg-raised file:px-3 file:py-1 file:text-sm file:font-medium file:text-text",
              )}
            />
          </Field>
          <p>
            <Button icon="upload">Upload resume</Button>
          </p>
        </form>
      </div>
    </Card>
  );
}

function SetupPage(props: { view: SetupView }): JSX.Element {
  const { view } = props;
  const { form, errors } = view;
  const hasErrors = Object.keys(errors).length > 0;
  return (
    <Shell title="Setup" active="setup">
      <div class="mx-auto max-w-4xl">
        <PageHeader title="Setup" />
        {(view.notice !== undefined || hasErrors) && (
          <div class="mb-6 space-y-3">
            {view.notice !== undefined && <Banner tone="notice">{view.notice}</Banner>}
            {hasErrors && (
              <Banner tone="error">
                <strong>Some fields need fixing.</strong> Nothing was saved. See the messages in red below.
              </Banner>
            )}
          </div>
        )}
        <form method="post" action="/setup" class="space-y-6">
          <ClaudeSection view={view} />
          <AccountsSection view={view} />
          <TelegramSection view={view} />
          <ExtensionSection view={view} />
          <ProfileSection form={form} errors={errors} />
          <EducationSection form={form} errors={errors} />
          <ExperienceSection form={form} errors={errors} />
          <AnswersSection form={form} />
          <SettingsSection form={form} errors={errors} />
          <PortalSection form={form} errors={errors} />
          <div class="sticky bottom-0 z-10 -mx-1 flex items-center justify-end gap-3 border-t border-line bg-bg/95 px-1 py-3">
            <Button icon="check" class="min-w-28">
              Save
            </Button>
          </div>
        </form>
        <form id="unpair-form" method="post" action="/telegram/unpair"></form>
        <form id="claude-check-form" method="post" action="/setup/check-claude-code"></form>
        <form id="extension-form" method="post" action="/extension/regenerate"></form>
        <div class="mt-6">
          <ResumesSection view={view} />
        </div>
      </div>
    </Shell>
  );
}

export function renderSetup(view: SetupView): string {
  return renderDocument(<SetupPage view={view} />);
}
