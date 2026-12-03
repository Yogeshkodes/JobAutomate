import type { FormHandle } from "./types.js";

export type FieldKind =
  | "text"
  | "email"
  | "tel"
  | "url"
  | "number"
  | "date"
  | "textarea"
  | "select"
  | "radio"
  | "checkbox"
  | "file";

/** One question on an application form, as the filler needs to see it. */
export type FieldDescriptor = {
  /**
   * Stable key, always a safe token (`[a-z0-9_-]`, at most 60 characters). The extractor writes
   * it to the control as `data-ja-id`. Find the control with `fieldSelector(id)`, never by
   * building a selector from page text. A radio group puts the same id on every radio.
   */
  id: string;
  label: string;
  kind: FieldKind;
  required: boolean;
  /** Choices as the page shows them: select options and radio labels. Empty for other kinds. */
  options: string[];
  /**
   * Radio fields only: `optionTokens[i]` is the safe token for `options[i]`, written on that
   * radio as `data-ja-option`. Pick a radio with `fieldSelector(id, optionTokens[i])`. Empty for
   * every other kind (a select is filled by option text).
   */
  optionTokens: string[];
  /** The control's `name` attribute, or null when it has none. */
  name: string | null;
};

/** Attribute the extractor writes on each control so the filler can find it again. */
export const FIELD_ID_ATTRIBUTE = "data-ja-id";
/** Attribute on each radio button with the safe token of the option text it stands for. */
export const FIELD_OPTION_ATTRIBUTE = "data-ja-option";

const SAFE_TOKEN = /^[a-z0-9_-]+$/;

/**
 * The only way to build a selector for an extracted control. Ids and option tokens are made of
 * `[a-z0-9_-]` by the extractor, so they cannot break out of the quotes; anything else is
 * refused, which keeps page text from steering the filler to another control.
 */
export function fieldSelector(id: string, optionToken?: string): string {
  if (!SAFE_TOKEN.test(id)) throw new Error("Unsafe field id.");
  let selector = `[${FIELD_ID_ATTRIBUTE}="${id}"]`;
  if (optionToken !== undefined) {
    if (!SAFE_TOKEN.test(optionToken)) throw new Error("Unsafe option token.");
    selector += `[${FIELD_OPTION_ATTRIBUTE}="${optionToken}"]`;
  }
  return selector;
}

/**
 * Runs in the page with the form element as its argument (used with `Locator.evaluate`).
 * It is a string because the project compiles without the DOM type library.
 *
 * Ids come from the control's name (or its id, or its label), not from a counter, so reading the
 * same form again, or after a script redrew its controls, gives the same ids.
 */
