import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Paths } from "../config/paths.js";
import { readJsonFile, writeJsonFile } from "../config/json-file.js";
import { emptyProfile, ProfileSchema, type Profile } from "./schema.js";

export function loadProfile(p: Paths): Profile | null {
  return readJsonFile(p.profileFile, ProfileSchema) ?? null;
}

export function saveProfile(p: Paths, profile: Profile): void {
  writeJsonFile(p.profileFile, ProfileSchema.parse(profile));
}

function sanitiseFileName(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^\.+/, "")
    .slice(-100);
  return cleaned || "resume";
}

function storedName(id: string, fileName: string): string {
  return `${id}-${sanitiseFileName(fileName)}`;
}

export function addResume(p: Paths, label: string, fileName: string, bytes: Uint8Array): Profile {
  const profile = loadProfile(p) ?? emptyProfile();
  const id = crypto.randomUUID();
  fs.writeFileSync(path.join(p.resumesDir, storedName(id, fileName)), bytes);
  const updated: Profile = { ...profile, resumes: [...profile.resumes, { id, label, fileName }] };
  saveProfile(p, updated);
  return updated;
}

export function resumePath(p: Paths, resumeId: string): string {
  const resume = loadProfile(p)?.resumes.find((r) => r.id === resumeId);
  if (!resume) throw new Error(`Unknown resume: ${resumeId}`);
  return path.join(p.resumesDir, storedName(resume.id, resume.fileName));
}

/** The key a question or field label is saved and looked up under in `profile.answers`. */
export function normaliseLabel(text: string): string {
  return text.trim().toLowerCase();
}

export function saveAnswer(p: Paths, question: string, answer: string): Profile {
  const profile = loadProfile(p) ?? emptyProfile();
  const updated: Profile = {
    ...profile,
    answers: { ...profile.answers, [normaliseLabel(question)]: answer },
  };
  saveProfile(p, updated);
  return updated;
}
