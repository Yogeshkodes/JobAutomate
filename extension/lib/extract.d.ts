export const MAX_TEXT: number;
export const MAX_TITLE: number;
export const MAX_URL: number;
export function collapseWhitespace(value: unknown): string;
export interface PageInput {
  selection?: unknown;
  bodyText?: unknown;
  title?: unknown;
  url?: unknown;
}
export interface IntakePayload {
  url: string;
  title: string;
  text: string;
  selection?: string;
}
export function extractPage(input?: PageInput): IntakePayload;
