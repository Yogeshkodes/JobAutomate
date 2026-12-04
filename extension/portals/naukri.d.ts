export type FieldKind =
  | "text"
  | "email"
  | "tel"
  | "url"
  | "number"
  | "date"
  | "textarea"
  | "select"
  | "radio"
  | "checkbox"
  | "file";
/** Same shape as FieldDescriptor in src/forms/fields.ts. */
export interface FieldDescriptor {
  id: string;
  label: string;
  kind: FieldKind;
  required: boolean;
  options: string[];
  optionTokens: string[];
  name: string | null;
}
export type PageKind = "job" | "questionnaire" | "confirmation" | "login" | "unknown";
export type ApplyButtonKind = "apply" | "company_site" | "applied" | "login" | "none";
export interface Observation {
  portal: "naukri";
  url: string;
  page: PageKind;
  applyButton: ApplyButtonKind;
  companySiteUrl: string | null;
  questions: FieldDescriptor[];
  confirmed: boolean;
}
export type PortalAction =
  | { type: "click_apply" }
  | { type: "answer"; fields: { id: string; value: string }[] }
  | { type: "submit" }
  | { type: "stop"; reason?: string }
  | { type: "done" };
export interface ActResult {
  ok: boolean;
  performed: "click_apply" | "answer" | "submit" | "none";
  reason?: string;
  filled?: number;
  fieldId?: string;
}
export interface AdapterOptions {
  delay?: (minMs: number, maxMs: number) => Promise<void>;
}
export const SELECTORS: Readonly<Record<string, string | RegExp>>;
export const DELAY_MIN_MS: number;
export const DELAY_MAX_MS: number;
export function toToken(text: unknown): string;
export function uniqueToken(taken: Set<string>, base: string): string;
export function fieldId(taken: Set<string>, label: string): string;
export function optionTokens(texts: string[]): string[];
export function parseLabel(source: unknown): { text: string; starred: boolean };
export function pickDelayMs(min: number, max: number, random?: () => number): number;
export function observe(document: Document): Observation;
export function act(document: Document, action: unknown, options?: AdapterOptions): Promise<ActResult>;
/** Builds an adapter with its own origin rule. Used by the shipping entry points and the test-only module. */
export function createNaukriAdapter(assertOrigin: (document: Document) => void): {
  observe(document: Document): Observation;
  act(document: Document, action: unknown, options?: AdapterOptions): Promise<ActResult>;
};
