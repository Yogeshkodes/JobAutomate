import type { StorageArea } from "./send.js";

export const RUNNER_ENABLED_KEY: string;
export const ACTIVE_TASK_KEY: string;
export const POLL_ALARM: string;
export const POLL_PERIOD_MINUTES: number;

export type PortalTaskMode = "practice" | "assisted" | "auto";
export interface NextTask {
  taskId: number;
  leaseId: string;
  url: string;
  mode: PortalTaskMode;
  step: string;
}

export interface FieldDescriptor {
  id: string;
  label: string;
  kind: string;
  required: boolean;
  options: string[];
  optionTokens: string[];
  name: string | null;
}

/** The observation shape the app accepts (src/portal/protocol.ts). */
export type ProtocolObservation =
  | { kind: "apply_button"; button: "apply" | "company_site" | "applied"; companyUrl?: string }
  | { kind: "questions"; questions: FieldDescriptor[] }
  | { kind: "confirmation"; byUser?: boolean }
  | { kind: "login" }
  | { kind: "unknown"; note?: string };

export type ProtocolAction =
  | { type: "click_apply" }
  | { type: "answer"; fields: { id: string; value: string }[]; awaitUser?: boolean }
  | { type: "submit" }
  | { type: "stop"; reason: string }
  | { type: "done" };

/** What the page-side bridge returns: a value, or the name and message of what it threw. */
export type BridgeResult =
  | { ok: true; value: unknown }
  | { ok: false; error: { name: string; message: string } };

export function loadRunnerEnabled(storage: Pick<StorageArea, "get">): Promise<boolean>;
export function saveRunnerEnabled(storage: Pick<StorageArea, "set">, enabled: boolean): Promise<void>;
export function parseNextTask(body: unknown): NextTask | null;
export function parseAction(body: unknown): ProtocolAction | null;
export function toObservation(raw: unknown, mode: PortalTaskMode): ProtocolObservation;
export function failureObservation(reason: string): { kind: "unknown"; note: string };

export interface RunnerTabs {
  create(properties: { url: string; active: boolean }): Promise<{ id?: number }>;
  get(tabId: number): Promise<{ url?: string; status?: string }>;
  remove(tabId: number): Promise<void>;
  onUpdated: {
    addListener(listener: (tabId: number, changeInfo: { status?: string }) => void): void;
    removeListener(listener: (tabId: number, changeInfo: { status?: string }) => void): void;
  };
}

export interface RunnerDeps {
  storage: StorageArea;
  tabs: RunnerTabs;
  /** Makes the adapter available in the tab (idempotent). */
  inject(tabId: number): Promise<void>;
  /** Runs one adapter call in the tab and returns what the page-side bridge answered. */
  call(tabId: number, name: "observe" | "act", action: unknown, expectedOrigin: string): Promise<BridgeResult | undefined>;
  fetchImpl: typeof fetch;
  sleep?(ms: number): Promise<void>;
  now?(): number;
  /** Called every `keepAliveMs` while a task runs (an extension API call keeps the service worker awake). */
  keepAlive?(): void | Promise<void>;
  keepAliveMs?: number;
  loadTimeoutMs?: number;
  settleMs?: number;
  waitMs?: number;
  maxTaskMs?: number;
  maxActions?: number;
  requestTimeoutMs?: number;
}

export type PollResult = string;

export interface PortalRunner {
  /** One poll: asks the app for a task and, if it gets one, runs it to the end. */
  poll(): Promise<PollResult>;
  isBusy(): boolean;
}

export function createPortalRunner(deps: RunnerDeps): PortalRunner;
