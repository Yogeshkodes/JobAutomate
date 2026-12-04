import type { ActResult, Observation } from "./naukri.js";
/** Test-only: see testing.js. Never imported by the extension's runtime code. */
export function createAdapterForTests(settings: {
  allowlist: readonly string[];
  delay?: (minMs: number, maxMs: number) => Promise<void>;
}): {
  observe(document: Document): Observation;
  act(
    document: Document,
    action: unknown,
    options?: { delay?: (minMs: number, maxMs: number) => Promise<void> },
  ): Promise<ActResult>;
};
