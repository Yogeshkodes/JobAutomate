import path from "node:path";
import { serve } from "@hono/node-server";
import { createClaudeCodeChecker } from "./ai/claudeCode/check.js";
import { createClaudeCodeRunner } from "./ai/claudeCode/run.js";
import { resolvePaths } from "./config/paths.js";
import { loadSecrets, saveSecrets, type Secrets } from "./config/secrets.js";
import { loadSettings } from "./config/settings.js";
import { openDb } from "./db/db.js";
import { JobRepo } from "./db/jobs.js";
import { drainPipeline, type PipelineDeps } from "./pipeline/processJob.js";
import { PortalTaskRepo } from "./portal/tasks.js";
import { emptyProfile } from "./profile/schema.js";
import { loadProfile } from "./profile/store.js";
import { createApp } from "./web/app.js";
import { Vault } from "./accounts/vault.js";
import {
  createAppBrowser,
  createFetchFn,
  createLimitNotice,
  createLiveFactories,
  createPortalApiDeps,
  createSearchRuntime,
  createServices,
  createTelegramRuntime,
  parsePort,
  recoverAtStartup,
  runPeriodicSweep,
  type PortalPipelineDeps,
} from "./wiring.js";

const HOST = "127.0.0.1";
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
// How long shutdown waits for a running job (a form mid-submit) before it stops anyway.
const DRAIN_TIMEOUT_MS = 30_000;
// How long shutdown waits for a search run in flight before it moves on to draining the pipeline.
const SEARCH_STOP_GRACE_MS = 10_000;
// How long shutdown waits for the Telegram loop and a message in flight to end after the pipeline drained.
const TELEGRAM_STOP_GRACE_MS = 5_000;
const EXIT_DEADLINE_MS = DRAIN_TIMEOUT_MS + 10_000;

const port = parsePort(process.env["JOBAUTOMATE_PORT"]);
const paths = resolvePaths();
const db = openDb(paths.dbFile);

// Read from disk on every call so edits on the setup page apply to the next job without a restart.
const getProfile = () => loadProfile(paths) ?? emptyProfile();
const getSettings = () => loadSettings(paths);

// Subscription mode runs the local `claude` command here, one call at a time, in an empty folder of its own.
// The limit notice is sent through Telegram, which is created further down.
const limitNotice = createLimitNotice();
const claudeCodeWorkDir = path.join(paths.dataDir, "claude-code-workdir");
const claudeCode = createClaudeCodeRunner({
  command: () => getSettings().ai.claudeCommand,
  workDir: claudeCodeWorkDir,
  log: (line) => console.error(line),
  onLimit: (resetAt) => limitNotice.onLimit(resetAt),
});
// Also tells the runner to refuse calls while Claude Code is logged in with an API key.
const claudeCodeCheck = createClaudeCodeChecker({ runner: claudeCode, getSettings, workDir: claudeCodeWorkDir });

const services = createServices(
  loadSecrets(paths),
  getProfile,
  getSettings,
  createLiveFactories(undefined, { runner: claudeCode }),
);

// Chromium only starts when the first job with an application form needs it.
const browser = createAppBrowser(paths, getSettings);

const repo = new JobRepo(db);
const portalTasks = new PortalTaskRepo(db);

const basePipelineDeps: PortalPipelineDeps = {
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
  portalTasks,
};

// Auto search: its tables, polite HTTP client, sources and timer. Nothing runs until the scheduler is
// started below, and with search off in the settings a run makes no request at all.
// The daily digest of found jobs goes out through the bot below; the first tick is minutes after startup.
const searchRuntime = createSearchRuntime({
  pipeline: basePipelineDeps,
  db,
  searchAi: services.searchAi,
  sendDigest: (text) => telegram.sendText(text),
});

// Every other place the pipeline runs (web page, Telegram, portal) shares one repo for found jobs, so
// the "listing only" apply rule of Himalayas and Jobicy jobs holds there too.
const pipelineDeps: PortalPipelineDeps = { ...basePipelineDeps, searchHits: searchRuntime.repo };

