// Runs the server (restarts on change) and the Tailwind watcher together; stops both on exit.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const tailwindBin = path.join(path.dirname(require.resolve("@tailwindcss/cli/package.json")), "dist", "index.mjs");

const children = [
  spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", "tsx", "--watch", "src/main.ts"], {
    stdio: "inherit",
  }),
  spawn(process.execPath, [tailwindBin, "-i", "src/web/styles/app.css", "-o", "dist/public/app.css", "--watch=always"], {
    stdio: "inherit",
  }),
];

let stopping = false;
function stopAll(code) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill();
  process.exitCode = code;
}

for (const child of children) child.on("exit", (code) => stopAll(code ?? 0));
process.on("SIGINT", () => stopAll(0));
process.on("SIGTERM", () => stopAll(0));
