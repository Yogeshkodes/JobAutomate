import type { Frame, Locator } from "playwright";

/** An application form found on a page. `frame` is the main frame or the iframe that holds it. */
export type FormHandle = {
  frame: Frame;
  form: Locator;
  /** Address of the page that shows the form (not of the iframe). */
  url: string;
};

/** How filling and (maybe) submitting a form ended. */
export type FormOutcome = {
  kind: "submitted" | "practiced" | "validation_error" | "unconfirmed" | "error";
  /**
   * Full-page screenshot of the form. After a real submit attempt it is the "-after" screenshot
   * taken once the site answered (the one taken before the click sits next to it).
   */
  screenshotPath: string;
  /** Plain-English note for the job page. Never holds secrets or answers typed into the form. */
  detail: string;
};

/** Something that stops the tool from filling a form by itself. */
export type Blocker = {
  kind: "captcha" | "login" | "register" | "not_found" | "linkedin";
  url: string;
  detail: string;
};
