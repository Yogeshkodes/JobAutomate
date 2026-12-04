import type { ActResult, AdapterOptions, Observation } from "./naukri.js";
export { DEFAULT_ALLOWLIST, PortalOriginError, isAllowedOrigin } from "./origins.js";
export interface PortalAdapter {
  portal: string;
  origin: string;
  observe(document: Document, options?: AdapterOptions): Observation;
  act(document: Document, action: unknown, options?: AdapterOptions): Promise<ActResult>;
}
export function adapterFor(origin: unknown, allowlist?: readonly string[]): PortalAdapter | null;
export function portalFor(origin: unknown, allowlist?: readonly string[]): string | null;
export function observePage(document: Document, options?: AdapterOptions): Observation;
export function actOnPage(document: Document, action: unknown, options?: AdapterOptions): Promise<ActResult>;
