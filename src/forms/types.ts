import type { Frame, Locator } from "playwright";

/** An application form found on a page. `frame` is the main frame or the iframe that holds it. */
export type FormHandle = {
  frame: Frame;
  form: Locator;
  /** Address of the page that shows the form (not of the iframe). */
  url: string;
};

/** Something that stops the tool from filling a form by itself. */
export type Blocker = {
  kind: "captcha" | "login" | "register" | "not_found" | "linkedin";
  url: string;
  detail: string;
};
