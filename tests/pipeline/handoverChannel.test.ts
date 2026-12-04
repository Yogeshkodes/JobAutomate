import { describe, expect, test } from "vitest";
import type { ApplicationRow, JobRow } from "../../src/db/jobs.js";
import { UNCONFIRMED_SUBMIT } from "../../src/pipeline/applyForm.js";
import { handoverChannel } from "../../src/pipeline/processJob.js";
import { isSecretLabel } from "../../src/pipeline/secretLabel.js";

type Memo = { state: string; reason: string | null };
type PortalMemo = Memo & { url: string };

function job(state: JobRow["state"], channels: { form?: Memo; portal?: PortalMemo }): JobRow {
  return {
    id: 1,
    sourceKind: "text",
    sourceText: "post",
    sourceUrl: null,
    dedupKey: null,
    state,
    reason: null,
    triageJson: null,
    pendingQuestion: null,
    pendingData: JSON.stringify({ kind: "channels", channels }),
    factCheckRounds: 0,
    remindedAt: null,
    origin: "user",
    stateChangedAt: null,
    createdAt: "2026-12-04T00:00:00.000Z",
    updatedAt: "2026-12-04T00:00:00.000Z",
  };
}

const unconfirmedRow: ApplicationRow = {
  id: 1,
  jobId: 1,
  channel: "portal",
  target: "https://www.naukri.com/job-listings-x-1",
  status: "failed",
  payloadJson: JSON.stringify({ outcome: "unconfirmed", submitted: true }),
  error: null,
  createdAt: "2026-12-04T00:00:00.000Z",
};

describe("handoverChannel: the channel that handed the job over", () => {
  test("needs_user: the portal only when the portal waits and the form does not", () => {
    expect(handoverChannel(job("needs_user", { portal: { state: "needs_user", reason: "portal_unknown_page", url: "" } }), [])).toBe("portal");
    expect(
      handoverChannel(
        job("needs_user", { form: { state: "needs_user", reason: "captcha" }, portal: { state: "needs_user", reason: "portal_unknown_page", url: "" } }),
        [],
      ),
    ).toBe("form");
    expect(handoverChannel(job("needs_user", { form: { state: "needs_user", reason: "captcha" } }), [])).toBe("form");
    expect(handoverChannel(job("needs_user", { portal: { state: "ready", reason: "portal_queued", url: "" } }), [])).toBe("form");
  });

  test("failed: the portal when its submit may have gone out, unless the form's unconfirmed submit is the cause", () => {
    const portal = { state: "failed", reason: "unconfirmed_submit", url: "" };
    expect(handoverChannel(job("failed", { portal }), [unconfirmedRow])).toBe("portal");
    expect(handoverChannel(job("failed", { portal }), [])).toBe("form");
    expect(
      handoverChannel(job("failed", { portal, form: { state: "failed", reason: UNCONFIRMED_SUBMIT } }), [unconfirmedRow]),
    ).toBe("form");
  });
});

describe("isSecretLabel: the one rule for answers that are never shown or sent", () => {
  test.each(["Password", "Naukri Password", "your PASSCODE", "Account passphrase", "passwords"])("%s is secret", (label) => {
    expect(isSecretLabel(label)).toBe(true);
  });

  test.each(["Notice period", "Current CTC", "Pass percentage", ""])("%s is not secret", (label) => {
    expect(isSecretLabel(label)).toBe(false);
  });

  test("repeated calls give the same answer (no sticky regex state)", () => {
    for (let i = 0; i < 4; i++) expect(isSecretLabel("Password")).toBe(true);
  });
});