// A form or portal row left "submitting" means the last run stopped mid-submit: it may have gone through.
// A portal task that was already handed to the browser extension is failed too, and never re-run on its own.
const recovered = recoverAtStartup(pipelineDeps);
if (recovered.interruptedSubmits > 0) {
  console.log(`${recovered.interruptedSubmits} application submit(s) were interrupted when the app last stopped. They are marked unconfirmed; check them on the job page.`);
}
if (recovered.interruptedPortalTasks > 0) {
  console.log(`${recovered.interruptedPortalTasks} portal application(s) were running when the app last stopped. They are marked failed (portal_interrupted); nothing is re-run on its own.`);
}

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

limitNotice.setSend((text) => telegram.sendText(text));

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
  portal: createPortalApiDeps(pipelineDeps),
  search: { repo: searchRuntime.repo, scheduler: searchRuntime.scheduler },
  claudeCodeCheck,
});

let sweeping = false;
async function sweep(): Promise<void> {
  if (sweeping) return;
  sweeping = true;
  try {
    const { rechecked, portalExpired, failures } = await runPeriodicSweep(pipelineDeps);
    if (rechecked > 0) console.log(`Daily sweep: re-checked ${rechecked} job(s) that were waiting on the daily cap.`);
    if (portalExpired > 0) console.log(`Portal sweep: ${portalExpired} portal task(s) timed out and were not re-run.`);
    for (const failure of failures) console.error(`Sweep failed (${failure}).`);
  } catch (err) {
    console.error(`Sweep failed (${err instanceof Error ? err.name : typeof err}).`);
  } finally {
    sweeping = false;
  }
}

const server = serve({ fetch: app.fetch, hostname: HOST, port }, () => {
  console.log(`JobAutomate is running at http://${HOST}:${port}`);
  console.log(`Data folder: ${paths.dataDir}`);
  // Without the tiny call, to save the subscription limit; the setup page's Check button makes it.
  if (getSettings().ai.mode === "subscription") {
    void claudeCodeCheck.run(false).then((result) => {
      const line = `Claude Code check: ${result.message}`;
      if (result.ok) console.log(line);
      else console.error(line);
    });
  }
  void sweep();
  // Started only once the port is ours: two copies polling one bot token would fight over its updates.
  telegram.start();
  void telegram.sweepNow();
  // Last: the pipeline and the bot are ready, so a found job can be admitted and reported at once.
  searchRuntime.scheduler.start();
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
  // Search stops first: its timer is cancelled at once, so no new run (and no new job) can start.
  const searchStopped = searchRuntime.scheduler.stop();
  // The bot stops taking messages first, so no new job starts while the running one finishes.
  const telegramStopped = telegram.stop();
  console.log("Shutting down: waiting for the running job to finish...");
  // A search run in flight ends before the pipeline drains; if it is slow, the pipeline refuses its next admission.
  const searchGrace = new Promise<"slow">((resolve) => setTimeout(() => resolve("slow"), SEARCH_STOP_GRACE_MS).unref());
  if ((await Promise.race([searchStopped.then(() => "done" as const), searchGrace])) === "slow") {
    console.error("A search run was still going after 10 seconds. Moving on; the pipeline will refuse any job it still finds.");
  }
  if (!(await drainPipeline(DRAIN_TIMEOUT_MS))) {
    console.error("A job was still running after 30 seconds. Stopping anyway; the next start checks it.");
  }
  // The bot loop and any message in flight must be done before the database closes.
  const telegramGrace = new Promise<void>((resolve) => setTimeout(resolve, TELEGRAM_STOP_GRACE_MS).unref());
  await Promise.race([telegramStopped, telegramGrace]);
  // After the drain, so a Claude call of the running job could finish; this ends any call still going.
  try {
    await claudeCode.close();
  } catch (err) {
    console.error(`Claude Code did not stop cleanly (${errorName(err)}).`);
  }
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
