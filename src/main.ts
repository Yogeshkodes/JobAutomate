import { serve } from "@hono/node-server";
import { resolvePaths } from "./config/paths.js";
import { loadSecrets } from "./config/secrets.js";
import { loadSettings } from "./config/settings.js";
import { openDb } from "./db/db.js";
import { JobRepo } from "./db/jobs.js";
import type { PipelineDeps } from "./pipeline/processJob.js";
import { emptyProfile } from "./profile/schema.js";
import { loadProfile } from "./profile/store.js";
import { createApp, runDailySweep } from "./web/app.js";
import { Vault } from "./accounts/vault.js";
import { createAppBrowser, createFetchFn, createServices, parsePort } from "./wiring.js";

const HOST = "127.0.0.1";
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

const port = parsePort(process.env["JOBAUTOMATE_PORT"]);
const paths = resolvePaths();
const db = openDb(paths.dbFile);

// Read from disk on every call so edits on the setup page apply to the next job without a restart.
const getProfile = () => loadProfile(paths) ?? emptyProfile();
const getSettings = () => loadSettings(paths);

const services = createServices(loadSecrets(paths), getProfile, getSettings);

// Chromium only starts when the first job with an application form needs it.
const browser = createAppBrowser(paths, getSettings);

const pipelineDeps: PipelineDeps = {
  repo: new JobRepo(db),
  ai: services.ai,
  sender: services.sender,
  paths,
  getProfile,
  getSettings,
  now: () => new Date(),
  openPage: browser.openPage,
  vault: new Vault(paths),
  mail: services.mail,
  getSecrets: () => loadSecrets(paths),
};

const app = createApp({
  ...pipelineDeps,
  fetchFn: createFetchFn(),
  onSecretsChanged: services.onSecretsChanged,
  allowedHosts: [`${HOST}:${port}`, `localhost:${port}`],
});

let sweeping = false;
async function sweep(): Promise<void> {
  if (sweeping) return;
  sweeping = true;
  try {
    const rechecked = await runDailySweep(pipelineDeps);
    if (rechecked > 0) console.log(`Daily sweep: re-checked ${rechecked} job(s) that were waiting on the daily cap.`);
  } catch (err) {
    console.error(`Daily sweep failed (${err instanceof Error ? err.name : typeof err}).`);
  } finally {
    sweeping = false;
  }
}

const server = serve({ fetch: app.fetch, hostname: HOST, port }, () => {
  console.log(`JobAutomate is running at http://${HOST}:${port}`);
  console.log(`Data folder: ${paths.dataDir}`);
  void sweep();
});

server.on("error", (err: NodeJS.ErrnoException) => {
  console.error(
    err.code === "EADDRINUSE"
      ? `Port ${port} is already in use. Stop the other program or set JOBAUTOMATE_PORT to a free port.`
      : `The server could not start (${err.code ?? err.name}).`,
  );
  process.exit(1);
});

const timer = setInterval(() => void sweep(), SWEEP_INTERVAL_MS);

let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(timer);
  const browserClosed = browser.close().catch((err: unknown) => {
    console.error(`The browser did not close cleanly (${err instanceof Error ? err.name : typeof err}).`);
  });
  server.close(() => {
    void browserClosed.then(() => {
      db.close();
      process.exit(0);
    });
  });
  // Open browser connections can keep close() waiting; do not hang on Ctrl+C.
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
