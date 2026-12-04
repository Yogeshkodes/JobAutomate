import { describe, expect, test } from "vitest";
import { COMPANY_REGISTRY, resolveCompanies, type CompanyEntry } from "../../src/search/companies.js";
import { CompanyPrefSchema, type Board, type CompanyPref } from "../../src/search/types.js";

const pref = (name: string, extra: Partial<CompanyPref> = {}): CompanyPref => ({ name, enabled: true, ...extra });

const FAKE_BOARD: Board = { kind: "greenhouse", id: "fakeco", label: "Fakeco", enabled: true };
const TEST_REGISTRY: CompanyEntry[] = [
  { name: "Fakeco", aliases: ["Fake Company", "F.K.C."], careersDomains: ["careers.fakeco.example"], boards: [FAKE_BOARD] },
  { name: "Domainco", aliases: [], careersDomains: ["jobs.domainco.example"], boards: [] },
];

describe("COMPANY_REGISTRY", () => {
  test("lists the eight companies of D11", () => {
    expect(COMPANY_REGISTRY.map((entry) => entry.name).sort()).toEqual(
      ["Accenture", "Capgemini", "Cognizant", "Deloitte", "Infosys", "L&T", "TCS", "Wipro"].sort(),
    );
  });

  test("every entry has a careers domain, and only plan-verified boards (none in v1)", () => {
    for (const entry of COMPANY_REGISTRY) {
      expect(entry.careersDomains.length, entry.name).toBeGreaterThan(0);
      expect(entry.boards, entry.name).toEqual([]);
    }
  });

  test("no registry domain or board id is LinkedIn", () => {
    for (const entry of COMPANY_REGISTRY) {
      for (const domain of entry.careersDomains) {
        expect(domain, entry.name).not.toMatch(/linkedin|lnkd/i);
        // the same check the settings page applies to a user-given domain
        expect(CompanyPrefSchema.safeParse({ name: entry.name, enabled: true, careersDomain: domain }).success, domain).toBe(true);
      }
      for (const entry2 of entry.boards) expect(entry2.id).not.toMatch(/linkedin|lnkd/i);
      expect(entry.name + entry.aliases.join(" ")).not.toMatch(/linkedin/i);
    }
  });

  test("careers domains are bare lowercase hostnames", () => {
    for (const entry of COMPANY_REGISTRY) {
      for (const domain of entry.careersDomains) expect(domain).toMatch(/^[a-z0-9.-]+\.[a-z]{2,}$/);
    }
  });

  test("names and aliases do not collide between entries", () => {
    const seen = new Map<string, string>();
    for (const entry of COMPANY_REGISTRY) {
      for (const label of [entry.name, ...entry.aliases]) {
        const key = label.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]/g, "");
        expect(seen.get(key) ?? entry.name, label).toBe(entry.name);
        seen.set(key, entry.name);
      }
    }
  });
});

