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

export class ClaudeCodeNotLoggedInError extends Error {
  constructor() {
    super("Claude Code is not logged in on this computer. Run `claude` once and log in.");
    this.name = "ClaudeCodeNotLoggedInError";
  }
}

export class ClaudeCodeNotFoundError extends Error {
  constructor() {
    super("Claude Code was not found. Install it, or set its path on the setup page.");
    this.name = "ClaudeCodeNotFoundError";
  }
}

export type ClaudeCodeErrorCategory = "timeout" | "crash" | "bad-output" | "closed";

/** Timeout, crash or unusable output. The message names the category only, never prompt or output text. */
export class ClaudeCodeError extends Error {
  readonly category: ClaudeCodeErrorCategory;

  constructor(category: ClaudeCodeErrorCategory) {
    super(`Claude Code failed: ${category}`);
    this.name = "ClaudeCodeError";
    this.category = category;
  }
}
