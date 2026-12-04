import { serve } from "@hono/node-server";
import { resolvePaths } from "./config/paths.js";
import { loadSecrets, saveSecrets, type Secrets } from "./config/secrets.js";
import { loadSettings } from "./config/settings.js";
import { openDb } from "./db/db.js";
import { JobRepo } from "./db/jobs.js";
import { drainPipeline, recoverInterruptedSubmits, type PipelineDeps } from "./pipeline/processJob.js";
import { emptyProfile } from "./profile/schema.js";
import { loadProfile } from "./profile/store.js";
import { createApp, runDailySweep } from "./web/app.js";
import { Vault } from "./accounts/vault.js";
import { createAppBrowser, createFetchFn, createServices, createTelegramRuntime, parsePort } from "./wiring.js";

const HOST = "127.0.0.1";
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
// How long shutdown waits for a running job (a form mid-submit) before it stops anyway.
const DRAIN_TIMEOUT_MS = 30_000;
// How long shutdown waits for the Telegram loop and a message in flight to end after the pipeline drained.
const TELEGRAM_STOP_GRACE_MS = 5_000;
const EXIT_DEADLINE_MS = DRAIN_TIMEOUT_MS + 10_000;

const port = parsePort(process.env["JOBAUTOMATE_PORT"]);
const paths = resolvePaths();
const db = openDb(paths.dbFile);

// Read from disk on every call so edits on the setup page apply to the next job without a restart.
const getProfile = () => loadProfile(paths) ?? emptyProfile();
const getSettings = () => loadSettings(paths);

const services = createServices(loadSecrets(paths), getProfile, getSettings);

// Chromium only starts when the first job with an application form needs it.
const browser = createAppBrowser(paths, getSettings);

const repo = new JobRepo(db);
// A form row left "submitting" means the last run stopped mid-submit: it may have gone through.
const interrupted = recoverInterruptedSubmits(repo);
if (interrupted > 0) {
  console.log(`${interrupted} form submit(s) were interrupted when the app last stopped. They are marked unconfirmed; check them on the job page.`);
}

const pipelineDeps: PipelineDeps = {
  repo,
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
  // Fire and forget: a click on the web page never waits for Telegram.
  onStateChange: (job) => telegram.onStateChange(job),
};

const fetchFn = createFetchFn();

// The bot loop, the notifier and its 15-minute sweep. Without a bot token they only expire stale jobs.
const telegram = createTelegramRuntime({
  paths,
  pipeline: pipelineDeps,
  fetchFn,
  getSecrets: () => loadSecrets(paths),
  saveSecrets: (secrets) => {
    saveSecrets(paths, secrets);
    onSecretsChanged(secrets);
  },
});

/** Saving secrets on the setup page rebuilds the AI, sender and inbox reader, and the bot if its token changed. */
function onSecretsChanged(secrets: Secrets): void {
  services.onSecretsChanged(secrets);
  telegram.onSecretsChanged(secrets);
}

const app = createApp({
  ...pipelineDeps,
  fetchFn,
  onSecretsChanged,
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
  // Started only once the port is ours: two copies polling one bot token would fight over its updates.
  telegram.start();
  void telegram.sweepNow();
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

const errorName = (err: unknown): string => (err instanceof Error ? err.name : typeof err);

let shuttingDown = false;
/**
 * Stops taking new work, lets the running job finish (a form mid-submit records its outcome), and
 * only then closes the browser and the database. The inbox reader holds no connection between
 * polls, so a finished job leaves nothing open there.
 */
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(timer);
  // Last resort if closing hangs; a run cut off here is marked unconfirmed on the next start.
  setTimeout(() => process.exit(1), EXIT_DEADLINE_MS).unref();
  // No new connections; open keep-alive ones may still post, and the pipeline refuses that work.
  server.close();
  // The bot stops taking messages first, so no new job starts while the running one finishes.
  const telegramStopped = telegram.stop();
  console.log("Shutting down: waiting for the running job to finish...");
  if (!(await drainPipeline(DRAIN_TIMEOUT_MS))) {
    console.error("A job was still running after 30 seconds. Stopping anyway; the next start checks it.");
  }
  // The bot loop and any message in flight must be done before the database closes.
  const telegramGrace = new Promise<void>((resolve) => setTimeout(resolve, TELEGRAM_STOP_GRACE_MS).unref());
  await Promise.race([telegramStopped, telegramGrace]);
  try {
    await browser.close();
  } catch (err) {
    console.error(`The browser did not close cleanly (${errorName(err)}).`);
  }
  try {
    db.close();
  } catch (err) {
    console.error(`The database did not close cleanly (${errorName(err)}).`);
  }
  process.exit(0);
}
const onSignal = (): void => void shutdown();
process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);
// Closing the terminal window sends SIGHUP (also on Windows).
process.on("SIGHUP", onSignal);
