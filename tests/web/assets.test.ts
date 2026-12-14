import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterEach, describe, expect, test } from "vitest";
import { Vault } from "../../src/accounts/vault.js";
import { resolvePaths } from "../../src/config/paths.js";
import { loadSecrets } from "../../src/config/secrets.js";
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from "../../src/config/settings.js";
import { openDb } from "../../src/db/db.js";
import { JobRepo } from "../../src/db/jobs.js";
import { emptyProfile } from "../../src/profile/schema.js";
import { loadProfile } from "../../src/profile/store.js";
import { createApp } from "../../src/web/app.js";
import { ASSET_URLS, mountAssets } from "../../src/web/assets.js";

const HOST = "127.0.0.1:4477";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-assets-"));
  tmpDirs.push(dir);
  return dir;
}

function buildApp(): Hono {
  const paths = resolvePaths(tmpDir());
  saveSettings(paths, { ...DEFAULT_SETTINGS });
  return createApp({
    repo: new JobRepo(openDb(":memory:")),
    ai: {} as never,
    sender: {} as never,
    paths,
    getProfile: () => loadProfile(paths) ?? emptyProfile(),
    getSettings: () => loadSettings(paths),
    now: () => new Date(),
    openPage: async () => {
      throw new Error("no browser in web tests");
    },
    vault: new Vault(paths),
    mail: { fetchSince: async () => [] },
    getSecrets: () => loadSecrets(paths),
    fetchFn: async () => {
      throw new Error("no network in tests");
    },
    onSecretsChanged: () => {},
    allowedHosts: [HOST],
  });
}

function get(app: Hono, url: string) {
  return app.request(`http://${HOST}${url}`, { headers: { host: HOST } });
}

function assetsApp(cssFile: string): Hono {
  const app = new Hono();
  mountAssets(app, { cssFile });
  return app;
}

describe("assets route", () => {
  test("serves the built css", async () => {
    const cssFile = path.join(tmpDir(), "app.css");
    fs.writeFileSync(cssFile, "body{color:red}");
    const res = await get(assetsApp(cssFile), ASSET_URLS.css);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(await res.text()).toBe("body{color:red}");
  });

  test("missing css answers 404 with a hint", async () => {
    const res = await get(assetsApp(path.join(tmpDir(), "missing.css")), ASSET_URLS.css);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("Styles not built. Run pnpm build:css.");
  });

  test("an unchanged asset answers 304 to its ETag, a changed one sends the new file", async () => {
    const cssFile = path.join(tmpDir(), "app.css");
    fs.writeFileSync(cssFile, "body{color:red}");
    const app = assetsApp(cssFile);
    const first = await get(app, ASSET_URLS.css);
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^"[A-Za-z0-9_-]+"$/);

    const again = await app.request(`http://${HOST}${ASSET_URLS.css}`, {
      headers: { host: HOST, "if-none-match": etag ?? "" },
    });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe("");

    fs.writeFileSync(cssFile, "body{color:blue}");
    const changed = await app.request(`http://${HOST}${ASSET_URLS.css}`, {
      headers: { host: HOST, "if-none-match": etag ?? "" },
    });
    expect(changed.status).toBe(200);
    expect(await changed.text()).toBe("body{color:blue}");
    expect(changed.headers.get("etag")).not.toBe(etag);
  });

  test("serves htmx and the font", async () => {
    const app = buildApp();
    const js = await get(app, ASSET_URLS.htmx);
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(js.headers.get("cache-control")).toBe("no-cache");
    expect((await js.text()).length).toBeGreaterThan(1000);

    const font = await get(app, ASSET_URLS.font);
    expect(font.status).toBe(200);
    expect(font.headers.get("content-type")).toBe("font/woff2");
    // The font URL carries no version, so it must not be cached for days across a font upgrade.
    expect(font.headers.get("cache-control")).toBe("no-cache");
    expect((await font.arrayBuffer()).byteLength).toBeGreaterThan(1000);
  });

  test("unknown asset is 404", async () => {
    const app = buildApp();
    expect((await get(app, "/assets/../package.json")).status).toBe(404);
    expect((await get(app, "/assets/nope.js")).status).toBe(404);
  });

  test("CSP is the new policy", async () => {
    const res = await get(buildApp(), "/jobs");
    expect(res.headers.get("content-security-policy")).toBe(
      "default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self'; font-src 'self'; connect-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
  });
});
