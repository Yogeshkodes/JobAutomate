import { cloneElement, isValidElement, type Child } from "hono/jsx";
import type { JSX } from "hono/jsx/jsx-runtime";
import { Icon, type IconName } from "./icons.js";

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

const FOCUS_RING =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-bg";

export function PageHeader(props: { title: string; subtitle?: Child; actions?: Child }): JSX.Element {
  return (
    <header class="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div class="min-w-0">
        <h1 class="text-2xl font-semibold tracking-tight text-white">{props.title}</h1>
        {props.subtitle !== undefined && <p class="mt-1 text-sm text-muted">{props.subtitle}</p>}
      </div>
      {props.actions !== undefined && <div class="flex flex-wrap items-center gap-2">{props.actions}</div>}
    </header>
  );
}

export function Card(props: { title?: string; children?: Child; class?: string }): JSX.Element {
  return (
    <section class={cx("rounded-xl border border-line bg-panel", props.class)}>
      {props.title !== undefined && (
        <h2 class="border-b border-line-soft px-5 py-3.5 text-sm font-semibold text-white">{props.title}</h2>
      )}
      <div class="p-5">{props.children}</div>
    </section>
  );
}

export type ButtonVariant = "primary" | "secondary" | "danger" | "ghost";

const VARIANTS: Record<ButtonVariant, string> = {
  primary: "bg-accent text-accent-ink shadow-sm shadow-accent/10 hover:brightness-110",
  secondary: "border border-line bg-raised text-text hover:border-muted/40 hover:text-white",
  danger: "border border-danger-text/30 bg-danger text-danger-text hover:border-danger-text/60",
  ghost: "text-muted hover:bg-raised hover:text-text",
};

export function buttonClass(variant: ButtonVariant = "primary", extra?: string): string {
  return cx(
    "inline-flex cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-lg px-3.5 py-2 text-sm font-semibold transition",
    "disabled:cursor-not-allowed disabled:opacity-50",
    FOCUS_RING,
    VARIANTS[variant],
    extra,
  );
}

/** htmx attributes (`hx-post`, `hx-target`, ...) are passed straight through to the element. */
type HtmxAttrs = { [key: `hx-${string}`]: string | undefined };

export type ButtonProps = {
  variant?: ButtonVariant;
  type?: "submit" | "button" | "reset";
  form?: string;
  name?: string;
  value?: string;
  icon?: IconName;
  disabled?: boolean;
  class?: string;
  title?: string;
  "aria-label"?: string;
  children?: Child;
} & HtmxAttrs;

export function Button(props: ButtonProps): JSX.Element {
  const { variant, type = "submit", icon, class: extra, children, ...rest } = props;
  return (
    <button type={type} class={buttonClass(variant, extra)} {...rest}>
      {icon !== undefined && <Icon name={icon} />}
      {children}
    </button>
  );
}

export function LinkButton(props: {
  href: string;
  variant?: ButtonVariant;
  icon?: IconName;
  class?: string;
  children?: Child;
}): JSX.Element {
  return (
    <a href={props.href} class={buttonClass(props.variant ?? "secondary", props.class)}>
      {props.icon !== undefined && <Icon name={props.icon} />}
      {props.children}
    </a>
  );
}

/**
 * The control arrives pre-built as a child, so Field finds the child whose `id` matches and clones it
 * with the aria attributes. Children without that id (or plain text) pass through untouched.
 */
export function Field(props: { id: string; label: string; hint?: Child; error?: string; children?: Child }): JSX.Element {
  const hintId = props.hint !== undefined ? `${props.id}-hint` : undefined;
  const errorId = props.error !== undefined ? `${props.id}-error` : undefined;
  const describedBy = [hintId, errorId].filter((v) => v !== undefined).join(" ");
  const wire = (child: Child): Child => {
    if (describedBy === "" || !isValidElement(child)) return child;
    const control = child as unknown as { props: { id?: string } };
    if (control.props.id !== props.id) return child;
    return cloneElement(child as never, {
      "aria-describedby": describedBy,
      ...(errorId !== undefined ? { "aria-invalid": "true" } : {}),
    } as never) as Child;
  };
  const kids = Array.isArray(props.children) ? props.children.map(wire) : wire(props.children);
  return (
    <div class="space-y-1.5">
      <label for={props.id} class="block text-sm font-medium text-text">
        {props.label}
      </label>
      {kids}
      {hintId !== undefined && (
        <div class="hint text-xs leading-relaxed text-muted" id={hintId}>
          {props.hint}
        </div>
      )}
      {errorId !== undefined && (
        <div class="error text-xs font-medium text-danger-text" id={errorId}>
          {props.error}
        </div>
      )}
    </div>
  );
}

export const CONTROL_CLASS = cx(
  "block w-full rounded-lg border border-line bg-bg px-3 py-2 text-sm text-text placeholder:text-muted transition",
  "hover:border-muted/40 focus-visible:border-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40",
  "disabled:cursor-not-allowed disabled:opacity-60",
);

