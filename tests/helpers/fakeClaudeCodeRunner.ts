import type { ClaudeCodeRunner } from "../../src/ai/claudeCode/run.js";

/** The runner members a fake runner does not use: no login gate and nothing to kill. */
export const LOGIN_GATE_OFF: Pick<ClaudeCodeRunner, "killNow" | "loginCheckToken" | "setLoginChecked" | "setLoginCheck" | "invalidateLogin"> = {
  killNow: () => {},
  loginCheckToken: () => 0,
  setLoginChecked: () => {},
  setLoginCheck: () => {},
  invalidateLogin: () => {},
};
