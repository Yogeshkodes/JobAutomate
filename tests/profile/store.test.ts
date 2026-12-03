import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { resolvePaths, type Paths } from "../../src/config/paths.js";
import type { Profile } from "../../src/profile/schema.js";
import {
  addResume,
  loadProfile,
  normaliseLabel,
  resumePath,
  saveAnswer,
  saveProfile,
} from "../../src/profile/store.js";

let tmp: string;
let p: Paths;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-profile-"));
  p = resolvePaths(tmp);
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const profile: Profile = {
  fullName: "Test Person",
  email: "test@example.com",
  phone: "+91 90000 00000",
  location: "Pune",
  links: { github: "https://github.com/test" },
  summary: "Frontend engineer.",
  education: [{ degree: "BE", field: "CS", institution: "Uni", startYear: 2018, endYear: 2022 }],
  experience: [{ company: "Acme", title: "Dev", start: "2022-07", highlights: ["Built things"] }],
  skills: ["TypeScript"],
  answers: {},
  resumes: [],
};

describe("profile store", () => {
  test("loadProfile is null when missing", () => {
    expect(loadProfile(p)).toBeNull();
  });

  test("saveProfile then loadProfile round-trips", () => {
    saveProfile(p, profile);
    expect(loadProfile(p)).toEqual(profile);
  });

  test("saveProfile rejects an invalid profile and writes nothing", () => {
    expect(() => saveProfile(p, { ...profile, email: "nope" })).toThrow();
    expect(fs.existsSync(p.profileFile)).toBe(false);
  });

  test("a corrupt profile file throws an error naming the file, not its contents", () => {
    fs.writeFileSync(p.profileFile, "{ broken PRIVATE-TEXT");
    let message = "";
    try {
      loadProfile(p);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/profile\.json/);
    expect(message).not.toContain("PRIVATE-TEXT");
  });

  test("addResume stores the file and lists it on the profile", () => {
    const prof = addResume(p, "Frontend", "my cv.pdf", new Uint8Array([1, 2]));
    expect(prof.resumes).toHaveLength(1);
    expect(fs.readFileSync(resumePath(p, prof.resumes[0]!.id))).toEqual(Buffer.from([1, 2]));
    expect(loadProfile(p)?.resumes).toHaveLength(1);
  });

  test("addResume sanitises the file name and keeps the id as a prefix", () => {
    const prof = addResume(p, "X", "../../evil name?.pdf", new Uint8Array([9]));
    const r = prof.resumes[0]!;
    const stored = resumePath(p, r.id);
    expect(path.dirname(stored)).toBe(p.resumesDir);
    expect(path.basename(stored).startsWith(`${r.id}-`)).toBe(true);
    expect(path.basename(stored)).not.toMatch(/[\\/?\s]/);
  });

  test("addResume keeps existing profile data and appends further resumes", () => {
    saveProfile(p, profile);
    addResume(p, "A", "a.pdf", new Uint8Array([1]));
    const prof = addResume(p, "B", "b.pdf", new Uint8Array([2]));
    expect(prof.fullName).toBe("Test Person");
    expect(prof.resumes.map((r) => r.label)).toEqual(["A", "B"]);
  });

  test("resumePath throws for an unknown resume id", () => {
    expect(() => resumePath(p, "does-not-exist")).toThrow();
  });

  test("saveAnswer stores under a normalised key", () => {
    expect(saveAnswer(p, "  Notice Period ", "30 days").answers["notice period"]).toBe("30 days");
    expect(loadProfile(p)?.answers["notice period"]).toBe("30 days");
  });

  test("normaliseLabel matches the key saveAnswer writes", () => {
    expect(normaliseLabel("  Notice Period ")).toBe("notice period");
    expect(Object.keys(saveAnswer(p, "  Notice Period ", "30 days").answers)).toContain(
      normaliseLabel("  Notice Period "),
    );
  });
});
