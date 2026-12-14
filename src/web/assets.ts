import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { Hono } from "hono";

export const ASSET_URLS = {
  css: "/assets/app.css",
  htmx: "/assets/htmx.min.js",
  font: "/assets/inter.woff2",
} as const;

/** Where `pnpm build:css` writes the stylesheet. */
export const DEFAULT_CSS_FILE: string = fileURLToPath(new URL("../../dist/public/app.css", import.meta.url));

const require = createRequire(import.meta.url);

const STYLES_NOT_BUILT = "Styles not built. Run pnpm build:css.";

type Asset = { file: () => string; type: string; cache: string };

/** Mounts the three fixed asset URLs. The file for each URL is looked up in a fixed map, never built from the request. */
export function mountAssets(app: Hono, opts: { cssFile?: string } = {}): void {
  const cssFile = opts.cssFile ?? DEFAULT_CSS_FILE;
  const assets: Record<string, Asset> = {
    [ASSET_URLS.css]: { file: () => cssFile, type: "text/css; charset=utf-8", cache: "no-cache" },
    [ASSET_URLS.htmx]: {
      file: () => require.resolve("htmx.org/dist/htmx.min.js"),
      type: "text/javascript; charset=utf-8",
      // The URL carries no version, so the browser must revalidate to pick up an htmx upgrade.
      cache: "no-cache",
    },
    [ASSET_URLS.font]: {
      file: () => require.resolve("@fontsource-variable/inter/files/inter-latin-wght-normal.woff2"),
      type: "font/woff2",
      // Unversioned URL too: a long cache would keep serving the old font after an upgrade of the font package.
      cache: "no-cache",
    },
  };

  for (const [url, asset] of Object.entries(assets)) {
    app.get(url, (c) => {
      let body: Buffer;
      try {
        body = fs.readFileSync(asset.file());
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return c.text(url === ASSET_URLS.css ? STYLES_NOT_BUILT : "Not found.", 404);
        }
        throw err;
      }
      // "no-cache" makes the browser ask every time; the ETag lets it keep its copy when nothing changed.
      const etag = `"${createHash("sha256").update(body).digest("base64url").slice(0, 27)}"`;
      const headers = { "Content-Type": asset.type, "Cache-Control": asset.cache, ETag: etag };
      if (c.req.header("if-none-match") === etag) return c.body(null, 304, headers);
      return c.body(new Uint8Array(body), 200, headers);
    });
  }
}
