import type { IntakePayload } from "./extract.js";

export const DEFAULT_PORT: number;
export function parsePort(value: unknown): number | undefined;
export function appUrl(port: number, path: string): string;
export interface SendResult {
  ok: boolean;
  jobPath?: string;
  jobId?: number | string;
  error?: string;
  status?: number;
}
export function sendToApp(args: {
  port: unknown;
  token: string;
  payload: IntakePayload;
  fetchImpl: typeof fetch;
  timeoutMs?: number;
}): Promise<SendResult>;
export interface StorageArea {
  get(keys: string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}
export function loadSettings(storage: Pick<StorageArea, "get">): Promise<{ port: number; token: string }>;
export function saveSettings(
  storage: StorageArea,
  settings: { port: unknown; token: unknown },
): Promise<{ ok: boolean; error?: string }>;
