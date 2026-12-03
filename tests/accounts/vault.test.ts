import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { resolvePaths, type Paths } from "../../src/config/paths.js";
import { Vault, generatePassword } from "../../src/accounts/vault.js";

let tmp: string;
let p: Paths;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-vault-"));
  p = resolvePaths(tmp);
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const SECRET = "Sup3r-Secret-Pa55word!";

function errorMessage(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return (e as Error).message;
  }
  return "";
}

function readVaultJson(): Record<string, { username: string; createdAt: string; password: Record<string, string> }> {
  return JSON.parse(fs.readFileSync(p.vaultFile, "utf8"));
}

describe("Vault", () => {
  test("get and list on an empty vault return nothing and create no files", () => {
    const vault = new Vault(p);
    expect(vault.get("jobs.example.com")).toBeNull();
    expect(vault.reveal("jobs.example.com")).toBeNull();
    expect(vault.list()).toEqual([]);
    expect(fs.existsSync(p.vaultKeyFile)).toBe(false);
    expect(fs.existsSync(p.vaultFile)).toBe(false);
  });

  test("set then get round-trips, also from a new Vault instance", () => {
    new Vault(p).set("jobs.example.com", "me@example.com", SECRET);
    const vault = new Vault(p);
    expect(vault.get("jobs.example.com")).toEqual({ username: "me@example.com", password: SECRET });
    expect(vault.reveal("jobs.example.com")).toBe(SECRET);
    expect(vault.get("other.example.com")).toBeNull();
    expect(vault.reveal("other.example.com")).toBeNull();
  });

  test("the key file is created on the first set as 32 random bytes and is then reused", () => {
    expect(fs.existsSync(p.vaultKeyFile)).toBe(false);
    const vault = new Vault(p);
    vault.set("a.example.com", "u", "p1");
    const keyBefore = fs.readFileSync(p.vaultKeyFile, "utf8");
    expect(Buffer.from(keyBefore.trim(), "hex")).toHaveLength(32);
    vault.set("b.example.com", "u", "p2");
    expect(fs.readFileSync(p.vaultKeyFile, "utf8")).toBe(keyBefore);
    expect(new Vault(p).get("a.example.com")?.password).toBe("p1");
  });

  test.skipIf(process.platform === "win32")("the key file and vault file are written with mode 0600", () => {
    new Vault(p).set("a.example.com", "u", "p");
    expect(fs.statSync(p.vaultKeyFile).mode & 0o777).toBe(0o600);
    expect(fs.statSync(p.vaultFile).mode & 0o777).toBe(0o600);
  });

  test("vault.json holds only ciphertext, IV and auth tag for the password, never the plaintext", () => {
    new Vault(p).set("jobs.example.com", "me@example.com", SECRET);
    const raw = fs.readFileSync(p.vaultFile, "utf8");
    expect(raw).not.toContain(SECRET);
    expect(raw).not.toContain(Buffer.from(SECRET).toString("base64"));
    expect(raw).not.toContain(Buffer.from(SECRET).toString("hex"));
    const entry = readVaultJson()["jobs.example.com"];
    expect(entry).toBeDefined();
    expect(Object.keys(entry?.password ?? {}).sort()).toEqual(["data", "iv", "tag"]);
    expect(Buffer.from(entry?.password["iv"] ?? "", "base64")).toHaveLength(12);
    expect(Buffer.from(entry?.password["tag"] ?? "", "base64")).toHaveLength(16);
    expect(Number.isNaN(Date.parse(entry?.createdAt ?? ""))).toBe(false);
  });

  test("every entry gets its own IV, even for the same password", () => {
    const vault = new Vault(p);
    vault.set("a.example.com", "u", SECRET);
    vault.set("b.example.com", "u", SECRET);
    const json = readVaultJson();
    expect(json["a.example.com"]?.password["iv"]).not.toBe(json["b.example.com"]?.password["iv"]);
    expect(json["a.example.com"]?.password["data"]).not.toBe(json["b.example.com"]?.password["data"]);
  });

  test("setting a host again replaces its login", () => {
    const vault = new Vault(p);
    vault.set("jobs.example.com", "old@example.com", "old-pass");
    vault.set("jobs.example.com", "new@example.com", "new-pass");
    expect(vault.get("jobs.example.com")).toEqual({ username: "new@example.com", password: "new-pass" });
    expect(vault.list()).toHaveLength(1);
  });

  test("hosts are matched case-insensitively and ignoring a trailing dot", () => {
    const vault = new Vault(p);
    vault.set("Jobs.Example.COM.", "u", SECRET);
    expect(vault.get("jobs.example.com")?.password).toBe(SECRET);
    expect(vault.list().map((e) => e.host)).toEqual(["jobs.example.com"]);
  });

  test("an unusable host is rejected and nothing is written", () => {
    const vault = new Vault(p);
    for (const host of ["", "  ", "__proto__", "has space.com", "a/b.com"]) {
      expect(() => vault.set(host, "u", SECRET)).toThrow(/host/i);
    }
    expect(fs.existsSync(p.vaultKeyFile)).toBe(false);
    expect(fs.existsSync(p.vaultFile)).toBe(false);
  });

  test("an empty password is rejected", () => {
    expect(() => new Vault(p).set("a.example.com", "u", "")).toThrow(/password/i);
  });

  test("list returns host, username and createdAt but never a password", () => {
    const vault = new Vault(p);
    vault.set("a.example.com", "alice", SECRET);
    vault.set("b.example.com", "bob", "another-secret");
    const list = vault.list();
    expect(list.map((e) => e.host).sort()).toEqual(["a.example.com", "b.example.com"]);
    expect(list.find((e) => e.host === "a.example.com")?.username).toBe("alice");
    for (const entry of list) {
      expect(Object.keys(entry).sort()).toEqual(["createdAt", "host", "username"]);
      expect(Number.isNaN(Date.parse(entry.createdAt))).toBe(false);
    }
    const serialised = JSON.stringify(list);
    expect(serialised).not.toContain(SECRET);
    expect(serialised).not.toContain("another-secret");
  });

  test("a different key cannot read the vault and the error does not leak content", () => {
    new Vault(p).set("jobs.example.com", "me@example.com", SECRET);
    fs.writeFileSync(p.vaultKeyFile, `${crypto.randomBytes(32).toString("hex")}\n`);
    const message = errorMessage(() => new Vault(p).get("jobs.example.com"));
    expect(message).toMatch(/decrypt/i);
    expect(message).toMatch(/jobs\.example\.com/);
    expect(message).not.toContain(SECRET);
    expect(errorMessage(() => new Vault(p).reveal("jobs.example.com"))).toMatch(/decrypt/i);
  });

  test("tampered ciphertext throws a clear error without the content", () => {
    new Vault(p).set("jobs.example.com", "me@example.com", SECRET);
    const json = readVaultJson();
    const entry = json["jobs.example.com"];
    if (!entry) throw new Error("test setup: entry missing");
    const data = Buffer.from(entry.password["data"] ?? "", "base64");
    data[0] = (data[0] ?? 0) ^ 0xff;
    entry.password["data"] = data.toString("base64");
    fs.writeFileSync(p.vaultFile, JSON.stringify(json));
    const message = errorMessage(() => new Vault(p).get("jobs.example.com"));
    expect(message).toMatch(/decrypt/i);
    expect(message).not.toContain(SECRET);
  });

  test("a tampered auth tag throws", () => {
    new Vault(p).set("jobs.example.com", "me@example.com", SECRET);
    const json = readVaultJson();
    const entry = json["jobs.example.com"];
    if (!entry) throw new Error("test setup: entry missing");
    const tag = Buffer.from(entry.password["tag"] ?? "", "base64");
    tag[0] = (tag[0] ?? 0) ^ 0xff;
    entry.password["tag"] = tag.toString("base64");
    fs.writeFileSync(p.vaultFile, JSON.stringify(json));
    expect(() => new Vault(p).get("jobs.example.com")).toThrow(/decrypt/i);
  });

  test("moving an encrypted password to another host or username is detected", () => {
    new Vault(p).set("a.example.com", "alice", SECRET);
    new Vault(p).set("b.example.com", "bob", "other-secret");
    const json = readVaultJson();
    const a = json["a.example.com"];
    const b = json["b.example.com"];
    if (!a || !b) throw new Error("test setup: entries missing");
    // Host swap: b's login now carries a's ciphertext.
    json["b.example.com"] = { ...b, password: a.password };
    fs.writeFileSync(p.vaultFile, JSON.stringify(json));
    expect(() => new Vault(p).get("b.example.com")).toThrow(/decrypt/i);
    // Username swap on the same host.
    json["b.example.com"] = b;
    json["a.example.com"] = { ...a, username: "mallory" };
    fs.writeFileSync(p.vaultFile, JSON.stringify(json));
    expect(() => new Vault(p).get("a.example.com")).toThrow(/decrypt/i);
  });

  test("a missing key file next to an existing vault throws and does not create a new key", () => {
    new Vault(p).set("jobs.example.com", "me@example.com", SECRET);
    fs.rmSync(p.vaultKeyFile);
    const message = errorMessage(() => new Vault(p).get("jobs.example.com"));
    expect(message).toMatch(/vault\.key/);
    expect(() => new Vault(p).set("other.example.com", "u", "p")).toThrow(/vault\.key/);
    expect(fs.existsSync(p.vaultKeyFile)).toBe(false);
  });

  test("a malformed key file throws naming the file but not its contents", () => {
    new Vault(p).set("jobs.example.com", "me@example.com", SECRET);
    fs.writeFileSync(p.vaultKeyFile, "KEY-LEAKME-not-hex");
    const message = errorMessage(() => new Vault(p).get("jobs.example.com"));
    expect(message).toMatch(/vault\.key/);
    expect(message).not.toContain("LEAKME");
  });

  test("a corrupt or schema-invalid vault.json throws naming the file but not its contents", () => {
    new Vault(p).set("jobs.example.com", "me@example.com", SECRET);
    fs.writeFileSync(p.vaultFile, "{ not json PRIVATE-CONTENT");
    let message = errorMessage(() => new Vault(p).list());
    expect(message).toMatch(/vault\.json/);
    expect(message).not.toContain("PRIVATE-CONTENT");
    fs.writeFileSync(p.vaultFile, JSON.stringify({ "jobs.example.com": { username: "PRIVATE-CONTENT" } }));
    message = errorMessage(() => new Vault(p).list());
    expect(message).toMatch(/vault\.json/);
    expect(message).not.toContain("PRIVATE-CONTENT");
  });
});

describe("generatePassword", () => {
  test("is 20 characters with an upper-case letter, a lower-case letter, a digit and a symbol", () => {
    for (let i = 0; i < 200; i += 1) {
      const pw = generatePassword();
      expect(pw).toHaveLength(20);
      expect(pw).toMatch(/[A-Z]/);
      expect(pw).toMatch(/[a-z]/);
      expect(pw).toMatch(/[0-9]/);
      expect(pw).toMatch(/[^A-Za-z0-9]/);
      expect(pw).not.toMatch(/\s/);
    }
  });

  test("differs between calls", () => {
    const set = new Set(Array.from({ length: 50 }, () => generatePassword()));
    expect(set.size).toBe(50);
  });

  test("each character class can appear in any position", () => {
    const positionsWithSymbol = new Set<number>();
    for (let i = 0; i < 400; i += 1) {
      [...generatePassword()].forEach((ch, idx) => {
        if (/[^A-Za-z0-9]/.test(ch)) positionsWithSymbol.add(idx);
      });
    }
    expect(positionsWithSymbol.size).toBe(20);
  });
});
