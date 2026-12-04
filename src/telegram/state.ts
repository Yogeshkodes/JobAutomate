import { z } from "zod";
import type { Paths } from "../config/paths.js";
import { writeJsonFile } from "../config/json-file.js";
import { getPairingCode, rotatePairingCode } from "./pairing.js";
import { readTelegramStateFile } from "./stateFile.js";

/**
 * File-backed Telegram state in data/telegram-state.json:
 *
 *   {
 *     "botId": "123456789",                           // the bot the offset and message ids belong to (never the token)
 *     "offset": 150,                                  // next getUpdates offset (0 = none yet)
 *     "lastUpdateAt": "2026-12-04T10:00:00.000Z",      // when the last update arrived (or the offset was last reset)
 *     "pairingCode": "K7M2QX9R",                      // owned by pairing.ts, carried over untouched
 *     "messageToJob": { "10": { "jobId": 3, "kind": "question" } },
 *     "pendingDeliveries": [7, 9],                    // jobs whose question/hand-off failed to send
 *     "notified": { "3": "q:9f2c..." }                // what the notifier last told the chat about a job
 *   }
 *
 * Every call reads the file, and every change is a read-modify-write that goes through
 * `writeJsonFile` (atomic). All access is synchronous, so two changes cannot interleave inside the
 * one app process. Unknown fields (including `pairingCode`) are preserved on every write. A corrupt
 * file is moved aside and replaced by a fresh state (see stateFile.ts).
 */

export const MAX_REMEMBERED_MESSAGES = 500;
/** How many jobs the notifier remembers its last message for. */
export const MAX_NOTIFIED_JOBS = 500;

export type MessageKind = "question" | "handoff" | "summary";
export type MessageRef = {
  jobId: number;
  kind: MessageKind;
  /** Short hash of the question a "question" message asked, so a late reply can be matched to it. */
  questionHash?: string;
  /** Random per message; inline buttons carry it, so a button from another message cannot act. */
  nonce?: string;
};

/**
 * The public id of the bot a token belongs to: the part before the ':'. It is not a secret. A token
 * that does not look like `<id>:<secret>` gives "unknown", so the secret part is never returned.
 */
export function botIdOfToken(token: string): string {
  const id = token.split(":", 2)[0] ?? "";
  return token.includes(":") && /^[A-Za-z0-9]{1,20}$/.test(id) ? id : "unknown";
}

const StateSchema = z.looseObject({
  botId: z.string().optional(),
  offset: z.number().int().min(0).optional(),
  lastUpdateAt: z.string().optional(),
  messageToJob: z
    .record(
      z.string(),
      z.object({
        jobId: z.number().int(),
        kind: z.enum(["question", "handoff", "summary"]),
        questionHash: z.string().optional(),
        nonce: z.string().optional(),
      }),
    )
    .optional(),
  pendingDeliveries: z.array(z.number().int()).optional(),
  notified: z.record(z.string(), z.string()).optional(),
});

type StateFile = z.infer<typeof StateSchema>;

export type TelegramState = {
  /**
   * Records which bot is about to poll. When the stored bot id is a different one, the offset and
   * everything tied to the old bot's messages (message links, pending deliveries, notified keys) are
   * forgotten, because update ids and message ids are per bot: an old, higher offset would make a new
   * bot's updates look already confirmed. Returns true when it reset. The pairing code stays.
   * A state with no stored bot id (written before this field existed) is adopted as it is.
   */
  adoptBot(botId: string): boolean;
  getOffset(): number;
  /** When the stored offset last moved (ISO time), or undefined for a state that never recorded it. */
  getLastUpdateAt(): string | undefined;
  /**
   * Moves the offset forward and records `at` (default: now) as the time of the last update. A lower or
   * equal offset is ignored, so a slow old loop cannot roll back a newer one.
   */
  setOffset(offset: number, at?: Date): void;
  /**
   * Explicitly sets the offset back to 0 (the only way down) and records `at` as the time, so the reset
   * happens once. Telegram picks a random next update id after a week without updates, which can be
   * lower than the stored offset; polling with offset 0 returns every update it has not confirmed yet.
   */
  resetOffset(at?: Date): void;
  /** Remembers that a Telegram message belongs to a job; keeps only the newest 500 messages. */
  rememberMessage(messageId: number, ref: MessageRef): void;
  lookupMessage(messageId: number): MessageRef | undefined;
  /** True when any remembered message belongs to the job (Telegram has heard of it). */
  jobHasMessages(jobId: number): boolean;
  /** Drops every remembered message of one job. */
  forgetJobMessages(jobId: number): void;
  /**
   * Forgets every message link, pending delivery and notified key. Used when the chat is unpaired or
   * a new chat is bound: those point at messages in the old chat. The offset and pairing code stay.
   */
  clearChatLinks(): void;
  addPendingDelivery(jobId: number): void;
  removePendingDelivery(jobId: number): void;
  listPendingDeliveries(): number[];
  /** The key of what the notifier last sent about a job (question, hand-off or outcome), if any. */
  getNotified(jobId: number): string | undefined;
  /** Stores that key (null forgets it); keeps only the newest 500 jobs. */
  setNotified(jobId: number, key: string | null): void;
  getPairingCode(): string;
  rotatePairingCode(): string;
};

