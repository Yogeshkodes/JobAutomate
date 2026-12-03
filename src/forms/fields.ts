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
   * Stable key. The extractor writes it to the control as `data-ja-id`, so the filler finds the
   * control with `[data-ja-id="<id>"]`. A radio group puts the same id on every radio; each radio
   * also carries `data-ja-option` with the text listed in `options`.
   */
  id: string;
  label: string;
  kind: FieldKind;
  required: boolean;
  /** Choices for select and radio fields; empty for everything else. */
  options: string[];
  /** The control's `name` attribute, or null when it has none. */
  name: string | null;
};

/** Attribute the extractor writes on each control so the filler can find it again. */
export const FIELD_ID_ATTRIBUTE = "data-ja-id";
/** Attribute on each radio button with the option text it stands for. */
export const FIELD_OPTION_ATTRIBUTE = "data-ja-option";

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

  // Text of a label without the controls inside it, split into words and a "required" star.
  const readLabel = (label) => {
    const copy = label.cloneNode(true);
    for (const inner of copy.querySelectorAll("input, select, textarea, button")) inner.remove();
    const raw = clean(copy.textContent);
    return { text: clean(raw.replace(/\\*/g, "")).replace(/\\s*:$/, ""), starred: raw.includes("*") };
  };
  const labelFor = (el) => {
    if (!el.id) return null;
    const match = Array.from(el.ownerDocument.querySelectorAll("label[for]")).find((l) => l.htmlFor === el.id);
    return match || null;
  };
  const byIds = (el, ids) =>
    clean(ids.split(/\\s+/).map((id) => { const t = el.ownerDocument.getElementById(id); return t ? t.textContent : ""; }).join(" "));

  // label[for], wrapping label, aria-label, aria-labelledby, placeholder, name.
  const resolveLabel = (el) => {
    const labelled = labelFor(el) || el.closest("label");
    if (labelled) {
      const read = readLabel(labelled);
      if (read.text) return read;
    }
    const aria = clean(el.getAttribute("aria-label"));
    if (aria) return { text: aria, starred: false };
    const by = el.getAttribute("aria-labelledby");
    const byText = by ? byIds(el, by) : "";
    if (byText) return { text: byText, starred: false };
    const placeholder = clean(el.getAttribute("placeholder"));
    if (placeholder) return { text: placeholder, starred: false };
    const name = clean(el.getAttribute("name"));
    return { text: name, starred: false };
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
      const aria = clean(group.getAttribute("aria-label"));
      if (aria) return { text: aria, starred: false };
      const by = group.getAttribute("aria-labelledby");
      const byText = by ? byIds(first, by) : "";
      if (byText) return { text: byText, starred: false };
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

  const used = new Set();
  const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const uniqueId = (base) => {
    let candidate = base;
    for (let n = 2; used.has(candidate); n++) candidate = base + "-" + n;
    used.add(candidate);
    return candidate;
  };

  const usable = (el) => {
    if (el.matches(":disabled")) return false;
    if (el.tagName === "INPUT") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      if (NOT_FIELDS.includes(type)) return false;
      // File inputs are often hidden behind a styled button, so they count even when invisible.
      return type === "file" || isVisible(el);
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
      const id = uniqueId(entry.name);
      const options = [];
      for (const radio of radios) {
        const text = radioOptionText(radio);
        radio.setAttribute(ID_ATTR, id);
        radio.setAttribute(OPTION_ATTR, text);
        if (text) options.push(text);
      }
      result.push({
        id,
        label: label.text || entry.name,
        kind: "radio",
        required: label.starred || radios.some((r) => r.required),
        options,
        name: entry.name,
      });
      continue;
    }

    const el = entry.el;
    const label = resolveLabel(el);
    const type = el.tagName === "INPUT" ? el.type : el.tagName.toLowerCase();
    const kind = el.tagName === "TEXTAREA" ? "textarea" : el.tagName === "SELECT" ? "select" : KINDS[type] || "text";
    const text = label.text || (kind === "text" ? "" : kind);
    const id = uniqueId(entry.name || el.id || slug(text) || kind);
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
      name: entry.name,
    });
  }
  return result;
}`;

/**
 * Lists the fields of a form that a person could fill: visible and enabled controls (file
 * inputs count even when a styled button hides them). Hidden, disabled, button and password
 * controls are left out. A radio group is one field whose options are its radio labels; a
 * select's empty "choose one" entry is not an option.
 *
 * Side effect: writes `data-ja-id` (and `data-ja-option` on radios) on the page's controls.
 */
export async function extractFields(handle: FormHandle): Promise<FieldDescriptor[]> {
  // Playwright calls a real function with the element; a bare string would only be evaluated.
  const run = new Function("form", `return (${EXTRACT_SCRIPT})(form);`) as (
    form: unknown,
  ) => FieldDescriptor[];
  return handle.form.evaluate(run);
}
