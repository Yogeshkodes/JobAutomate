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

  it("asks for exactly activeTab, scripting, contextMenus and storage", () => {
    expect([...manifest["permissions"]].sort()).toEqual(["activeTab", "contextMenus", "scripting", "storage"]);
    expect(manifest["optional_permissions"]).toBeUndefined();
    expect(manifest["optional_host_permissions"]).toBeUndefined();
  });

  it("limits host access to the local app and never uses <all_urls>", () => {
    expect([...manifest["host_permissions"]].sort()).toEqual(["http://127.0.0.1/*", "http://localhost/*"]);
    const text = JSON.stringify(manifest);
    expect(text).not.toContain("<all_urls>");
    expect(text).not.toContain("*://*/*");
    expect(text).not.toMatch(/https?:\/\/\*\//);
  });

  it("injects nothing by itself: no content scripts, no web-accessible resources, no external pages", () => {
    expect(manifest["content_scripts"]).toBeUndefined();
    expect(manifest["web_accessible_resources"]).toBeUndefined();
    expect(manifest["externally_connectable"]).toBeUndefined();
    expect(manifest["declarative_net_request"]).toBeUndefined();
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
    const allowed = new Set(["runtime", "storage", "scripting", "contextMenus", "tabs", "action"]);
    for (const file of jsFiles(dir)) {
      const source = readFileSync(file, "utf8");
      for (const [, api] of source.matchAll(/\bchrome\.(\w+)/g)) {
        expect(allowed.has(api!), `${file}: chrome.${api}`).toBe(true);
      }
      expect(source, file).not.toMatch(/\beval\s*\(|new Function\s*\(/);
      expect(source, file).not.toMatch(/onUpdated|webNavigation|MutationObserver/);
    }
  });

  it("does not reference chrome.* from the unit-tested helpers", () => {
    for (const file of jsFiles(join(dir, "lib"))) {
      expect(readFileSync(file, "utf8"), file).not.toMatch(/\bchrome\./);
    }
  });
});