const EXTRACT_SCRIPT = `(form) => {
  const ID_ATTR = ${JSON.stringify(FIELD_ID_ATTRIBUTE)};
  const OPTION_ATTR = ${JSON.stringify(FIELD_OPTION_ATTRIBUTE)};

  // Marks from an earlier read could sit on controls that are hidden now; they must not match.
  for (const el of form.querySelectorAll("[" + ID_ATTR + "], [" + OPTION_ATTR + "]")) {
    el.removeAttribute(ID_ATTR);
    el.removeAttribute(OPTION_ATTR);
  }

  const clean = (s) => (s || "").replace(/\\s+/g, " ").trim();
  const isVisible = (el) => {
    if (typeof el.checkVisibility !== "function") return true;
    return el.checkVisibility({ visibilityProperty: true });
  };
  const NOT_FIELDS = ["hidden", "submit", "button", "reset", "image", "password"];
  const KINDS = { email: "email", tel: "tel", url: "url", number: "number", date: "date", file: "file", radio: "radio", checkbox: "checkbox" };

  // Every label source goes through here: it takes out the required markers ("*" and
  // "(required)"), drops a trailing colon, and reports whether a marker was there.
  const parseLabel = (source) => {
    const raw = clean(source);
    const starred = raw.includes("*") || /\\(\\s*required\\s*\\)/i.test(raw);
    const stripped = raw.replace(/\\(\\s*required\\s*\\)/gi, " ").replace(/\\*/g, " ");
    return { text: clean(stripped).replace(/\\s*:$/, ""), starred };
  };
  // Text of a label without the controls inside it.
  const readLabel = (label) => {
    const copy = label.cloneNode(true);
    for (const inner of copy.querySelectorAll("input, select, textarea, button")) inner.remove();
    return parseLabel(copy.textContent);
  };
  const labelFor = (el) => {
    if (!el.id) return null;
    const match = Array.from(el.ownerDocument.querySelectorAll("label[for]")).find((l) => l.htmlFor === el.id);
    return match || null;
  };
  const byIds = (el, ids) =>
    parseLabel(ids.split(/\\s+/).map((id) => { const t = el.ownerDocument.getElementById(id); return t ? t.textContent : ""; }).join(" "));

  // First of these that has text: aria-label, then aria-labelledby, on the given element.
  const ariaLabel = (holder, reader) => {
    const aria = parseLabel(holder.getAttribute("aria-label"));
    if (aria.text) return aria;
    const by = holder.getAttribute("aria-labelledby");
    const byText = by ? byIds(reader, by) : null;
    return byText && byText.text ? byText : null;
  };

  // label[for], wrapping label, aria-label, aria-labelledby, placeholder, name.
  const resolveLabel = (el) => {
    const labelled = labelFor(el) || el.closest("label");
    if (labelled) {
      const read = readLabel(labelled);
      if (read.text) return read;
    }
    const aria = ariaLabel(el, el);
    if (aria) return aria;
    const placeholder = parseLabel(el.getAttribute("placeholder"));
    if (placeholder.text) return placeholder;
    return { text: clean(el.getAttribute("name")), starred: false };
  };

  const groupLabel = (radios) => {
    const first = radios[0];
    const legend = first.closest("fieldset") && first.closest("fieldset").querySelector("legend");
    if (legend) {
      const read = readLabel(legend);
      if (read.text) return read;
    }
    const group = first.closest('[role="radiogroup"]');
    if (group) {
      const aria = ariaLabel(group, first);
      if (aria) return aria;
    }
    return { text: clean(first.getAttribute("name")), starred: false };
  };

  const radioOptionText = (radio) => {
    const labelled = labelFor(radio) || radio.closest("label");
    if (labelled) {
      const read = readLabel(labelled);
      if (read.text) return read.text;
    }
    return clean(radio.getAttribute("aria-label")) || clean(radio.value);
  };

  // Ids and option tokens end up inside selectors, so they are cut down to [a-z0-9_-]. Page text
  // never reaches a selector in any other form.
  const MAX_TOKEN = 60;
  const toToken = (s) =>
    (s || "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/-{2,}/g, "-").replace(/^-+/, "").slice(0, MAX_TOKEN).replace(/-+$/, "");
  const firstToken = (candidates, fallback) => {
    for (const candidate of candidates) {
      const token = toToken(candidate);
      if (token) return token;
    }
    return fallback;
  };
  const uniqueIn = (taken, base) => {
    let candidate = base;
    for (let n = 2; taken.has(candidate); n++) {
      const suffix = "-" + n;
      candidate = base.slice(0, MAX_TOKEN - suffix.length) + suffix;
    }
    taken.add(candidate);
    return candidate;
  };
  const used = new Set();
  const uniqueId = (base) => uniqueIn(used, base);

  // A file input is often hidden (display:none) behind a styled upload button. It counts when it
  // sits in a visible spot and a visible label, button or [role=button] stands for it: wraps it,
  // has for="<its id>", or has aria-controls="<its id>". An input inside a hidden step or
  // section, or whose button is hidden too, does not count.
  const fileUsable = (el) => {
    if (isVisible(el)) return true;
    if (el.parentElement && !isVisible(el.parentElement)) return false;
    const triggers = Array.from(el.labels || []);
    const wrapper = el.closest("button, [role='button']");
    if (wrapper) triggers.push(wrapper);
    if (el.id) {
      for (const candidate of el.ownerDocument.querySelectorAll("label[aria-controls], button[aria-controls], [role='button'][aria-controls]")) {
        if (candidate.getAttribute("aria-controls").split(/\\s+/).includes(el.id)) triggers.push(candidate);
      }
    }
    return triggers.some(isVisible);
  };

  const usable = (el) => {
    if (el.matches(":disabled")) return false;
    if (el.tagName === "INPUT") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      if (NOT_FIELDS.includes(type)) return false;
      return type === "file" ? fileUsable(el) : isVisible(el);
    }
    return (el.tagName === "TEXTAREA" || el.tagName === "SELECT") && isVisible(el);
  };

  const fields = [];
  const radioGroups = new Map();

  for (const el of form.querySelectorAll("input, textarea, select")) {
    if (!usable(el)) continue;
    const name = el.getAttribute("name");
    const type = el.tagName === "INPUT" ? el.type : el.tagName.toLowerCase();

    if (type === "radio" && name) {
      const known = radioGroups.get(name);
      if (known) { known.radios.push(el); continue; }
      const group = { radios: [el] };
      radioGroups.set(name, group);
      fields.push({ group, name });
      continue;
    }
    fields.push({ el, name });
  }

  const result = [];
  for (const entry of fields) {
    if (entry.group) {
      const radios = entry.group.radios;
      const label = groupLabel(radios);
      const id = uniqueId(firstToken([entry.name], "field"));
      const options = [];
      const optionTokens = [];
      const tokensTaken = new Set();
      for (const radio of radios) {
        const text = radioOptionText(radio);
        radio.setAttribute(ID_ATTR, id);
        // A radio with no text cannot be chosen by text, so it gets no option mark.
        if (!text) continue;
        const token = uniqueIn(tokensTaken, firstToken([text], "option"));
        radio.setAttribute(OPTION_ATTR, token);
        options.push(text);
        optionTokens.push(token);
      }
      result.push({
        id,
        label: label.text || entry.name,
        kind: "radio",
        required: label.starred || radios.some((r) => r.required),
        options,
        optionTokens,
        name: entry.name,
      });
      continue;
    }

    const el = entry.el;
    const label = resolveLabel(el);
    const type = el.tagName === "INPUT" ? el.type : el.tagName.toLowerCase();
    const kind = el.tagName === "TEXTAREA" ? "textarea" : el.tagName === "SELECT" ? "select" : KINDS[type] || "text";
    const text = label.text || (kind === "text" ? "" : kind);
    const id = uniqueId(firstToken([entry.name, el.id, text], "field"));
    el.setAttribute(ID_ATTR, id);

    let options = [];
    if (kind === "select") {
      // The empty-valued "Select one" entry is a prompt, not an answer.
      options = Array.from(el.options)
        .filter((o) => !o.disabled && o.value !== "")
        .map((o) => clean(o.textContent))
        .filter((t) => t !== "");
    }
    result.push({
      id,
      label: text || id,
      kind,
      required: el.required === true || el.getAttribute("aria-required") === "true" || label.starred,
      options,
      optionTokens: [],
      name: entry.name,
    });
  }
  return result;
}`;

/**
 * Lists the fields of a form that a person could fill: visible and enabled controls. A hidden
 * file input counts only when a visible label or button stands for it (a styled upload button).
 * Hidden, disabled, button and password controls are left out. A radio group is one field whose
 * options are its radio labels; a select's empty "choose one" entry is not an option. A `*` or
 * "(required)" in any label source marks the field required and is removed from the label.
 *
 * Side effect: writes `data-ja-id` (and `data-ja-option` on radios) on the page's controls.
 * Both values are safe tokens; build selectors with `fieldSelector`.
 */
export async function extractFields(handle: FormHandle): Promise<FieldDescriptor[]> {
  // Playwright calls a real function with the element; a bare string would only be evaluated.
  const run = new Function("form", `return (${EXTRACT_SCRIPT})(form);`) as (
    form: unknown,
  ) => FieldDescriptor[];
  return handle.form.evaluate(run);
}
