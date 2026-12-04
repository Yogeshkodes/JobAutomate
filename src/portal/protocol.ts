/**
 * The wire format between the browser extension's portal adapter and the app.
 *
 * Flow (D4): the extension asks `GET /api/portal/next` for a task (and gets a lease id with it),
 * opens the URL, and reports what it sees as an OBSERVATION with `POST /api/portal/report`, sending
 * the lease id each time. The app (the only decision maker)
 * answers with one ACTION. The extension executes that single action, then reports again.
 *
 * Both sides are validated with these schemas. They are strict: an unknown key is an error, so a
 * page can never smuggle extra data (a typed password, say) through the adapter into the app, and
 * the app can never make the extension do something outside this list.
 */
import { z } from "zod";
import type { FieldDescriptor, FieldKind } from "../forms/fields.js";

const MAX_URL_CHARS = 2000;
const MAX_TEXT_CHARS = 500;
const MAX_QUESTIONS = 60;
const MAX_OPTIONS = 100;
const MAX_ANSWER_CHARS = 5000;

const HttpUrl = z
  .string()
  .max(MAX_URL_CHARS)
  .refine((value) => {
    try {
      const { protocol } = new URL(value);
      return protocol === "http:" || protocol === "https:";
    } catch {
      return false;
    }
  }, "Must be an http(s) URL");

/** Same alphabet as `fieldSelector` accepts, so an id from here can never break out of a selector. */
const SafeToken = z
  .string()
  .max(60)
  .regex(/^[a-z0-9_-]+$/);

/** Where a task stands. The app moves it forward after each action (see `stepAfter` in tasks.ts). */
export const PORTAL_STEPS = ["start", "apply", "questions", "submit", "waiting_for_user"] as const;
export type PortalStep = (typeof PORTAL_STEPS)[number];

/**
 * How the adapter may act on the page:
 * - `practice`: read only. Never click Apply, never answer, never submit.
 * - `assisted`: fill in the answers the app sends, then stop before the final click; the user finishes.
 * - `auto`: click Apply and submit when the app says so.
 */
export const PORTAL_TASK_MODES = ["practice", "assisted", "auto"] as const;
export type PortalTaskMode = (typeof PORTAL_TASK_MODES)[number];

// ---------------------------------------------------------------------------------------------
// Observations (extension -> app). D5.
// ---------------------------------------------------------------------------------------------

// Listed value by value so the compile-time check at the bottom catches a kind added to FieldKind.
const FIELD_KINDS = [
  "text",
  "email",
  "tel",
  "url",
  "number",
  "date",
  "textarea",
  "select",
  "radio",
  "checkbox",
  "file",
] as const satisfies readonly FieldKind[];

/** One screening question, in the `FieldDescriptor` shape so `planFields` can be reused as is. */
export const FieldDescriptorSchema = z.strictObject({
  id: SafeToken,
  label: z.string().max(MAX_TEXT_CHARS),
  kind: z.enum(FIELD_KINDS),
  required: z.boolean(),
  options: z.array(z.string().max(MAX_TEXT_CHARS)).max(MAX_OPTIONS),
  optionTokens: z.array(SafeToken).max(MAX_OPTIONS),
  name: z.string().max(200).nullable(),
});

/** What the job page offers. `button` says which Apply button is there (or that it is already applied). */
const ApplyButtonObservation = z.strictObject({
  kind: z.literal("apply_button"),
  /**
   * - `apply`: Naukri's own Apply button.
   * - `company_site`: "Apply on company site"; the app hands `companyUrl` to the career-form channel.
   * - `applied`: the page says the user already applied; nothing is clicked.
   */
  button: z.enum(["apply", "company_site", "applied"]),
  /** The company-site link, when the adapter could read it (only meaningful for `company_site`). */
  companyUrl: HttpUrl.optional(),
});

/** The chat-style screening questionnaire is showing. `questions` may be empty while it loads. */
const QuestionsObservation = z.strictObject({
  kind: z.literal("questions"),
  questions: z.array(FieldDescriptorSchema).max(MAX_QUESTIONS),
});

