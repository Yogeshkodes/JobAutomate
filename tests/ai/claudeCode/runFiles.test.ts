import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClaudeCodeRunner, type ClaudeCodeCall, type ClaudeCodeRunner } from "../../../src/ai/claudeCode/run.js";

// The prompt file's write and removal can fail on a real disk (full disk, antivirus holding the file).
const fsFaults = vi.hoisted(() => ({ failRemove: false, failWriteAfterPartial: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const isPromptFile = (path: unknown) => /system-prompt-[^\\/]*\.txt$/.test(String(path));
  return {
    ...real,
    rm: async (...args: Parameters<typeof real.rm>) => {
      if (fsFaults.failRemove && isPromptFile(args[0])) throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
      return real.rm(...args);
    },
    writeFile: async (...args: Parameters<typeof real.writeFile>) => {
      if (fsFaults.failWriteAfterPartial && isPromptFile(args[0])) {
        await real.writeFile(args[0], "partial profile");
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
      return real.writeFile(...args);
    },
  };
});

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "fixtures", "fake-claude.mjs");
const viaNode = ((_file: string, args: readonly string[], options: object) =>
  spawn(process.execPath, [FAKE, ...args], options)) as unknown as typeof spawn;

let tempRoot: string;
let workDir: string;
let runner: ClaudeCodeRunner | undefined;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "claude-run-files-"));
  workDir = join(tempRoot, "work");
  mkdirSync(workDir);
  writeFileSync(join(workDir, "scenario.txt"), "ok-text");
});

afterEach(async () => {
  fsFaults.failRemove = false;
  fsFaults.failWriteAfterPartial = false;
  await runner?.close();
  runner = undefined;
  rmSync(tempRoot, { recursive: true, force: true });
});

const call: ClaudeCodeCall = {
  model: "claude-test",
  systemPrompt: "Candidate profile",
  content: [{ type: "text", text: "hello" }],
  tools: "none",
  priority: "ai",
  timeoutMs: 15_000,
};

describe("the system prompt file", () => {
  it("a failed removal keeps the call's answer and logs a category-only line", async () => {
    fsFaults.failRemove = true;
    const logs: string[] = [];
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode, log: (l) => logs.push(l) });

    await expect(runner.run(call)).resolves.toMatchObject({ text: "plain answer" });
    expect(logs).toEqual(["Claude Code: could not remove a prompt file"]);
  });

  it("a write that fails part way leaves no file behind", async () => {
    fsFaults.failWriteAfterPartial = true;
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode });

    await expect(runner.run(call)).rejects.toThrow("ENOSPC");
    expect(readdirSync(workDir).filter((name) => name.startsWith("system-prompt-"))).toEqual([]);
  });
});
