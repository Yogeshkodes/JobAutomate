import type { Board, CompanyPref } from "./types.js";

export type CompanyEntry = {
  name: string;
  aliases: string[];
  careersDomains: string[];
  boards: Board[];
};

/**
 * The MNC list (D11). `boards` stays empty everywhere: the plan names no verified public ATS board for any of the
 * eight, and research found no public job API for Capgemini or Deloitte India/USI. An entry without boards is
 * searched through Claude web search on its `careersDomains` (and shown as "needs web search" while that is off).
 * A board is added to an entry only when the owner confirms its endpoint with one manual request.
 *
 * Careers domains, looked at once each on 2026-12-04 (one read-only page request per company):
 *   Capgemini  careers.capgemini.com redirects to www.capgemini.com (careers section).
 *   Deloitte   usijobs.deloitte.com answers with Deloitte's India/USI careers site.
 *   Wipro      careers.wipro.com answers with Wipro's careers site.
 *   Cognizant  careers.cognizant.com answers with Cognizant's careers site.
 *   Accenture  careers live under www.accenture.com (/in-en/careers).
 *   L&T        larsentoubro.com; its job search is hosted by a third party at larsentoubrocareers.peoplestrong.com.
 *   Infosys, TCS  their careers pages answered HTTP 403 to the automated request, so only the corporate domain is
 *              listed (not confirmed from the page). A user can set a careersDomain per company in settings.
 */
export const COMPANY_REGISTRY: CompanyEntry[] = [
  {
    name: "Deloitte",
    aliases: ["Deloitte USI", "Deloitte India", "Deloitte Touche Tohmatsu"],
    careersDomains: ["usijobs.deloitte.com"],
    boards: [],
  },
  {
    name: "Capgemini",
    aliases: ["Capgemini India", "Cap Gemini"],
    careersDomains: ["careers.capgemini.com", "capgemini.com"],
    boards: [],
  },
  {
    name: "L&T",
    aliases: ["LnT", "L and T", "Larsen & Toubro", "Larsen and Toubro", "Larsen Toubro"],
    careersDomains: ["larsentoubro.com", "larsentoubrocareers.peoplestrong.com"],
    boards: [],
  },
  {
    name: "TCS",
    aliases: ["Tata Consultancy Services", "Tata Consultancy"],
    careersDomains: ["tcs.com"],
    boards: [],
  },
  {
    name: "Infosys",
    aliases: ["Infosys Limited", "Infosys Ltd"],
    careersDomains: ["infosys.com"],
    boards: [],
  },
  {
    name: "Accenture",
    aliases: ["Accenture India", "Accenture plc"],
    careersDomains: ["accenture.com"],
    boards: [],
  },
  {
    name: "Wipro",
    aliases: ["Wipro Limited", "Wipro Ltd"],
    careersDomains: ["careers.wipro.com"],
    boards: [],
  },
  {
    name: "Cognizant",
    aliases: ["Cognizant Technology Solutions", "CTS"],
    careersDomains: ["careers.cognizant.com"],
    boards: [],
  },
];

/** Lowercase, `&` read as "and", everything that is not a letter or digit dropped: "L&T", "L and T" and "l & t" agree. */
function normalise(name: string): string {
  return name
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^\p{L}\p{N}]/gu, "");
}

export type ResolvedCompanies = {
  boards: Board[];
  webTargets: { name: string; domains: string[] }[];
  needsWebSearch: string[];
};

/**
 * Turns the user's company list into ATS boards (read directly) and web targets (read through web search).
 * A company with a board needs no web search, unless the user gave it a careersDomain, which is searched as well.
 * `registry` is a parameter so tests can use entries that have boards.
 */
export function resolveCompanies(prefs: CompanyPref[], registry: CompanyEntry[] = COMPANY_REGISTRY): ResolvedCompanies {
  const byAlias = new Map<string, CompanyEntry>();
  for (const entry of registry) {
    for (const label of [entry.name, ...entry.aliases]) {
      const key = normalise(label);
      if (key !== "" && !byAlias.has(key)) byAlias.set(key, entry);
    }
  }

  const boards: Board[] = [];
  const webTargets: { name: string; domains: string[] }[] = [];
  const needsWebSearch: string[] = [];
  const seen = new Set<string>();

  for (const pref of prefs) {
    if (!pref.enabled) continue;
    const key = normalise(pref.name);
    if (key === "") continue;
    const entry = byAlias.get(key);
    const identity = entry ? `entry:${entry.name}` : `name:${key}`;
    if (seen.has(identity)) continue;
    seen.add(identity);

    const name = entry ? entry.name : pref.name.trim().replace(/\s+/g, " ");
    const hasBoards = (entry?.boards.length ?? 0) > 0;
    if (entry) boards.push(...entry.boards.filter((board) => board.enabled).map((board) => ({ ...board })));
    if (!hasBoards || pref.careersDomain !== undefined) {
      const domains = pref.careersDomain !== undefined ? [pref.careersDomain] : [...(entry?.careersDomains ?? [])];
      webTargets.push({ name, domains });
    }
    if (!hasBoards) needsWebSearch.push(name);
  }
  return { boards, webTargets, needsWebSearch };
}
