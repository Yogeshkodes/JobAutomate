import { z } from "zod";

export const ProfileSchema = z.object({
  fullName: z.string(),
  // Empty until the user fills it in; a non-empty value must be a valid address.
  email: z.union([z.literal(""), z.email()]),
  phone: z.string(),
  location: z.string(),
  links: z.object({
    linkedin: z.string().optional(),
    github: z.string().optional(),
    portfolio: z.string().optional(),
  }),
  summary: z.string(),
  education: z.array(
    z.object({
      degree: z.string(),
      field: z.string(),
      institution: z.string(),
      startYear: z.number().int(),
      endYear: z.number().int(),
      score: z.string().optional(),
    }),
  ),
  experience: z.array(
    z.object({
      company: z.string(),
      title: z.string(),
      start: z.string(),
      end: z.string().optional(),
      highlights: z.array(z.string()),
    }),
  ),
  skills: z.array(z.string()),
  answers: z.record(z.string(), z.string()),
  resumes: z.array(z.object({ id: z.string(), label: z.string(), fileName: z.string() })),
});
export type Profile = z.infer<typeof ProfileSchema>;

export function emptyProfile(): Profile {
  return {
    fullName: "",
    email: "",
    phone: "",
    location: "",
    links: {},
    summary: "",
    education: [],
    experience: [],
    skills: [],
    answers: {},
    resumes: [],
  };
}
