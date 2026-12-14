export function localHhMm(date: Date): string {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export class SubscriptionLimitError extends Error {
  readonly resetAt: Date;

  constructor(resetAt: Date) {
    super(`Claude subscription limit reached. Retry after about ${localHhMm(resetAt)}.`);
    this.name = "SubscriptionLimitError";
    this.resetAt = resetAt;
  }
}

/** Shown when a saved subscription token is refused (expired or revoked). `position` counts from 1. */
export function tokenRefusedMessage(position: number): string {
  return `Claude subscription token ${position} was refused. Make a new one with \`claude setup-token\` and save it on the setup page.`;
}

export class ClaudeCodeNotLoggedInError extends Error {
  constructor(message = "Claude Code is not logged in on this computer. Run `claude` once and log in.") {
    super(message);
    this.name = "ClaudeCodeNotLoggedInError";
  }
}

export class ClaudeCodeNotFoundError extends Error {
  constructor() {
    super("Claude Code was not found. Install it, or set its path on the setup page.");
    this.name = "ClaudeCodeNotFoundError";
  }
}

export const LOGIN_TYPE_MESSAGE =
  "Claude Code on this computer is logged in with an API key, not a subscription. Log in with your Claude account, or choose API keys on the setup page.";

/** Subscription calls are refused because the last check found an API-key login (it would spend API money). */
export class ClaudeCodeLoginTypeError extends Error {
  constructor(message: string = LOGIN_TYPE_MESSAGE) {
    super(message);
    this.name = "ClaudeCodeLoginTypeError";
  }
}

/**
 * "model": the CLI did not accept the model id. "login-unchecked": the check of how Claude Code is logged in
 * could not finish, so the call was not started (it might have been paid with an API key). "settings": the
 * Claude Code command could not be read from the settings (for example a hand-edited settings.json broke).
 */
export type ClaudeCodeErrorCategory =
  | "timeout"
  | "crash"
  | "bad-output"
  | "closed"
  | "model"
  | "login-unchecked"
  | "settings";

/** Timeout, crash or unusable output. The message names the category only, never prompt or output text. */
export class ClaudeCodeError extends Error {
  readonly category: ClaudeCodeErrorCategory;

  constructor(category: ClaudeCodeErrorCategory) {
    super(`Claude Code failed: ${category}`);
    this.name = "ClaudeCodeError";
    this.category = category;
  }
}