export function createTelegramState(p: Paths): TelegramState {
  const read = (): StateFile => readTelegramStateFile(p, StateSchema) ?? {};
  const write = (state: StateFile): void => writeJsonFile(p.telegramStateFile, state);

  return {
    adoptBot(botId) {
      const state = read();
      if (state.botId === botId) return false;
      if (state.botId === undefined) {
        write({ ...state, botId });
        return false;
      }
      const {
        offset: _offset,
        lastUpdateAt: _lastUpdateAt,
        messageToJob: _links,
        pendingDeliveries: _pending,
        notified: _notified,
        ...rest
      } = state;
      write({ ...rest, botId });
      return true;
    },

    getOffset: () => read().offset ?? 0,

    getLastUpdateAt: () => read().lastUpdateAt,

    setOffset(offset, at = new Date()) {
      if (!Number.isInteger(offset) || offset < 0) throw new Error("The Telegram offset must be a non-negative integer");
      // Never lower the stored offset: a slow old loop must not roll back what a newer one saved.
      const state = read();
      if (offset <= (state.offset ?? 0)) return;
      write({ ...state, offset, lastUpdateAt: at.toISOString() });
    },

    resetOffset(at = new Date()) {
      write({ ...read(), offset: 0, lastUpdateAt: at.toISOString() });
    },

    rememberMessage(messageId, ref) {
      const state = read();
      const map = { ...state.messageToJob, [String(messageId)]: ref };
      // Message ids only grow inside one chat, so the highest ids are the newest messages.
      const keep = Object.keys(map)
        .map(Number)
        .sort((a, b) => b - a)
        .slice(0, MAX_REMEMBERED_MESSAGES);
      const pruned: Record<string, MessageRef> = {};
      for (const id of keep.sort((a, b) => a - b)) pruned[String(id)] = map[String(id)] as MessageRef;
      write({ ...state, messageToJob: pruned });
    },

    lookupMessage: (messageId) => read().messageToJob?.[String(messageId)],

    jobHasMessages: (jobId) => Object.values(read().messageToJob ?? {}).some((ref) => ref.jobId === jobId),

    forgetJobMessages(jobId) {
      const state = read();
      if (state.messageToJob === undefined) return;
      const kept = Object.fromEntries(Object.entries(state.messageToJob).filter(([, ref]) => ref.jobId !== jobId));
      write({ ...state, messageToJob: kept });
    },

    clearChatLinks() {
      const state = read();
      if (state.messageToJob === undefined && state.pendingDeliveries === undefined && state.notified === undefined) return;
      const { messageToJob: _links, pendingDeliveries: _pending, notified: _notified, ...rest } = state;
      write(rest);
    },

    addPendingDelivery(jobId) {
      const state = read();
      const list = state.pendingDeliveries ?? [];
      if (list.includes(jobId)) return;
      write({ ...state, pendingDeliveries: [...list, jobId] });
    },

    removePendingDelivery(jobId) {
      const state = read();
      const list = state.pendingDeliveries ?? [];
      if (!list.includes(jobId)) return;
      write({ ...state, pendingDeliveries: list.filter((id) => id !== jobId) });
    },

    listPendingDeliveries: () => read().pendingDeliveries ?? [],

    getNotified: (jobId) => read().notified?.[String(jobId)],

    setNotified(jobId, key) {
      const state = read();
      const current = state.notified ?? {};
      if (key === null) {
        if (!Object.hasOwn(current, String(jobId))) return;
        const { [String(jobId)]: _gone, ...rest } = current;
        write({ ...state, notified: rest });
        return;
      }
      const map = { ...current, [String(jobId)]: key };
      // Job ids only grow, so the lowest ids are the oldest jobs.
      const keep = Object.keys(map)
        .map(Number)
        .sort((a, b) => b - a)
        .slice(0, MAX_NOTIFIED_JOBS);
      const pruned: Record<string, string> = {};
      for (const id of keep.sort((a, b) => a - b)) pruned[String(id)] = map[String(id)] as string;
      write({ ...state, notified: pruned });
    },

    getPairingCode: () => getPairingCode(p),
    rotatePairingCode: () => rotatePairingCode(p),
  };
}
