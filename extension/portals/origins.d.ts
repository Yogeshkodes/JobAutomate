export const DEFAULT_ALLOWLIST: readonly string[];
export class PortalOriginError extends Error {
  constructor(origin: string);
  readonly code: "origin_not_allowed";
  readonly origin: string;
}
export function isAllowedOrigin(origin: unknown, allowlist?: readonly string[]): boolean;
export function assertAllowedOrigin(
  document: { location?: { origin?: string } | null },
  allowlist?: readonly string[],
): void;
