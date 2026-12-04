import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { resolvePaths, type Paths } from "../../src/config/paths.js";
import { getPairingCode } from "../../src/telegram/pairing.js";
import { createTelegramState } from "../../src/telegram/state.js";

let tmp: string;
let p: Paths;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-tgstate-"));
  p = resolvePaths(tmp);
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const onDisk = (): Record<string, unknown> => JSON.parse(fs.readFileSync(p.telegramStateFile, "utf8"));

describe("TelegramState", () => {
  test("a fresh store starts empty and does not create the file just by reading", () => {
    const s = createTelegramState(p);
    expect(s.getOffset()).toBe(0);
    expect(s.lookupMessage(1)).toBeUndefined();
    expect(s.listPendingDeliveries()).toEqual([]);
    expect(fs.existsSync(p.telegramStateFile)).toBe(false);
  });

  test("offset, message map and pending deliveries survive a new store instance", () => {
    const a = createTelegramState(p);
    a.setOffset(150);
    a.rememberMessage(10, { jobId: 3, kind: "question" });
    a.rememberMessage(11, { jobId: 4, kind: "handoff" });
    a.rememberMessage(12, { jobId: 3, kind: "summary" });
    a.addPendingDelivery(7);
    a.addPendingDelivery(9);

    const b = createTelegramState(p);
    expect(b.getOffset()).toBe(150);
    expect(b.lookupMessage(10)).toEqual({ jobId: 3, kind: "question" });
    expect(b.lookupMessage(11)).toEqual({ jobId: 4, kind: "handoff" });
    expect(b.lookupMessage(12)).toEqual({ jobId: 3, kind: "summary" });
    expect(b.lookupMessage(13)).toBeUndefined();
    expect(b.listPendingDeliveries()).toEqual([7, 9]);
  });

  test("the file uses the documented field names", () => {
    const s = createTelegramState(p);
    s.setOffset(5);
    s.rememberMessage(1, { jobId: 2, kind: "question" });
    s.addPendingDelivery(2);
    expect(onDisk()).toEqual({
      offset: 5,
      messageToJob: { "1": { jobId: 2, kind: "question" } },
      pendingDeliveries: [2],
    });
  });

  test("messageToJob is pruned to the newest 500 messages", () => {
    const s = createTelegramState(p);
    for (let id = 1; id <= 520; id++) s.rememberMessage(id, { jobId: id, kind: "question" });
    const map = onDisk()["messageToJob"] as Record<string, unknown>;
    expect(Object.keys(map)).toHaveLength(500);
    expect(s.lookupMessage(20)).toBeUndefined();
    expect(s.lookupMessage(21)).toEqual({ jobId: 21, kind: "question" });
    expect(s.lookupMessage(520)).toEqual({ jobId: 520, kind: "question" });
  });

  test("remembering a message id again replaces its entry", () => {
    const s = createTelegramState(p);
    s.rememberMessage(1, { jobId: 1, kind: "question" });
    s.rememberMessage(1, { jobId: 2, kind: "summary" });
    expect(s.lookupMessage(1)).toEqual({ jobId: 2, kind: "summary" });
  });

  test("pending deliveries have no duplicates and can be removed", () => {
    const s = createTelegramState(p);
    s.addPendingDelivery(7);
    s.addPendingDelivery(7);
    s.addPendingDelivery(8);
    expect(s.listPendingDeliveries()).toEqual([7, 8]);
    s.removePendingDelivery(7);
    s.removePendingDelivery(99);
    expect(s.listPendingDeliveries()).toEqual([8]);
  });

  test("forgetJobMessages drops every message of one job", () => {
    const s = createTelegramState(p);
    s.rememberMessage(1, { jobId: 5, kind: "question" });
    s.rememberMessage(2, { jobId: 6, kind: "question" });
    s.rememberMessage(3, { jobId: 5, kind: "summary" });
    s.forgetJobMessages(5);
    expect(s.lookupMessage(1)).toBeUndefined();
    expect(s.lookupMessage(3)).toBeUndefined();
    expect(s.lookupMessage(2)).toEqual({ jobId: 6, kind: "question" });
  });

  test("clearChatLinks forgets every message link and pending delivery but keeps the offset and pairing code", () => {
    const s = createTelegramState(p);
    const code = getPairingCode(p);
    s.setOffset(77);
    s.rememberMessage(1, { jobId: 5, kind: "question" });
    s.rememberMessage(2, { jobId: 6, kind: "handoff" });
    s.addPendingDelivery(5);
    s.clearChatLinks();
    expect(s.lookupMessage(1)).toBeUndefined();
    expect(s.lookupMessage(2)).toBeUndefined();
    expect(s.listPendingDeliveries()).toEqual([]);
    expect(s.getOffset()).toBe(77);
    expect(s.getPairingCode()).toBe(code);
    expect(createTelegramState(p).lookupMessage(1)).toBeUndefined();
  });

  test("clearChatLinks on a fresh store does not create the file", () => {
    createTelegramState(p).clearChatLinks();
    expect(fs.existsSync(p.telegramStateFile)).toBe(false);
  });

  test("setOffset rejects values that are not non-negative integers", () => {
    const s = createTelegramState(p);
    expect(() => s.setOffset(-1)).toThrow();
    expect(() => s.setOffset(1.5)).toThrow();
    expect(() => s.setOffset(Number.NaN)).toThrow();
  });

  test("setOffset never lowers the stored offset (a slow old loop cannot roll it back)", () => {
    const s = createTelegramState(p);
    s.setOffset(5);
    s.setOffset(3);
    expect(s.getOffset()).toBe(5);
    expect(createTelegramState(p).getOffset()).toBe(5);
    s.setOffset(5);
    expect(s.getOffset()).toBe(5);
    s.setOffset(9);
    expect(s.getOffset()).toBe(9);
  });

  test("a corrupt file throws an error that names the file but not its contents", () => {
    fs.writeFileSync(p.telegramStateFile, JSON.stringify({ offset: "SECRET-value" }));
    const s = createTelegramState(p);
    expect(() => s.getOffset()).toThrow(/telegram-state\.json/);
    expect(() => s.getOffset()).not.toThrow(/SECRET-value/);
  });

  test("leaves no temp file behind", () => {
    const s = createTelegramState(p);
    s.setOffset(1);
    expect(fs.readdirSync(p.dataDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});

describe("sharing the file with the pairing code", () => {
  test("state writes keep the pairing code and pairing writes keep the state", () => {
    const s = createTelegramState(p);
    const code = getPairingCode(p);
    s.setOffset(42);
    s.rememberMessage(1, { jobId: 1, kind: "question" });
    expect(getPairingCode(p)).toBe(code);
    expect(onDisk()["pairingCode"]).toBe(code);

    const rotated = s.rotatePairingCode();
    expect(rotated).not.toBe(code);
    expect(s.getPairingCode()).toBe(rotated);
    expect(s.getOffset()).toBe(42);
    expect(s.lookupMessage(1)).toEqual({ jobId: 1, kind: "question" });
  });

  test("the store reads a pairing code written before the store existed", () => {
    const code = getPairingCode(p);
    expect(createTelegramState(p).getPairingCode()).toBe(code);
  });
});

describe("TelegramState additions for the notifier", () => {
  test("a message ref keeps its button nonce and question hash", () => {
    const a = createTelegramState(p);
    a.rememberMessage(20, { jobId: 3, kind: "question", questionHash: "abc123", nonce: "n0nce" });
    a.rememberMessage(21, { jobId: 4, kind: "handoff", nonce: "other" });
    const b = createTelegramState(p);
    expect(b.lookupMessage(20)).toEqual({ jobId: 3, kind: "question", questionHash: "abc123", nonce: "n0nce" });
    expect(b.lookupMessage(21)).toEqual({ jobId: 4, kind: "handoff", nonce: "other" });
  });

  test("jobHasMessages says whether any remembered message belongs to a job", () => {
    const s = createTelegramState(p);
    expect(s.jobHasMessages(3)).toBe(false);
    s.rememberMessage(10, { jobId: 3, kind: "summary" });
    expect(s.jobHasMessages(3)).toBe(true);
    expect(s.jobHasMessages(4)).toBe(false);
  });

  test("the last-notified key per job can be set, replaced and cleared", () => {
    const a = createTelegramState(p);
    expect(a.getNotified(5)).toBeUndefined();
    a.setNotified(5, "q:1");
    a.setNotified(6, "h:captcha");
    a.setNotified(5, "q:2");
    const b = createTelegramState(p);
    expect(b.getNotified(5)).toBe("q:2");
    expect(b.getNotified(6)).toBe("h:captcha");
    b.setNotified(5, null);
    expect(b.getNotified(5)).toBeUndefined();
    expect(onDisk()["notified"]).toEqual({ "6": "h:captcha" });
  });

  test("the notified map keeps only the newest 500 jobs", () => {
    const s = createTelegramState(p);
    for (let id = 1; id <= 505; id++) s.setNotified(id, `k${id}`);
    expect(s.getNotified(5)).toBeUndefined();
    expect(s.getNotified(6)).toBe("k6");
    expect(s.getNotified(505)).toBe("k505");
  });

  test("clearChatLinks also forgets what was notified, so a newly paired chat is asked again", () => {
    const s = createTelegramState(p);
    s.setNotified(5, "q:1");
    s.clearChatLinks();
    expect(s.getNotified(5)).toBeUndefined();
  });
});
