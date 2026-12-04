import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type FixtureSubmission = {
  path: string;
  fields: Record<string, string | string[]>;
  files: string[];
};

/** One request the server received, for tests that check what a client sent (headers are lowercased by Node). */
export type FixtureRequest = {
  method: string;
  /** Path and query, as sent. */
  url: string;
  headers: Record<string, string | string[] | undefined>;
};

export type FixtureServer = {
  url(path: string): string;
  close(): Promise<void>;
  submissions: FixtureSubmission[];
  /** Every request received, in order (robots.txt requests included). */
  requests: FixtureRequest[];
  /** Serve `/robots.txt` from `tests/fixtures/sites/search-robots/<name>.txt`; null (default) answers 404. */
  robots: string | null;
  /** When set, `/robots.txt` answers with this status and no body (takes priority over `robots`). */
  robotsStatus: number | null;
};

const sitesDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "fixtures",
  "sites",
);

const contentTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

/** Maps a URL path to a file inside the sites dir, or null if it escapes or is missing. */
function resolveFixtureFile(urlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  const relative = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  const full = path.resolve(sitesDir, relative);
  if (full !== sitesDir && !full.startsWith(sitesDir + path.sep)) return null;
  try {
    return fs.statSync(full).isFile() ? full : null;
  } catch {
    return null;
  }
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function parseForm(
  body: Buffer,
  contentType: string,
): Promise<Pick<FixtureSubmission, "fields" | "files">> {
  const fields: Record<string, string | string[]> = {};
  const files: string[] = [];
  // Node's built-in Request parses both multipart and urlencoded bodies.
  const form = await new Request("http://fixture.local/", {
    method: "POST",
    headers: { "content-type": contentType },
    body: new Uint8Array(body),
  }).formData();
  for (const [key, value] of form.entries()) {
    if (typeof value === "string") {
      const existing = fields[key];
      if (existing === undefined) fields[key] = value;
      else fields[key] = Array.isArray(existing) ? [...existing, value] : [existing, value];
    } else if (value.name) {
      // An empty file input is sent with an empty filename; that is "no file".
      files.push(value.name);
    }
  }
  return { fields, files };
}

/** The page named by the posted form's data-success attribute; default thanks.html. */
function successPageFor(postedPath: string): string {
  const file = resolveFixtureFile(postedPath);
  if (file) {
    const html = fs.readFileSync(file, "utf8");
    const match = /<form\b[^>]*\bdata-success\s*=\s*["']([^"']+)["']/i.exec(html);
    if (match?.[1]) return match[1];
  }
  return "thanks.html";
}

function sendFile(res: http.ServerResponse, file: string): void {
  const type = contentTypes[path.extname(file).toLowerCase()] ?? "application/octet-stream";
  res.writeHead(200, { "content-type": type });
  res.end(fs.readFileSync(file));
}

const searchRobotsDir = path.join(sitesDir, "search-robots");
const ETAG = '"fixture-v1"';
const LAST_MODIFIED = "Wed, 01 Dec 2027 00:00:00 GMT";

type SearchRouteState = { robots: string | null; robotsStatus: number | null };

/**
 * Routes that imitate job-source behaviour for the search HTTP client tests. Returns true when it answered.
 *  - /robots.txt            robots file named by state.robots, or state.robotsStatus, else 404
 *  - /etag, /lastmod        200 with ETag / Last-Modified; 304 when the client sends the matching validator
 *  - /status/<code>         that status; ?retry-after=<value> adds a Retry-After header
 *  - /slow?ms=N             answers 200 after N ms
 *  - /big?bytes=N           200 with N bytes of text
 */
function handleSearchRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  query: URLSearchParams,
  state: SearchRouteState,
): boolean {
  if (pathname === "/robots.txt") {
    if (state.robotsStatus !== null) {
      res.writeHead(state.robotsStatus, { "content-type": "text/plain; charset=utf-8" });
      res.end();
      return true;
    }
    if (state.robots !== null) {
      const file = path.join(searchRobotsDir, `${path.basename(state.robots)}.txt`);
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end(fs.readFileSync(file));
      return true;
    }
    notFound(res);
    return true;
  }
  if (pathname === "/etag" || pathname === "/lastmod") {
    const validator =
      pathname === "/etag"
        ? { header: "etag", value: ETAG, request: "if-none-match" }
        : { header: "last-modified", value: LAST_MODIFIED, request: "if-modified-since" };
    if (req.headers[validator.request] === validator.value) {
      res.writeHead(304, { [validator.header]: validator.value });
      res.end();
      return true;
    }
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", [validator.header]: validator.value });
    res.end(JSON.stringify({ path: pathname }));
    return true;
  }
  const statusMatch = /^\/status\/(\d{3})$/.exec(pathname);
  if (statusMatch?.[1]) {
    const headers: Record<string, string> = { "content-type": "text/plain; charset=utf-8" };
    const retryAfter = query.get("retry-after");
    if (retryAfter !== null) headers["retry-after"] = retryAfter;
    res.writeHead(Number(statusMatch[1]), headers);
    res.end(statusMatch[1] === "200" ? "ok" : "");
    return true;
  }
  if (pathname === "/slow") {
    const ms = Number(query.get("ms") ?? "0");
    setTimeout(() => {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("slow");
    }, ms);
    return true;
  }
  if (pathname === "/big") {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("x".repeat(Number(query.get("bytes") ?? "0")));
    return true;
  }
  return false;
}

function notFound(res: http.ServerResponse): void {
  res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
  res.end("Not found");
}

export async function startFixtureServer(): Promise<FixtureServer> {
  const submissions: FixtureSubmission[] = [];
  const requests: FixtureRequest[] = [];
  const state: SearchRouteState = { robots: null, robotsStatus: null };

  const server = http.createServer((req, res) => {
    void (async () => {
      const parsedUrl = new URL(req.url ?? "/", "http://fixture.local");
      const pathname = parsedUrl.pathname;
      requests.push({ method: req.method ?? "GET", url: `${pathname}${parsedUrl.search}`, headers: { ...req.headers } });

      if (req.method === "POST") {
        const body = await readBody(req);
        const contentType = req.headers["content-type"] ?? "application/x-www-form-urlencoded";
        const { fields, files } = await parseForm(body, contentType);
        submissions.push({ path: pathname, fields, files });
        const success = resolveFixtureFile(`/${successPageFor(pathname)}`);
        if (success) sendFile(res, success);
        else notFound(res);
        return;
      }

      // A real HTTP redirect, for tests that check where the browser is sent: /redirect?to=<url>.
      if (req.method === "GET" && pathname === "/redirect") {
        const to = new URL(req.url ?? "/", "http://fixture.local").searchParams.get("to");
        if (to) {
          res.writeHead(302, { location: to });
          res.end();
          return;
        }
      }

      if (req.method === "GET" && handleSearchRoutes(req, res, pathname, parsedUrl.searchParams, state)) return;

      const file = req.method === "GET" || req.method === "HEAD" ? resolveFixtureFile(pathname) : null;
      if (file) sendFile(res, file);
      else notFound(res);
    })().catch((error: unknown) => {
      if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      res.end(`Fixture server error: ${error instanceof Error ? error.message : String(error)}`);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;

  return {
    submissions,
    requests,
    get robots() {
      return state.robots;
    },
    set robots(name: string | null) {
      state.robots = name;
    },
    get robotsStatus() {
      return state.robotsStatus;
    },
    set robotsStatus(code: number | null) {
      state.robotsStatus = code;
    },
    url: (p) => `http://127.0.0.1:${port}${p.startsWith("/") ? p : `/${p}`}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
