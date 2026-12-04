import type { Settings } from "../../config/settings.js";
import { COMPANY_REGISTRY, resolveCompanies, type CompanyEntry } from "../companies.js";
import { REMOTE_SOURCE_IDS, type Board, type RemoteSourceId } from "../types.js";
import { arbeitnowConnector } from "./arbeitnow.js";
import { ashbyConnector } from "./ashby.js";
import { greenhouseConnector } from "./greenhouse.js";
import { himalayasConnector } from "./himalayas.js";
import { jobicyConnector } from "./jobicy.js";
import { leverConnector } from "./lever.js";
import { remoteOkConnector } from "./remoteok.js";
import { remotiveConnector } from "./remotive.js";
import type { Connector } from "./types.js";
import { weWorkRemotelyConnector } from "./weworkremotely.js";
import { workdayConnector } from "./workday.js";

const FREE_CONNECTORS: Record<RemoteSourceId, () => Connector> = {
  remotive: () => remotiveConnector(),
  remoteok: () => remoteOkConnector(),
  himalayas: () => himalayasConnector(),
  jobicy: () => jobicyConnector(),
  arbeitnow: () => arbeitnowConnector(),
  weworkremotely: () => weWorkRemotelyConnector(),
};

function boardConnector(board: Board): Connector {
  switch (board.kind) {
    case "greenhouse":
      return greenhouseConnector(board);
    case "lever":
      return leverConnector(board);
    case "ashby":
      return ashbyConnector(board);
    case "workday":
      return workdayConnector(board);
  }
}

/**
 * Every connector the settings turn on: the free boards in D1 order, then the boards the user added, then the boards
 * of the listed companies. A board that appears twice (same id) is read once; the first one wins.
 * Web-search companies are not connectors; the runner handles them.
 */
export function buildConnectors(search: Settings["search"], registry: CompanyEntry[] = COMPANY_REGISTRY): Connector[] {
  const connectors: Connector[] = [];
  for (const id of REMOTE_SOURCE_IDS) {
    if (search.sources[id]) connectors.push(FREE_CONNECTORS[id]());
  }
  const seen = new Set<string>(connectors.map((connector) => connector.id.toLowerCase()));
  const boards = [...search.boards.filter((board) => board.enabled), ...resolveCompanies(search.companies, registry).boards];
  for (const board of boards) {
    const connector = boardConnector(board);
    const key = connector.id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    connectors.push(connector);
  }
  return connectors;
}
