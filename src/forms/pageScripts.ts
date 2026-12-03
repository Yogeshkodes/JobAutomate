/**
 * Scripts that run inside a web page. They are plain JavaScript strings because the project
 * compiles without the DOM type library; each one is a single expression for `frame.evaluate`.
 */

/** Attribute that marks the form chosen by SCAN_SCRIPT, so the caller can build a Locator for it. */
export const FORM_MARK_ATTRIBUTE = "data-jobautomate-form";

export type FrameScan = {
  /** Names of CAPTCHA widgets seen in this frame's DOM. */
  captcha: string[];
  passwordCount: number;
  /** True when a password field looks like a "confirm password" or "new password" field. */
  confirmPassword: boolean;
  title: string;
  /** Visible button texts, used to tell a sign-up page from a sign-in page. */
  buttons: string[];
  /** Score of the best application form in this frame (it is marked), or null if there is none. */
  formRank: number | null;
};

export type ApplyCandidate = {
  /** Position among `a[href], button, [role="button"]`, in document order. */
  index: number;
  text: string;
  /** Absolute href for links, null for buttons. */
  href: string | null;
};

export const APPLY_CANDIDATE_SELECTOR = 'a[href], button, [role="button"]';

export const SCAN_SCRIPT = `(() => {
  const MARK = ${JSON.stringify(FORM_MARK_ATTRIBUTE)};
  for (const el of document.querySelectorAll("[" + MARK + "]")) el.removeAttribute(MARK);

  const isVisible = (el) => (typeof el.checkVisibility === "function" ? el.checkVisibility() : true);
  const inputType = (el) => (el.getAttribute("type") || "text").toLowerCase();
  const NOT_FILLABLE = ["hidden", "submit", "button", "reset", "image", "password"];
  const isPassword = (el) => el.tagName === "INPUT" && inputType(el) === "password" && isVisible(el);
  const isFile = (el) => el.tagName === "INPUT" && inputType(el) === "file";
  const isFillable = (el) => {
    if (el.tagName === "INPUT") {
      const type = inputType(el);
      if (NOT_FILLABLE.includes(type)) return false;
      // File inputs are often hidden behind a styled button, so they count even when invisible.
      return type === "file" || isVisible(el);
    }
    return (el.tagName === "TEXTAREA" || el.tagName === "SELECT") && isVisible(el);
  };

  const CONTROLS = "input, textarea, select";
  const summarise = (root) => {
    const controls = Array.from(root.querySelectorAll(CONTROLS));
    return {
      fillable: controls.filter(isFillable).length,
      hasFile: controls.some(isFile),
      hasPassword: controls.some(isPassword),
    };
  };
  const qualifies = (s) => !s.hasPassword && (s.hasFile || s.fillable >= 3);

  let best = null;
  for (const form of document.querySelectorAll("form")) {
    const s = summarise(form);
    if (!qualifies(s)) continue;
    const rank = (s.hasFile ? 1000 : 0) + s.fillable;
    if (!best || rank > best.rank) best = { el: form, rank };
  }
  if (!best) {
    const loose = Array.from(document.querySelectorAll(CONTROLS)).filter(
      (el) => isFillable(el) && !el.closest("form"),
    );
    if (loose.length >= 3) {
      let root = loose[0].parentElement;
      while (root && !loose.every((el) => root.contains(el))) root = root.parentElement;
      if (root && qualifies(summarise(root))) best = { el: root, rank: loose.length };
    }
  }
  if (best) best.el.setAttribute(MARK, "1");

  const captcha = [];
  const has = (selector) => document.querySelector(selector) !== null;
  if (has('.g-recaptcha, textarea[name="g-recaptcha-response"], iframe[src*="recaptcha" i], iframe[title*="recaptcha" i]')) captcha.push("reCAPTCHA");
  if (has('.h-captcha, textarea[name="h-captcha-response"], iframe[src*="hcaptcha" i], iframe[title*="hcaptcha" i]')) captcha.push("hCaptcha");
  if (has('.cf-turnstile, input[name="cf-turnstile-response"], iframe[src*="challenges.cloudflare.com"], iframe[src*="turnstile" i]')) captcha.push("Turnstile");

  const passwords = Array.from(document.querySelectorAll("input[type=password]")).filter(isVisible);
  const confirmPassword =
    passwords.length >= 2 ||
    passwords.some(
      (el) =>
        el.getAttribute("autocomplete") === "new-password" ||
        /confirm|repeat|retype|verify/i.test(
          [el.name, el.id, el.getAttribute("placeholder"), el.getAttribute("aria-label")].join(" "),
        ),
    );

  const buttons = Array.from(
    document.querySelectorAll('button, input[type=submit], input[type=button], [role="button"]'),
  )
    .filter(isVisible)
    .slice(0, 20)
    .map((el) => (el.tagName === "INPUT" ? el.value : el.innerText || el.getAttribute("aria-label") || "").trim());

  return {
    captcha,
    passwordCount: passwords.length,
    confirmPassword,
    title: document.title,
    buttons,
    formRank: best ? best.rank : null,
  };
})()`;

/**
 * Elements that are clearly navigation: links with an http(s) address, and buttons that are not
 * submit controls. The tool must never submit anything while discovering, so a button is left out
 * when it is explicitly type=submit, belongs to a form (inside it or through the form attribute),
 * or sits in any container (below the page body) that holds fillable fields, which covers
 * framework forms without a form tag.
 */
export const APPLY_CANDIDATES_SCRIPT = `(() => {
  const MARK = ${JSON.stringify(FORM_MARK_ATTRIBUTE)};
  const isVisible = (el) => (typeof el.checkVisibility === "function" ? el.checkVisibility() : true);
  const NOT_FIELDS = ["hidden", "submit", "button", "reset", "image"];
  const isField = (el) =>
    el.tagName !== "INPUT" || !NOT_FIELDS.includes((el.getAttribute("type") || "text").toLowerCase());
  const holdsFields = (root) => Array.from(root.querySelectorAll("input, textarea, select")).some(isField);
  const partOfAForm = (el) => {
    if (el.closest("form") || el.closest("[" + MARK + "]")) return true;
    for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
      if (holdsFields(p)) return true;
    }
    return false;
  };
  const isHttpLink = (el) => typeof el.href === "string" && /^https?:\\/\\//i.test(el.href);
  const isSubmitControl = (el) =>
    (el.getAttribute("type") || "").toLowerCase() === "submit" ||
    el.hasAttribute("form") ||
    Boolean(el.form) ||
    partOfAForm(el);

  return Array.from(document.querySelectorAll(${JSON.stringify(APPLY_CANDIDATE_SELECTOR)}))
    .map((el, index) => {
      const isLink = el.tagName === "A";
      const text = (el.innerText || el.getAttribute("aria-label") || "").trim().replace(/\\s+/g, " ");
      const navigates = isLink ? isHttpLink(el) : !isSubmitControl(el);
      const usable = isVisible(el) && !el.disabled && navigates;
      return usable && text.length > 0 && text.length <= 80
        ? { index, text, href: isLink ? el.href : null }
        : null;
    })
    .filter((candidate) => candidate !== null);
})()`;
