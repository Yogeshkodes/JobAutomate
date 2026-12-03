import { z } from "zod";
import type { Paths } from "../config/paths.js";
import { readJsonFile, writeJsonFile } from "../config/json-file.js";
import { getPairingCode, rotatePairingCode } from "./pairing.js";

/**
 * File-backed Telegram state in data/telegram-state.json:
 *
 *   {
 *     "offset": 150,                                  // next getUpdates offset (0 = none yet)
 *     "pairingCode": "K7M2QX9R",                      // owned by pairing.ts, carried over untouched
 *     "messageToJob": { "10": { "jobId": 3, "kind": "question" } },
 *     "pendingDeliveries": [7, 9]                     // jobs whose question/hand-off failed to send
 *   }
 *
 * Every call reads the file, and every change is a read-modify-write that goes through
 * `writeJsonFile` (atomic). All access is synchronous, so two changes cannot interleave inside the
 * one app process. Unknown fields (including `pairingCode`) are preserved on every write.
 */

export const MAX_REMEMBERED_MESSAGES = 500;

export type MessageKind = "question" | "handoff" | "summary";
export type MessageRef = { jobId: number; kind: MessageKind };

const StateSchema = z.looseObject({
  offset: z.number().int().min(0).optional(),
  messageToJob: z
    .record(
      z.string(),
      z.object({ jobId: z.number().int(), kind: z.enum(["question", "handoff", "summary"]) }),
    )
    .optional(),
  pendingDeliveries: z.array(z.number().int()).optional(),
});

type StateFile = z.infer<typeof StateSchema>;

export type TelegramState = {
  getOffset(): number;
  setOffset(offset: number): void;
  /** Remembers that a Telegram message belongs to a job; keeps only the newest 500 messages. */
  rememberMessage(messageId: number, ref: MessageRef): void;
  lookupMessage(messageId: number): MessageRef | undefined;
  /** Drops every remembered message of one job. */
  forgetJobMessages(jobId: number): void;
  /**
   * Forgets every message link and pending delivery. Used when the chat is unpaired or a new chat is
   * bound: those links point at messages in the old chat. The offset and pairing code stay.
   */
  clearChatLinks(): void;
  addPendingDelivery(jobId: number): void;
  removePendingDelivery(jobId: number): void;
  listPendingDeliveries(): number[];
  getPairingCode(): string;
  rotatePairingCode(): string;
};

export function createTelegramState(p: Paths): TelegramState {
  const read = (): StateFile => readJsonFile(p.telegramStateFile, StateSchema) ?? {};
  const write = (state: StateFile): void => writeJsonFile(p.telegramStateFile, state);

  return {
    getOffset: () => read().offset ?? 0,

    setOffset(offset) {
      if (!Number.isInteger(offset) || offset < 0) throw new Error("The Telegram offset must be a non-negative integer");
      write({ ...read(), offset });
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

    forgetJobMessages(jobId) {
      const state = read();
      if (state.messageToJob === undefined) return;
      const kept = Object.fromEntries(Object.entries(state.messageToJob).filter(([, ref]) => ref.jobId !== jobId));
      write({ ...state, messageToJob: kept });
    },

    clearChatLinks() {
      const state = read();
      if (state.messageToJob === undefined && state.pendingDeliveries === undefined) return;
      const { messageToJob: _links, pendingDeliveries: _pending, ...rest } = state;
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

    getPairingCode: () => getPairingCode(p),
    rotatePairingCode: () => rotatePairingCode(p),
  };
}
