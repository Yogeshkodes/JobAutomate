import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import type { Ai, Triage } from "../../src/ai/types.js";
import { resolvePaths } from "../../src/config/paths.js";
import { DEFAULT_SETTINGS } from "../../src/config/settings.js";
import { openDb } from "../../src/db/db.js";
import { JobRepo } from "../../src/db/jobs.js";
import { PipelineClosedError, drainPipeline, processJob, type PipelineDeps } from "../../src/pipeline/processJob.js";
import { emptyProfile } from "../../src/profile/schema.js";

// drainPipeline closes the module's queue for good, so it lives in a file of its own.
describe("drainPipeline", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-drain-"));
  afterAll(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  test("waits for the running job, then refuses new work", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const triage: Triage = {
      company: "Acme",
      role: "Dev",
      location: null,
      isRemote: false,
      contactEmails: [],
      applyUrls: [],
      requirements: [],
      fitScore: 0,
      fitReason: "low",
      resumeId: null,
      postText: "Acme hires a dev.",
    };
    const ai = {
      triage: async () => {
        await gate;
        return triage;
      },
    } as unknown as Ai;
    const repo = new JobRepo(openDb(":memory:"));
    const deps = {
      repo,
      ai,
      paths: resolvePaths(dataDir),
      getProfile: () => emptyProfile(),
      getSettings: () => DEFAULT_SETTINGS,
      now: () => new Date(),
    } as unknown as PipelineDeps;

    const job = repo.insertJob({ sourceKind: "text", sourceText: "Acme hires a dev.", sourceUrl: null });
    const running = processJob(job.id, { kind: "text", text: "Acme hires a dev.", url: null }, deps);

    // A run that does not finish in time is reported, not waited on forever.
    expect(await drainPipeline(50)).toBe(false);

    const other = repo.insertJob({ sourceKind: "text", sourceText: "Other", sourceUrl: null });
    await expect(processJob(other.id, { kind: "text", text: "Other", url: null }, deps)).rejects.toBeInstanceOf(
      PipelineClosedError,
    );

    const drained = drainPipeline(5_000);
    release();
    expect(await drained).toBe(true);
    expect((await running).state).toBe("dropped");
    expect(repo.get(other.id)?.state).toBe("new");
  });
});