type InputAttrs = Omit<JSX.IntrinsicElements["input"], "id" | "name" | "value" | "type" | "class">;

export function TextInput(
  props: { id?: string; name: string; value?: string; type?: string; class?: string } & InputAttrs,
): JSX.Element {
  const { type = "text", class: extra, ...rest } = props;
  return <input type={type} class={cx(CONTROL_CLASS, extra)} {...rest} />;
}

type TextAreaAttrs = Omit<JSX.IntrinsicElements["textarea"], "id" | "name" | "value" | "class" | "children">;

export function TextArea(
  props: { id?: string; name: string; value?: string; class?: string } & TextAreaAttrs,
): JSX.Element {
  const { value, class: extra, rows = 4, ...rest } = props;
  return (
    <textarea rows={rows} class={cx(CONTROL_CLASS, "min-h-24 leading-relaxed", extra)} {...rest}>
      {value ?? ""}
    </textarea>
  );
}

export function Checkbox(props: {
  name: string;
  checked?: boolean;
  value?: string;
  id?: string;
  children?: Child;
}): JSX.Element {
  return (
    <label class="inline-flex cursor-pointer items-center gap-2.5 text-sm text-text">
      <input
        type="checkbox"
        id={props.id}
        name={props.name}
        value={props.value}
        checked={props.checked === true}
        class={cx("size-4 shrink-0 cursor-pointer rounded accent-accent", FOCUS_RING)}
      />
      <span>{props.children}</span>
    </label>
  );
}

export type Tone = "ok" | "warn" | "danger" | "neutral";

const PILL_TONES: Record<Tone, string> = {
  ok: "bg-ok text-ok-text ring-ok-text/20",
  warn: "bg-warn text-warn-text ring-warn-text/20",
  danger: "bg-danger text-danger-text ring-danger-text/20",
  neutral: "bg-neutral text-neutral-text ring-neutral-text/20",
};

export function Pill(props: { tone: Tone; class?: string; children?: Child }): JSX.Element {
  return (
    <span
      class={cx(
        "inline-flex items-center whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold ring-1 ring-inset",
        PILL_TONES[props.tone],
        props.class,
      )}
    >
      {props.children}
    </span>
  );
}

export type BannerTone = "notice" | "warn" | "error";

const BANNERS: Record<BannerTone, { legacy: string; tone: string; icon: IconName; iconColor: string }> = {
  notice: { legacy: "notice", tone: "border-ok-text/25 bg-ok/70", icon: "check", iconColor: "text-ok-text" },
  warn: { legacy: "warn", tone: "border-warn-text/25 bg-warn/70", icon: "alert", iconColor: "text-warn-text" },
  error: { legacy: "errbox", tone: "border-danger-text/30 bg-danger/80", icon: "alert", iconColor: "text-danger-text" },
};

export function Banner(props: { tone: BannerTone; class?: string; children?: Child }): JSX.Element {
  const b = BANNERS[props.tone];
  return (
    <div
      role={props.tone === "error" ? "alert" : undefined}
      class={cx(b.legacy, "flex items-start gap-3 rounded-xl border px-4 py-3 text-sm text-text", b.tone, props.class)}
    >
      <Icon name={b.icon} class={cx("mt-0.5 size-4 shrink-0", b.iconColor)} />
      <div class="min-w-0 flex-1 leading-relaxed">{props.children}</div>
    </div>
  );
}

export function Table(props: { head: Child[]; class?: string; children?: Child }): JSX.Element {
  return (
    <div class={cx("overflow-x-auto rounded-xl border border-line bg-panel", props.class)}>
      <table class="w-full border-collapse text-left text-sm">
        <thead>
          <tr class="border-b border-line">
            {props.head.map((h) => (
              <th scope="col" class="whitespace-nowrap px-4 py-3 text-xs font-medium text-muted">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody class="divide-y divide-line-soft [&_td]:px-4 [&_td]:py-3 [&_td]:align-middle [&_tr]:transition-colors [&_tr:hover]:bg-raised/40">
          {props.children}
        </tbody>
      </table>
    </div>
  );
}

export function EmptyState(props: { icon?: IconName; title: string; children?: Child }): JSX.Element {
  return (
    <div class="flex flex-col items-center justify-center rounded-xl border border-dashed border-line bg-panel/40 px-6 py-14 text-center">
      <div class="mb-4 grid size-11 place-items-center rounded-xl bg-raised text-accent ring-1 ring-line">
        <Icon name={props.icon ?? "jobs"} class="size-5" />
      </div>
      <p class="text-sm font-semibold text-white">{props.title}</p>
      {props.children !== undefined && <div class="mt-1.5 max-w-sm text-sm text-muted">{props.children}</div>}
    </div>
  );
}

export function Stat(props: { label: string; value: string | number }): JSX.Element {
  return (
    <div class="rounded-xl border border-line bg-panel px-4 py-3.5">
      <div class="text-xs font-medium text-muted">{props.label}</div>
      <div class="mt-1 text-2xl font-bold tabular-nums tracking-tight text-accent">{props.value}</div>
    </div>
  );
}
