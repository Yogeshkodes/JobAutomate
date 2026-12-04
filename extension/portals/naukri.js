// Naukri adapter: reads a Naukri job page and performs exactly one action per call.
//
// It runs inside the page (injected by the extension) and never talks to the app itself: the app
// decides, the adapter observes and acts. It refuses any origin outside the built-in allowlist
// (https://www.naukri.com only; no caller can widen it), and a call only ever clicks or fills the
// thing the action names (see `act`). After every pause it looks at the page again and refuses
// when the thing it was about to touch is no longer what it was.

import { DEFAULT_ALLOWLIST, assertAllowedOrigin } from "./origins.js";

/*
 * SELECTORS: every selector and text pattern the adapter relies on, in one place, so it can be
 * updated when Naukri changes its page. Nothing outside this table matches page structure.
 *
 * Where each entry comes from (public open-source Naukri automation, read on GitHub/npm on
 * 2026-12-04; no naukri.com page was opened and nobody was logged in to build this table):
 *   [A] https://github.com/lordzohar/Naukri-autoapply-bot, commit
 *       bd07f7d895e8164ea05cb615b85918fb7c958c7b (HEAD of main; its README has a 2026 redesign
 *       update), file Naukri-Edge.py, `click_apply_button` / `apply_selectors`:
 *         //button[contains(text(),'Apply on company site')]   (README: button text for the 2026 page)
 *         //button[contains(text(),'Apply')]
 *         By.ID "company-site-button"
 *         button[class*='company-site-button']
 *         [class*='apply-button-container'] button
 *       and `login_naukri`: By.ID 'usernameField', By.ID 'passwordField'.
 *   [B] same repo and commit, file Naukri-Recommended.py, chat-style questionnaire:
 *         drawer          [id*='ChatbotContainer'], .chatbot_Drawer
 *         bot message     .chatbot_ListItem.botItem .msg  (and .chatbot_ListItem .botMsg .msg)
 *         radio           .singleselect-radiobutton-container, .ssrc__radio, .ssrc__label
 *         text answer     .chatbot_SendMessageContainer .textArea[contenteditable='true']
 *                         (also .chatbot_InputContainer ...; the hashed id #userInput__... is
 *                         left out, it looks generated)
 *         send / save     .sendMsg  (the file also tries fuzzier [class*='sendMsg'] fallbacks;
 *                         they are left out here because a fuzzy match could click the wrong box)
 *   [C] npm package naukri-ninja@2.12.33, utils/jobUtils.js: the questionnaire question types are
 *       "Text Box", "Check Box", "Radio Button" and "List Menu". No DOM selectors for check
 *       boxes or list menus are published, so those use plain input[type=checkbox] and <select>.
 *   [U] Unverified: no public source was found for these. They follow common Naukri markup and
 *       the wording in design decision D5; if one is wrong the adapter reports "none" or
 *       "unknown", which the app turns into a hand-off to the user. They are the first to check
 *       against the live page:
 *         #apply-button, #already-applied / .already-applied, "Applied" button text,
 *         "Login to apply" / "Register to apply" buttons (#login-apply-button),
 *         .apply-message / .apply-status-header (success banner), the "successfully applied" text.
 */