/** The final "Applied" / "successfully applied" confirmation. `byUser` is true when the user clicked the last button (assisted mode). */
const ConfirmationObservation = z.strictObject({
  kind: z.literal("confirmation"),
  byUser: z.boolean().optional(),
});

/** The site shows a login wall: the user is not logged in. The adapter never types credentials. */
const LoginObservation = z.strictObject({ kind: z.literal("login") });

/** A page the adapter does not recognise. `note` is a short free text for the job's record. */
const UnknownObservation = z.strictObject({
  kind: z.literal("unknown"),
  note: z.string().max(MAX_TEXT_CHARS).optional(),
});

export const PortalObservationSchema = z.discriminatedUnion("kind", [
  ApplyButtonObservation,
  QuestionsObservation,
  ConfirmationObservation,
  LoginObservation,
  UnknownObservation,
]);
export type PortalObservation = z.infer<typeof PortalObservationSchema>;

/**
 * Proof that this extension was handed the task: `GET /api/portal/next` returns it, every report
 * must send it back. The app compares it exactly, so the format here is only a sanity bound.
 */
const LeaseId = z.string().min(1).max(100);

/** The body of `POST /api/portal/report`. */
export const ReportBodySchema = z.strictObject({
  taskId: z.number().int().positive(),
  leaseId: LeaseId,
  observation: PortalObservationSchema,
});

// ---------------------------------------------------------------------------------------------
// Actions (app -> extension). D4.
// ---------------------------------------------------------------------------------------------

export const PortalActionSchema = z.discriminatedUnion("type", [
  /** Click the Apply button of the job page. */
  z.strictObject({ type: z.literal("click_apply") }),
  /**
   * Fill these fields (`id` is a `FieldDescriptor.id` from the last `questions` observation).
   * `awaitUser: true` (assisted mode): fill them, click nothing else, and keep reporting what the
   * page shows until the user has finished. While waiting, the app answers each report with an
   * `answer` that has no fields and `awaitUser: true` ("keep waiting"), until the confirmation
   * shows up and the app answers `done`.
   */
  z.strictObject({
    type: z.literal("answer"),
    fields: z
      .array(z.strictObject({ id: SafeToken, value: z.string().max(MAX_ANSWER_CHARS) }))
      .max(MAX_QUESTIONS),
    awaitUser: z.boolean().optional(),
  }),
  /** Click the final submit button. */
  z.strictObject({ type: z.literal("submit") }),
  /** End the task without finishing the application. `reason` is a short machine-readable code. */
  z.strictObject({ type: z.literal("stop"), reason: z.string().min(1).max(100) }),
  /** The application is finished (confirmation seen, or nothing left to do). */
  z.strictObject({ type: z.literal("done") }),
]);
export type PortalAction = z.infer<typeof PortalActionSchema>;

/** The answer for a task the app no longer tracks as open. */
export const TASK_CLOSED_ACTION: PortalAction = { type: "stop", reason: "task_closed" };

// ---------------------------------------------------------------------------------------------
// `GET /api/portal/next`
// ---------------------------------------------------------------------------------------------

/** The response body of `GET /api/portal/next` (the route answers 204 with no body when there is no task). */
export const NextTaskSchema = z.strictObject({
  taskId: z.number().int().positive(),
  url: HttpUrl,
  mode: z.enum(PORTAL_TASK_MODES),
  step: z.enum(PORTAL_STEPS),
  /** Send this back with every report on the task; reports without the matching lease are refused. */
  leaseId: LeaseId,
});
export type NextTask = z.infer<typeof NextTaskSchema>;

// Compile-time guard: the question schema must stay the same shape as FieldDescriptor, because the
// planner consumes it directly. This fails to compile when either side drifts.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type MustBeTrue<T extends true> = T;
export type FieldShapeMatches = MustBeTrue<Same<z.infer<typeof FieldDescriptorSchema>, FieldDescriptor>>;
