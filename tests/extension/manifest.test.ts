import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const dir = fileURLToPath(new URL("../../extension/", import.meta.url));
const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, any>;

function jsFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const full = join(root, entry.name);
    if (entry.isDirectory()) return jsFiles(full);
    return entry.name.endsWith(".js") ? [full] : [];
  });
}

describe("extension manifest", () => {
  it("is Manifest V3 with a name, version and description", () => {
    expect(manifest["manifest_version"]).toBe(3);
    expect(manifest["name"]).toBeTruthy();
    expect(manifest["version"]).toMatch(/^\d+(\.\d+){0,3}$/);
    expect(manifest["description"]).toBeTruthy();
  });

  it("asks for exactly activeTab, alarms, scripting, contextMenus, storage and tabs", () => {
    // alarms: the 1-minute poll of the portal task runner. tabs: open and close the runner's own tab.
    expect([...manifest["permissions"]].sort()).toEqual([
      "activeTab",
      "alarms",
      "contextMenus",
      "scripting",
      "storage",
      "tabs",
    ]);
    expect(manifest["optional_permissions"]).toBeUndefined();
    expect(manifest["optional_host_permissions"]).toBeUndefined();
  });

  it("limits host access to the local app and naukri.com and never uses <all_urls>", () => {
    expect([...manifest["host_permissions"]].sort()).toEqual([
      "http://127.0.0.1/*",
      "http://localhost/*",
      "https://www.naukri.com/*",
    ]);
    const text = JSON.stringify(manifest);
    expect(text).not.toContain("<all_urls>");
    expect(text).not.toContain("*://*/*");
    expect(text).not.toMatch(/https?:\/\/\*\//);
    expect(text).not.toMatch(/linkedin|lnkd/i);
  });

  it("injects nothing by itself: no content scripts, no external pages", () => {
    expect(manifest["content_scripts"]).toBeUndefined();
    expect(manifest["externally_connectable"]).toBeUndefined();
    expect(manifest["declarative_net_request"]).toBeUndefined();
  });

  it("exposes only the adapter modules, and only to naukri.com (the injected script imports them)", () => {
    const entries = manifest["web_accessible_resources"] as { resources: string[]; matches: string[] }[];
    expect(entries).toHaveLength(1);
    expect(entries[0]?.matches).toEqual(["https://www.naukri.com/*"]);
    expect([...(entries[0]?.resources ?? [])].sort()).toEqual([
      "portals/bridge.js",
      "portals/index.js",
      "portals/naukri.js",
      "portals/origins.js",
    ]);
    for (const resource of entries[0]?.resources ?? []) expect(existsSync(join(dir, resource)), resource).toBe(true);
  });

  it("keeps the default content security policy", () => {
    expect(manifest["content_security_policy"]).toBeUndefined();
  });

  it("points at files that exist", () => {
    const worker = manifest["background"]["service_worker"] as string;
    const popup = manifest["action"]["default_popup"] as string;
    const options = manifest["options_ui"]["page"] as string;
    for (const file of [worker, popup, options]) expect(existsSync(join(dir, file)), file).toBe(true);
    expect(manifest["background"]["type"]).toBe("module");
  });

  it("has HTML pages with only external module scripts from the extension (no inline script)", () => {
    for (const page of ["popup.html", "options.html"]) {
      const html = readFileSync(join(dir, page), "utf8");
      const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
      expect(scripts.length, page).toBeGreaterThan(0);
      for (const [, attrs, body] of scripts) {
        expect(body?.trim(), `${page} inline script`).toBe("");
        const src = /src="([^"]+)"/.exec(attrs ?? "")?.[1];
        expect(src, `${page} script src`).toBeTruthy();
        expect(src).not.toMatch(/^[a-z]+:|^\/\//i);
        expect(existsSync(join(dir, src!)), src).toBe(true);
      }
      expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    }
  });

  it("uses only the chrome APIs the manifest permissions cover and no dynamic code", () => {
    const allowed = new Set(["runtime", "storage", "scripting", "contextMenus", "tabs", "action", "alarms"]);
    for (const file of jsFiles(dir)) {
      const source = readFileSync(file, "utf8");
      for (const [, api] of source.matchAll(/\bchrome\.(\w+)/g)) {
        expect(allowed.has(api!), `${file}: chrome.${api}`).toBe(true);
      }
      expect(source, file).not.toMatch(/\beval\s*\(|new Function\s*\(/);
      expect(source, file).not.toMatch(/webNavigation|MutationObserver/);
      // Only the task runner waits for its own tab to finish loading.
      if (!file.endsWith(join("lib", "portalRunner.js"))) expect(source, file).not.toMatch(/onUpdated/);
    }
  });

  it("keeps the portal runner opt-in: nothing starts a poll unless the stored switch is on", () => {
    const background = readFileSync(join(dir, "background.js"), "utf8");
    expect(background).toMatch(/loadRunnerEnabled/);
    const runner = readFileSync(join(dir, "lib", "portalRunner.js"), "utf8");
    expect(runner).toMatch(/stored\[RUNNER_ENABLED_KEY\] === true/);
  });

  it("has an options checkbox for the runner that starts unchecked", () => {
    const html = readFileSync(join(dir, "options.html"), "utf8");
    const box = /<input\b[^>]*id="portal-runner"[^>]*>/.exec(html)?.[0] ?? "";
    expect(box).toMatch(/type="checkbox"/);
    expect(box).not.toMatch(/\bchecked\b/);
    expect(html).toContain("Let JobAutomate use this browser for portal applications");
  });

  it("does not reference chrome.* from the unit-tested helpers", () => {
    for (const file of jsFiles(join(dir, "lib"))) {
      expect(readFileSync(file, "utf8"), file).not.toMatch(/\bchrome\./);
    }
  });
});