export const SELECTORS = Object.freeze({
  // --- job page ---------------------------------------------------------------------------
  /** Wrapper around the apply buttons [A]. Text-only matches below must sit inside it. */
  applyContainer: "[class*='apply-button-container']",
  /** The Naukri apply button [A] ([U] for the id). It must also read "Apply" (applyText). */
  applyButton: "#apply-button, [class*='apply-button-container'] button",
  applyText: /^apply(?: now)?$/i,
  /** "Apply on company site" [A]; also accepted as a link ([U]). */
  companySiteButton: "#company-site-button, button[class*='company-site-button'], a[class*='company-site-button']",
  companySiteText: /apply on company(?:'s)? (?:site|website)/i,
  /** Already-applied badge [U]. */
  appliedMarker: "#already-applied, .already-applied",
  appliedText: /^(?:already )?applied$/i,
  /** Not logged in: a "Login to apply" button [U], or a visible login form [A]. */
  loginButton: "#login-apply-button, #register-apply-button",
  loginText: /^(?:login|log in|register) to apply$/i,
  loginForm: "#usernameField, #passwordField",
  /** Everything that may be one of the buttons above; the adapter looks at nothing else. */
  actionCandidates: "button, a[href], [role='button'], #already-applied, .already-applied",

  // --- success ----------------------------------------------------------------------------
  /** Places where a success message shows [U]. The last chat message of the drawer counts too. */
  confirmation: ".apply-message, .apply-status-header",
  confirmationText: /successfully applied|applied successfully|application (?:has been |was )?(?:submitted|sent|received)/i,

  // --- chat-style questionnaire -------------------------------------------------------------
  drawer: "[id*='ChatbotContainer'], .chatbot_Drawer", // [B]
  botItem: ".chatbot_ListItem.botItem", // [B]
  botMessage: ".msg", // [B]
  radioInput: ".ssrc__radio, input[type='radio']", // [B]
  radioLabel: ".ssrc__label", // [B]
  checkboxInput: "input[type='checkbox']", // [C]
  selectInput: "select", // [C]
  /** A text control inside a question's own bubble. */
  itemTextInput:
    "div.textArea[contenteditable='true'], textarea, input:not([type]), input[type='text'], input[type='number'], input[type='tel'], input[type='email'], input[type='url']",
  /** The shared answer box under the chat, used when the last question has no control of its own [B]. */
  footerTextInput:
    ".chatbot_SendMessageContainer .textArea[contenteditable='true'], .chatbot_InputContainer .textArea[contenteditable='true'], div.textArea[contenteditable='true']",
  sendButton: ".sendMsg", // [B]
});

/** Where the adapter's own pacing comes from: 2 to 8 seconds between in-page steps (design decision D2). */
export const DELAY_MIN_MS = 2000;
export const DELAY_MAX_MS = 8000;

/**
 * @typedef {"text"|"email"|"tel"|"url"|"number"|"date"|"textarea"|"select"|"radio"|"checkbox"|"file"} FieldKind
 * @typedef {object} FieldDescriptor Same shape as FieldDescriptor in src/forms/fields.ts.
 * @property {string} id Safe token ([a-z0-9_-], at most 60 characters), made from the label.
 * @property {string} label
 * @property {FieldKind} kind
 * @property {boolean} required
 * @property {string[]} options
 * @property {string[]} optionTokens
 * @property {string|null} name
 *
 * @typedef {"job"|"questionnaire"|"confirmation"|"login"|"unknown"} PageKind
 * @typedef {"apply"|"company_site"|"applied"|"login"|"none"} ApplyButtonKind
 * @typedef {object} Observation What the app gets after every step (design decision D5).
 * @property {"naukri"} portal
 * @property {string} url
 * @property {PageKind} page
 * @property {ApplyButtonKind} applyButton
 * @property {string|null} companySiteUrl http(s) address of the company-site link, when it has one.
 * @property {FieldDescriptor[]} questions The questions on screen now; empty outside the questionnaire.
 * @property {boolean} confirmed True when the page shows the "successfully applied" message.
 *
 * @typedef {{type: "click_apply"} | {type: "answer", fields: {id: string, value: string}[]} | {type: "submit"} | {type: "stop", reason?: string} | {type: "done"}} PortalAction
 * @typedef {object} ActResult
 * @property {boolean} ok
 * @property {"click_apply"|"answer"|"submit"|"none"} performed What was actually done; "none" when nothing was touched.
 * @property {string} [reason] Why nothing was done (when ok is false).
 * @property {number} [filled] Number of answers entered and read back correctly (answer only).
 * @property {string} [fieldId] The answer that could not be entered (reason "fill_failed" only).
 *
 * @typedef {object} AdapterOptions
 * @property {(minMs: number, maxMs: number) => Promise<void>} [delay] Pause before an in-page step; default sleeps 2-8 s.
 *   There is deliberately no origin option: the shipping entry points always use the built-in allowlist.
 */

// ---------------------------------------------------------------------------------------------
// Ids. This is src/forms/fields.ts's sanitising rule, written again in plain JS because the
// extension has no build step. Keep the two in sync: tests/extension/naukri.test.ts feeds the
// same labels to both and compares the ids.
// ---------------------------------------------------------------------------------------------

const MAX_TOKEN = 60;
const SAFE_TOKEN = /^[a-z0-9_-]+$/;

/**
 * Cuts text down to `[a-z0-9_-]`, at most 60 characters, with no leading or trailing dash.
 * @param {unknown} text
 * @returns {string}
 */
export function toToken(text) {
  return (typeof text === "string" ? text : "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+/, "")
    .slice(0, MAX_TOKEN)
    .replace(/-+$/, "");
}

/**
 * Makes `base` unique among `taken` by adding -2, -3, ... (staying within 60 characters), and
 * records the result in `taken`.
 * @param {Set<string>} taken
 * @param {string} base
 * @returns {string}
 */
export function uniqueToken(taken, base) {
  let candidate = base;
  for (let n = 2; taken.has(candidate); n++) {
    const suffix = "-" + n;
    candidate = base.slice(0, MAX_TOKEN - suffix.length) + suffix;
  }
  taken.add(candidate);
  return candidate;
}

/**
 * The id of a field from its label: a safe token, "field" when the label has no usable text.
 * @param {Set<string>} taken
 * @param {string} label
 * @returns {string}
 */
export function fieldId(taken, label) {
  return uniqueToken(taken, toToken(label) || "field");
}

/**
 * Tokens for the options of a radio group, one per option text ("option" for unusable text).
 * @param {string[]} texts
 * @returns {string[]}
 */
export function optionTokens(texts) {
  const taken = new Set();
  return texts.map((text) => uniqueToken(taken, toToken(text) || "option"));
}

const clean = (/** @type {unknown} */ s) => (typeof s === "string" ? s : "").replace(/\s+/g, " ").trim();

/**
 * Takes the required markers ("*" and "(required)") out of a label, drops a trailing colon, and
 * says whether a marker was there. Same rule as the form extractor.
 * @param {unknown} source
 * @returns {{ text: string, starred: boolean }}
 */
export function parseLabel(source) {
  const raw = clean(source);
  const starred = raw.includes("*") || /\(\s*required\s*\)/i.test(raw);
  const stripped = raw.replace(/\(\s*required\s*\)/gi, " ").replace(/\*/g, " ");
  return { text: clean(stripped).replace(/\s*:$/, ""), starred };
}

/**
 * A random wait in milliseconds, from min to max.
 * @param {number} min
 * @param {number} max
 * @param {() => number} [random]
 * @returns {number}
 */
export function pickDelayMs(min, max, random = Math.random) {
  return Math.round(min + random() * (max - min));
}

/** @type {(minMs: number, maxMs: number) => Promise<void>} */
const sleepRandom = (min, max) => new Promise((resolve) => setTimeout(resolve, pickDelayMs(min, max)));

// ---------------------------------------------------------------------------------------------
// Reading the page
// ---------------------------------------------------------------------------------------------

/** @param {Element} el */
function isVisible(el) {
  return typeof el.checkVisibility !== "function" || el.checkVisibility({ visibilityProperty: true });
}

/**
 * @param {ParentNode} root
 * @param {string} selector
 * @returns {Element[]}
 */
function visibleAll(root, selector) {
  return Array.from(root.querySelectorAll(selector)).filter(isVisible);
}

/** @param {Element} el */
function isDisabled(el) {
  return (
    el.matches(":disabled") ||
    el.getAttribute("aria-disabled") === "true" ||
    /(^|\s)disabled(\s|$)/i.test(el.getAttribute("class") || "")
  );
}

/**
 * Which of the four apply states a button stands for, or null when it is none of them.
 * @param {Element} el
 * @returns {ApplyButtonKind | null}
 */
function classifyButton(el) {
  const text = clean(el.textContent);
  const inContainer = el.closest(SELECTORS.applyContainer) !== null;
  if (el.matches(SELECTORS.appliedMarker) || (inContainer && SELECTORS.appliedText.test(text))) return "applied";
  if (el.matches(SELECTORS.companySiteButton) || SELECTORS.companySiteText.test(text)) return "company_site";
  if (el.matches(SELECTORS.loginButton) || SELECTORS.loginText.test(text)) return "login";
  if (el.matches(SELECTORS.applyButton) && SELECTORS.applyText.test(text) && !isDisabled(el)) return "apply";
  return null;
}

/** First visible element of the chat drawer, or null. @param {Document} document */
function findDrawer(document) {
  return visibleAll(document, SELECTORS.drawer)[0] || null;
}

/**
 * The apply control of the job page: the first one found, in this order of importance.
 * @param {Document} document
 * @returns {{ kind: ApplyButtonKind, element: Element | null }}
 */
function findApplyControl(document) {
  const drawer = findDrawer(document);
  /** @type {Record<string, Element | undefined>} */
  const found = {};
  for (const el of visibleAll(document, SELECTORS.actionCandidates)) {
    if (drawer && drawer.contains(el)) continue;
    const kind = classifyButton(el);
    if (kind !== null && found[kind] === undefined) found[kind] = el;
  }
  if (visibleAll(document, SELECTORS.loginForm).length > 0) {
    return { kind: "login", element: found["login"] || null };
  }
  for (const kind of /** @type {const} */ (["applied", "company_site", "login", "apply"])) {
    const element = found[kind];
    if (element) return { kind, element };
  }
  return { kind: "none", element: null };
}

/**
 * The http(s) address of a company-site control, or null.
 * @param {Element} el
 * @returns {string | null}
 */
function linkOf(el) {
  const anchor = el.matches("a[href]") ? el : el.closest("a[href]") || el.querySelector("a[href]");
  const href = anchor ? anchor.getAttribute("href") : null;
  if (!href) return null;
  try {
    const url = new URL(href, el.ownerDocument.location.href);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

/** @param {Document} document */
function isConfirmed(document) {
  const drawer = findDrawer(document);
  const spots = visibleAll(document, SELECTORS.confirmation);
  if (drawer) {
    const items = drawer.querySelectorAll(SELECTORS.botItem);
    const last = items[items.length - 1];
    if (last) spots.push(last);
  }
  return spots.some((el) => SELECTORS.confirmationText.test(clean(el.textContent)));
}

/**
 * @typedef {object} Question
 * @property {FieldDescriptor} field
 * @property {Element[]} controls The control, or the radios of a group (same order as field.options).
 */

const ID_ATTRIBUTE = "data-ja-id";
const OPTION_ATTRIBUTE = "data-ja-option";

/** @param {Element} el @param {string} id @param {string} [option] */
function mark(el, id, option) {
  el.setAttribute(ID_ATTRIBUTE, id);
  if (option !== undefined) el.setAttribute(OPTION_ATTRIBUTE, option);
}

/**
 * Visible text of the label that belongs to a checkbox or radio.
 * @param {Element} control
 * @returns {{ text: string, label: Element | null }}
 */
function optionLabel(control) {
  /** @type {Element | null} */
  let label = null;
  const labels = /** @type {HTMLInputElement} */ (control).labels;
  if (labels && labels.length > 0) label = labels[0] || null;
  if (!label && control.parentElement) label = control.parentElement.querySelector(SELECTORS.radioLabel);
  if (!label) label = control.closest("label");
  if (label) {
    const copy = /** @type {Element} */ (label.cloneNode(true));
    for (const inner of copy.querySelectorAll("input, select, textarea, button")) inner.remove();
    const text = clean(copy.textContent);
    if (text) return { text, label };
  }
  const sibling = control.nextElementSibling;
  const siblingText = sibling ? clean(sibling.textContent) : "";
  return { text: siblingText || clean(control.getAttribute("aria-label")) || clean(control.getAttribute("value")), label };
}

/** @param {Element} control */
function controlShows(control) {
  return isVisible(control) || (optionLabel(control).label !== null && isVisible(/** @type {Element} */ (optionLabel(control).label)));
}

/**
 * Reads the chat drawer into questions. Writes `data-ja-id` (and `data-ja-option` on radios) on
 * the controls, like the form extractor. Ids come from the question text only.
 * @param {Document} document
 * @returns {Question[]}
 */
function readQuestions(document) {
  const drawer = findDrawer(document);
  if (!drawer) return [];
  for (const el of drawer.querySelectorAll(`[${ID_ATTRIBUTE}], [${OPTION_ATTRIBUTE}]`)) {
    el.removeAttribute(ID_ATTRIBUTE);
    el.removeAttribute(OPTION_ATTRIBUTE);
  }

  const taken = new Set();
  /** @type {Question[]} */
  const questions = [];
  const items = Array.from(drawer.querySelectorAll(SELECTORS.botItem));

  /**
   * @param {Element} item
   * @returns {{ text: string, optional: boolean }}
   */
  const readQuestionText = (item) => {
    const message = item.querySelector(SELECTORS.botMessage);
    const raw = clean(message ? message.textContent : "");
    const optional = /\(\s*optional\s*\)/i.test(raw);
    const parsed = parseLabel(raw.replace(/\(\s*optional\s*\)/gi, " "));
    return { text: parsed.text, optional };
  };

  /**
   * @param {Element} control
   * @param {string} questionText
   * @param {FieldKind} kind
   * @param {{ label?: string, required: boolean, options?: string[], optionTokens?: string[], controls?: Element[] }} extra
   */
  const add = (control, questionText, kind, extra) => {
    const label = extra.label || questionText || clean(control.getAttribute("aria-label")) || clean(control.getAttribute("name"));
    const id = fieldId(taken, label);
    const controls = extra.controls || [control];
    const tokens = extra.optionTokens || [];
    controls.forEach((el, i) => mark(el, id, kind === "radio" ? tokens[i] : undefined));
    questions.push({
      field: {
        id,
        label: label || id,
        kind,
        required: extra.required,
        options: extra.options || [],
        optionTokens: tokens,
        name: control.getAttribute("name"),
      },
      controls,
    });
  };

  /** @returns {number} how many controls the item contributed */
  const readItem = (/** @type {Element} */ item) => {
    const before = questions.length;
    const { text, optional } = readQuestionText(item);

    // Radio group: one field, the options are the radio labels.
    const radios = Array.from(item.querySelectorAll(SELECTORS.radioInput)).filter(controlShows);
    if (radios.length > 0) {
      const usable = radios.map((radio) => ({ radio, text: optionLabel(radio).text })).filter((r) => r.text !== "");
      const tokens = optionTokens(usable.map((r) => r.text));
      const first = radios[0];
      if (first) {
        add(first, text, "radio", {
          required: !optional,
          options: usable.map((r) => r.text),
          optionTokens: tokens,
          controls: usable.map((r) => r.radio),
        });
      }
    }

    // Check boxes: each box is its own field (a yes-or-leave-empty answer).
    const boxes = Array.from(item.querySelectorAll(SELECTORS.checkboxInput)).filter(controlShows);
    for (const box of boxes) {
      const option = optionLabel(box).text;
      const label = boxes.length > 1 && option ? `${text} (${option})` : text || option;
      add(box, text, "checkbox", { label, required: false });
    }

    for (const select of visibleAll(item, SELECTORS.selectInput)) {
      const options = Array.from(/** @type {HTMLSelectElement} */ (select).options)
        .filter((o) => !o.disabled && o.value !== "")
        .map((o) => clean(o.textContent))
        .filter((t) => t !== "");
      add(select, text, "select", { required: !optional, options });
    }

    for (const input of visibleAll(item, SELECTORS.itemTextInput)) {
      add(input, text, textKindOf(input), { required: !optional });
    }
    return questions.length - before;
  };

  for (const item of items) readItem(item);

  // A chat that asks in the shared answer box: the last bubble has no control of its own.
  const last = items[items.length - 1];
  if (last && !last.querySelector(`[${ID_ATTRIBUTE}]`)) {
    const { text, optional } = readQuestionText(last);
    const box = visibleAll(drawer, SELECTORS.footerTextInput).find((el) => !items.some((item) => item.contains(el)));
    if (box && text && !SELECTORS.confirmationText.test(text)) {
      add(box, text, "text", { required: !optional });
    }
  }
  return questions;
}

/** @param {Element} input @returns {FieldKind} */
function textKindOf(input) {
  if (input.tagName === "TEXTAREA") return "textarea";
  const type = (input.getAttribute("type") || "text").toLowerCase();
  return type === "number" || type === "tel" || type === "email" || type === "url" ? type : "text";
}

/**
 * Reads the page and decides what it is. Clicks and types nothing.
 * @param {Document} document
 * @returns {{ observation: Observation, apply: { kind: ApplyButtonKind, element: Element | null }, questions: Question[] }}
 */
function inspect(document) {
  const apply = findApplyControl(document);
  const confirmed = isConfirmed(document);
  const questions = confirmed ? [] : readQuestions(document);
  /** @type {PageKind} */
  let page = "unknown";
  if (confirmed) page = "confirmation";
  else if (questions.length > 0) page = "questionnaire";
  else if (apply.kind === "login") page = "login";
  else if (apply.kind !== "none") page = "job";
  const companySiteUrl = apply.kind === "company_site" && apply.element ? linkOf(apply.element) : null;
  return {
    observation: {
      portal: "naukri",
      url: document.location.href,
      page,
      applyButton: apply.kind,
      companySiteUrl,
      questions: questions.map((q) => q.field),
      confirmed,
    },
    apply,
    questions,
  };
}

/**
 * What the page shows now (design decision D5). Reads only: nothing is clicked or typed.
 * @param {(document: Document) => void} assertOrigin Throws `PortalOriginError` on a page that is not allowed.
 * @param {Document} document
 * @returns {Observation}
 */
function observeWith(assertOrigin, document) {
  assertOrigin(document);
  return inspect(document).observation;
}

// ---------------------------------------------------------------------------------------------
// Acting
// ---------------------------------------------------------------------------------------------

/** @param {string} reason @returns {ActResult} */
const refused = (reason) => ({ ok: false, performed: "none", reason });

const squash = (/** @type {string} */ s) => clean(s).toLowerCase();
const isYes = (/** @type {string} */ s) => /^\s*(?:true|yes)\s*$/i.test(s);
const sameLines = (/** @type {string} */ s) => s.replace(/\r\n?/g, "\n");

/**
 * True when a person could use the element right now: still in the page, shown, and not disabled.
 * Check boxes and radios may hide the input behind a visible label, so the label counts for them.
 * @param {Element} el
 * @param {FieldKind | "button"} kind
 */
function isUsable(el, kind) {
  if (!el.isConnected || isDisabled(el)) return false;
  return kind === "radio" || kind === "checkbox" ? controlShows(el) : isVisible(el);
}

/**
 * The questions as one comparable string: if it changes between two looks, the page changed.
 * @param {Question[]} questions
 */
const signature = (questions) =>
  JSON.stringify(questions.map((q) => [q.field.id, q.field.kind, q.field.label, q.field.required, q.field.options]));

/** @param {Element[]} a @param {Element[]} b */
const sameElements = (a, b) => a.length === b.length && a.every((el, i) => el === b[i]);

/**
 * The control an answer would touch, and whether it can be used.
 * @param {Question} question
 * @param {string} value
 * @returns {Element | null} null when there is nothing to touch or it cannot be used
 */
function targetOf(question, value) {
  const { field, controls } = question;
  if (field.kind === "radio") {
    const index = field.options.findIndex((o) => squash(o) === squash(value));
    const radio = controls[index];
    return radio && isUsable(radio, "radio") ? radio : null;
  }
  const control = controls[0];
  if (!control) return null;
  return isUsable(control, field.kind === "checkbox" ? "checkbox" : "text") ? control : null;
}

/**
 * Sets a value the way typing would, so the page's own handlers see it.
 * @param {Document} document
 * @param {Element} el
 * @param {string} value
 */
function enterText(document, el, value) {
  const win = /** @type {Window & typeof globalThis} */ (document.defaultView);
  /** @type {HTMLElement} */ (el).focus();
  if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value");
    if (setter && setter.set) setter.set.call(el, value);
    else /** @type {HTMLInputElement} */ (el).value = value;
    el.dispatchEvent(new win.Event("input", { bubbles: true }));
    el.dispatchEvent(new win.Event("change", { bubbles: true }));
    return;
  }
  // The chat's answer box is a contenteditable div.
  el.textContent = value;
  el.dispatchEvent(new win.InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
}

/** @param {Element} el True when a radio or check box shows as chosen. */
function isChosen(el) {
  if (el.tagName === "INPUT") return /** @type {HTMLInputElement} */ (el).checked;
  return el.getAttribute("aria-checked") === "true";
}

/**
 * Checks every answer against the questions on screen. Returns the reason to refuse, or the entries.
 * @param {Question[]} questions
 * @param {unknown} fields
 * @returns {{ reason: string } | { entries: { question: Question, value: string }[] }}
 */
function validateAnswers(questions, fields) {
  if (!Array.isArray(fields) || fields.length === 0) return { reason: "invalid_action" };
  /** @type {{ question: Question, value: string }[]} */
  const entries = [];
  const seen = new Set();
  for (const raw of fields) {
    const item = /** @type {{ id?: unknown, value?: unknown }} */ (raw);
    if (!item || typeof item.id !== "string" || typeof item.value !== "string") return { reason: "invalid_action" };
    if (!SAFE_TOKEN.test(item.id) || item.id.length > MAX_TOKEN) return { reason: "unsafe_field_id" };
    if (seen.has(item.id)) return { reason: "duplicate_field" };
    seen.add(item.id);
    const question = questions.find((q) => q.field.id === item.id);
    if (!question) return { reason: "unknown_field" };
    const { kind, options } = question.field;
    if ((kind === "radio" || kind === "select") && !options.some((o) => squash(o) === squash(item.value))) {
      return { reason: "invalid_value" };
    }
    if (kind !== "checkbox" && clean(item.value) === "") return { reason: "invalid_value" };
    // A check box that stays empty is not touched, so it does not have to be usable.
    if ((kind !== "checkbox" || isYes(item.value)) && !targetOf(question, item.value)) {
      return { reason: "control_unavailable" };
    }
    entries.push({ question, value: item.value });
  }
  return { entries };
}

/**
 * Fills one answer into its control, then reads the control back. Never clicks the Save button.
 * @param {Document} document
 * @param {Question} question
 * @param {string} value
 * @returns {boolean} true only when the control now shows the answer
 */
function fillAnswer(document, question, value) {
  const { field, controls } = question;
  const control = controls[0];
  if (!control) return false;
  if (field.kind === "radio") {
    const index = field.options.findIndex((o) => squash(o) === squash(value));
    const radio = controls[index];
    if (!radio) return false;
    // A custom radio can hide its input behind a label; the label is what a person would click.
    const target = isVisible(radio) ? radio : optionLabel(radio).label || radio;
    /** @type {HTMLElement} */ (target).click();
    return isChosen(radio);
  }
  if (field.kind === "checkbox") {
    // Only "yes" ticks the box; any other answer leaves it as it is.
    if (!isYes(value)) return true;
    if (!isChosen(control)) /** @type {HTMLElement} */ (control).click();
    return isChosen(control);
  }
  if (field.kind === "select") {
    const select = /** @type {HTMLSelectElement} */ (control);
    // Same list the question was read from: no disabled options, no empty "Select one" prompt.
    const option = Array.from(select.options).find(
      (o) => !o.disabled && o.value !== "" && squash(o.textContent || "") === squash(value),
    );
    if (!option) return false;
    select.value = option.value;
    const win = /** @type {Window & typeof globalThis} */ (document.defaultView);
    select.dispatchEvent(new win.Event("input", { bubbles: true }));
    select.dispatchEvent(new win.Event("change", { bubbles: true }));
    return select.value === option.value && select.selectedOptions[0] === option;
  }
  enterText(document, control, value);
  const shown = control.tagName === "INPUT" || control.tagName === "TEXTAREA"
    ? /** @type {HTMLInputElement} */ (control).value
    : control.textContent || "";
  return sameLines(shown) === sameLines(value);
}

/** The enabled Save button of the open chat drawer, or undefined. @param {Document} document */
function findSendButton(document) {
  const drawer = findDrawer(document);
  return drawer ? visibleAll(drawer, SELECTORS.sendButton).find((el) => !isDisabled(el)) : undefined;
}

/**
 * Performs exactly one action and says what happened.
 *
 * - `click_apply`: clicks the Naukri apply button, and only when the page is a job page whose
 *   button is the plain "Apply" one (never "Apply on company site", never "Applied", never a login).
 * - `answer`: fills the given answers by field id (all or none up front: any unknown id, unlisted
 *   option or unusable control refuses the whole action before anything is touched). Every answer
 *   is read back; the first one that did not stick stops the action with `fill_failed`. It does
 *   not click Save.
 * - `submit`: clicks the questionnaire's Save button, and only while the questionnaire is open.
 * - `stop` and `done`: nothing to do in the page.
 *
 * A pause of 2-8 s (or whatever `options.delay` does) comes before every click and every answer.
 * After each pause the page is read again; if the target is gone, hidden, disabled or replaced, or
 * the questions or the kind of apply button changed, nothing is done and the reason is `page_changed`.
 * @param {(document: Document) => void} assertOrigin Throws `PortalOriginError` on a page that is not allowed.
 * @param {Document} document
 * @param {unknown} action
 * @param {AdapterOptions} [options]
 * @returns {Promise<ActResult>}
 */
async function actWith(assertOrigin, document, action, options = {}) {
  assertOrigin(document);
  const pause = options.delay || sleepRandom;
  const request = /** @type {{ type?: unknown, fields?: unknown } | null} */ (action);
  if (!request || typeof request !== "object" || typeof request.type !== "string") return refused("invalid_action");

  switch (request.type) {
    case "stop":
    case "done":
      return { ok: true, performed: "none" };

    case "click_apply": {
      const { observation, apply } = inspect(document);
      if (observation.page === "questionnaire") return refused("questionnaire_open");
      if (observation.page === "confirmation") return refused("already_confirmed");
      if (apply.kind !== "apply" || !apply.element) return refused(`apply_button_${apply.kind}`);
      const target = apply.element;
      await pause(DELAY_MIN_MS, DELAY_MAX_MS);
      const now = inspect(document);
      if (
        now.observation.page !== "job" ||
        now.apply.kind !== "apply" ||
        now.apply.element !== target ||
        !isUsable(target, "button")
      ) {
        return refused("page_changed");
      }
      /** @type {HTMLElement} */ (target).click();
      return { ok: true, performed: "click_apply" };
    }

    case "answer": {
      const { questions } = inspect(document);
      if (questions.length === 0) return refused("no_questions");
      const checked = validateAnswers(questions, request.fields);
      if ("reason" in checked) return refused(checked.reason);
      const before = signature(questions);
      let filled = 0;
      /** @param {string} reason @returns {ActResult} */
      const stopped = (reason) => ({ ok: false, performed: filled > 0 ? "answer" : "none", reason, filled });
      for (const { question, value } of checked.entries) {
        await pause(DELAY_MIN_MS, DELAY_MAX_MS);
        const now = inspect(document);
        const current = now.questions.find((q) => q.field.id === question.field.id);
        if (
          now.observation.page !== "questionnaire" ||
          signature(now.questions) !== before ||
          !current ||
          !sameElements(current.controls, question.controls) ||
          !targetOf(current, value)
        ) {
          return stopped("page_changed");
        }
        if (!fillAnswer(document, current, value)) {
          return { ok: false, performed: "answer", reason: "fill_failed", fieldId: question.field.id, filled };
        }
        filled += 1;
      }
      return { ok: true, performed: "answer", filled };
    }

    case "submit": {
      const { questions } = inspect(document);
      if (questions.length === 0) return refused("no_questions");
      const button = findSendButton(document);
      if (!button) return refused("no_submit_button");
      const before = signature(questions);
      await pause(DELAY_MIN_MS, DELAY_MAX_MS);
      const now = inspect(document);
      if (
        now.observation.page !== "questionnaire" ||
        signature(now.questions) !== before ||
        findSendButton(document) !== button ||
        !isUsable(button, "button")
      ) {
        return refused("page_changed");
      }
      /** @type {HTMLElement} */ (button).click();
      return { ok: true, performed: "submit" };
    }

    default:
      return refused("unsupported_action");
  }
}

/**
 * An adapter whose origin rule is `assertOrigin`. Only the shipping entry points below (fixed to
 * the built-in allowlist) and the test-only module build one; the extension never builds its own.
 * @param {(document: Document) => void} assertOrigin
 * @returns {{ observe(document: Document): Observation, act(document: Document, action: unknown, options?: AdapterOptions): Promise<ActResult> }}
 */
export function createNaukriAdapter(assertOrigin) {
  return {
    observe: (document) => observeWith(assertOrigin, document),
    // Only `delay` is passed on: whatever else a caller puts in `options` is dropped here.
    act: (document, action, options) => actWith(assertOrigin, document, action, { delay: options ? options.delay : undefined }),
  };
}

const shipping = createNaukriAdapter((document) => assertAllowedOrigin(document, DEFAULT_ALLOWLIST));

/**
 * What the page shows now (design decision D5). Reads only: nothing is clicked or typed.
 * Throws `PortalOriginError` unless the page is on https://www.naukri.com.
 * @param {Document} document
 * @returns {Observation}
 */
export function observe(document) {
  return shipping.observe(document);
}

/**
 * Performs one action (see `actWith` above for the rules). Throws `PortalOriginError` unless the
 * page is on https://www.naukri.com. Only `options.delay` is read.
 * @param {Document} document
 * @param {unknown} action
 * @param {AdapterOptions} [options]
 * @returns {Promise<ActResult>}
 */
export function act(document, action, options) {
  return shipping.act(document, action, options);
}
