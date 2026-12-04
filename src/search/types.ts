import { z } from "zod";
import { isLinkedIn } from "../intake/intake.js";

export const REMOTE_SOURCE_IDS = ["remotive", "remoteok", "himalayas", "jobicy", "arbeitnow", "weworkremotely"] as const;
export type RemoteSourceId = (typeof REMOTE_SOURCE_IDS)[number];

export const BOARD_KINDS = ["greenhouse", "lever", "ashby", "workday"] as const;
export type BoardKind = (typeof BOARD_KINDS)[number];

const TOKEN_BODY = "[A-Za-z0-9][A-Za-z0-9._-]{0,99}";

/** One id pattern per board kind. The id ends up in a request URL, so it must never carry a scheme, a path or dots-only segments. */
export const BOARD_ID_PATTERNS: Record<BoardKind, RegExp> = {
  greenhouse: new RegExp(`^${TOKEN_BODY}$`),
  ashby: new RegExp(`^${TOKEN_BODY}$`),
  lever: new RegExp(`^(?:eu:)?${TOKEN_BODY}$`),
  workday: /^[a-z0-9-]+\.wd\d{1,2}\.myworkdayjobs\.com\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/,
};

export const BoardSchema = z
  .object({
    kind: z.enum(BOARD_KINDS),
    id: z.string(),
    label: z.string().min(1).max(100),
    enabled: z.boolean(),
  })
  .superRefine((board, ctx) => {
    if (!BOARD_ID_PATTERNS[board.kind].test(board.id)) {
      ctx.addIssue({ code: "custom", path: ["id"], message: `Not a valid ${board.kind} board id` });
    } else if (/linkedin|lnkd/i.test(board.id)) {
      ctx.addIssue({ code: "custom", path: ["id"], message: "LinkedIn is not supported" });
    }
  });
export type Board = z.infer<typeof BoardSchema>;

const BARE_HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

export const CompanyPrefSchema = z.object({
  name: z.string().min(1).max(100),
  enabled: z.boolean(),
  careersDomain: z
    .string()
    .toLowerCase()
    .optional()
    .superRefine((domain, ctx) => {
      if (domain === undefined) return;
      if (!BARE_HOSTNAME.test(domain)) {
        ctx.addIssue({ code: "custom", message: "Use a bare domain such as careers.example.com" });
        return;
      }
      if (isLinkedIn(new URL(`https://${domain}`))) {
        ctx.addIssue({ code: "custom", message: "LinkedIn is not supported" });
      }
    }),
});
export type CompanyPref = z.infer<typeof CompanyPrefSchema>;

export type SourceId = RemoteSourceId | `${BoardKind}:${string}` | "websearch";

/** `listing_only`: apply only through the board's own link (its terms); `any`: the normal triage result. */
export type ApplyPolicy = "any" | "listing_only";

export type Listing = {
  source: SourceId;
  sourceLabel: string;
  externalId: string;
  url: string;
  applyUrl: string | null;
  company: string;
  title: string;
  location: string | null;
  remote: boolean | null;
  postedAt: string | null;
  text: string;
  applyPolicy: ApplyPolicy;
};

export type HitStatus = "admitted" | "filtered" | "duplicate" | "deferred" | "failed";

export type SourceStatus =
  | "ok"
  | "not_modified"
  | "blocked"
  | "blocked_robots"
  | "rate_limited"
  | "error"
  | "unexpected_shape"
  | "no_search_terms"
  | "needs_web_search";

/** Per-source schedule and last outcome; one row of `search_sources`. */
export type SourceState = {
  sourceId: SourceId;
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastStatus: SourceStatus | null;
  /** An error class or code only, never a URL, a response body or listing text. */
  lastDetail: string | null;
  foundLastRun: number;
  consecutiveFailures: number;
};

export type HitRow = {
  id: number;
  source: SourceId;
  externalId: string;
  listing: Listing;
  dedupKey: string;
  status: HitStatus;
  reason: string | null;
  jobId: number | null;
  foundAt: string;
  updatedAt: string;
};
