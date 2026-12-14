import type { JSX } from "hono/jsx/jsx-runtime";

/**
 * Renders a full page. Components must stay synchronous: an async component would make
 * `toString()` return a Promise, which would otherwise be written out as "[object Promise]".
 */
export function renderDocument(node: JSX.Element): string {
  const html: unknown = node instanceof Promise ? node : node.toString();
  if (typeof html !== "string") {
    // We already fail loudly below; this only stops a later rejection from also crashing the process.
    Promise.resolve(html).catch(() => undefined);
    throw new Error("renderDocument: a component rendered asynchronously; UI components must be synchronous");
  }
  return `<!doctype html>${html}`;
}