describe("resolveCompanies", () => {
  test("registry resolves L&T, LnT and \"Larsen and Toubro\" to one entry", () => {
    const lt = COMPANY_REGISTRY.find((entry) => entry.name === "L&T");
    expect(lt).toBeDefined();
    for (const typed of ["L&T", "LnT", "Larsen and Toubro", "Larsen & Toubro", "larsen  and toubro", "l & t", "L and T", "L.N.T", "  lnt  "]) {
      const result = resolveCompanies([pref(typed)]);
      expect(result.webTargets, typed).toEqual([{ name: "L&T", domains: lt?.careersDomains }]);
      expect(result.needsWebSearch, typed).toEqual(["L&T"]);
    }
  });

  test("several spellings of one company give one web target", () => {
    const result = resolveCompanies([pref("L&T"), pref("LnT"), pref("Larsen and Toubro")]);
    expect(result.webTargets).toHaveLength(1);
    expect(result.needsWebSearch).toEqual(["L&T"]);
  });

  test("matching ignores case and punctuation for the other companies too", () => {
    for (const [typed, name] of [
      ["tcs", "TCS"],
      ["Tata Consultancy Services", "TCS"],
      ["CAPGEMINI", "Capgemini"],
      ["deloitte", "Deloitte"],
      ["Infosys Ltd.", "Infosys"],
      ["wipro limited", "Wipro"],
      ["accenture", "Accenture"],
      ["Cognizant", "Cognizant"],
    ] as const) {
      expect(resolveCompanies([pref(typed)]).webTargets.map((target) => target.name), typed).toEqual([name]);
    }
  });

  test("an unknown company becomes a web target by name", () => {
    const result = resolveCompanies([pref("  Acme   Robotics ")]);
    expect(result.webTargets).toEqual([{ name: "Acme Robotics", domains: [] }]);
    expect(result.needsWebSearch).toEqual(["Acme Robotics"]);
    expect(result.boards).toEqual([]);
  });

  test("a careersDomain overrides the registry domains", () => {
    const result = resolveCompanies([pref("TCS", { careersDomain: "jobs.my-tcs.example" })]);
    expect(result.webTargets).toEqual([{ name: "TCS", domains: ["jobs.my-tcs.example"] }]);
  });

  test("a careersDomain gives an unknown company a domain", () => {
    const result = resolveCompanies([pref("Acme Robotics", { careersDomain: "careers.acme.example" })]);
    expect(result.webTargets).toEqual([{ name: "Acme Robotics", domains: ["careers.acme.example"] }]);
  });

  test("entries without boards need web search", () => {
    const result = resolveCompanies([pref("Capgemini"), pref("Deloitte")]);
    expect(result.boards).toEqual([]);
    expect(result.needsWebSearch).toEqual(["Capgemini", "Deloitte"]);
    expect(result.webTargets.map((target) => target.name)).toEqual(["Capgemini", "Deloitte"]);
  });

  test("disabled prefs are ignored", () => {
    const result = resolveCompanies([pref("TCS", { enabled: false }), pref("Acme", { enabled: false }), pref("Wipro")]);
    expect(result.webTargets.map((target) => target.name)).toEqual(["Wipro"]);
    expect(result.needsWebSearch).toEqual(["Wipro"]);
  });

  test("no prefs give empty results", () => {
    expect(resolveCompanies([])).toEqual({ boards: [], webTargets: [], needsWebSearch: [] });
  });

  test("an entry with a board gives the board and needs no web search", () => {
    const result = resolveCompanies([pref("Fake Company"), pref("F.K.C.")], TEST_REGISTRY);
    expect(result.boards).toEqual([FAKE_BOARD]);
    expect(result.webTargets).toEqual([]);
    expect(result.needsWebSearch).toEqual([]);
  });

  test("an entry with a board and a user careersDomain is also searched on that domain", () => {
    const result = resolveCompanies([pref("Fakeco", { careersDomain: "jobs.fakeco.example" })], TEST_REGISTRY);
    expect(result.boards).toEqual([FAKE_BOARD]);
    expect(result.webTargets).toEqual([{ name: "Fakeco", domains: ["jobs.fakeco.example"] }]);
    expect(result.needsWebSearch).toEqual([]);
  });

  test("the returned boards and domains are copies, so a caller cannot change the registry", () => {
    const result = resolveCompanies([pref("Fakeco"), pref("Domainco")], TEST_REGISTRY);
    result.boards[0]!.id = "changed";
    result.webTargets[0]!.domains.push("evil.example");
    expect(TEST_REGISTRY[0]?.boards[0]?.id).toBe("fakeco");
    expect(TEST_REGISTRY[1]?.careersDomains).toEqual(["jobs.domainco.example"]);
  });

  test("two unknown names that differ only in case or punctuation are one target", () => {
    const result = resolveCompanies([pref("Acme Robotics"), pref("acme-robotics!")]);
    expect(result.webTargets).toHaveLength(1);
  });

  test("a name of only punctuation resolves to nothing", () => {
    expect(resolveCompanies([pref("!!!")])).toEqual({ boards: [], webTargets: [], needsWebSearch: [] });
  });
});
