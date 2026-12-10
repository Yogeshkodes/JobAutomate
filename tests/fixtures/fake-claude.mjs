#!/usr/bin/env node
// Stand-in for the `claude` CLI in tests. Records how it was called into
// <cwd>/last-call.json, then plays the scenario named by FAKE_CLAUDE_SCENARIO or <cwd>/scenario.txt.
// A scenario may end in ":<ms>" to wait that long before answering (used by the queue test).
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const cwd = process.cwd();
const scenarioFile = join(cwd, "scenario.txt");
const rawScenario =
  process.env.FAKE_CLAUDE_SCENARIO ?? (existsSync(scenarioFile) ? readFileSync(scenarioFile, "utf8").trim() : "ok-json");
const [scenario, param] = rawScenario.split(":");
// For "limit-at" the parameter is the reset time in epoch seconds, and for "retry-hang" the retry
// error category; neither is a delay.
const delayMs = scenario === "limit-at" || scenario === "retry-hang" ? 0 : Number(param ?? 0);

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
};
const model = flag("--model") ?? "";
const systemPromptFile = flag("--system-prompt-file");

const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const init = () => emit({ type: "system", subtype: "init", session_id: "fake", model, tools: [] });
const result = (fields) =>
  emit({ type: "result", subtype: "success", is_error: false, session_id: "fake", stop_reason: "end_turn", ...fields });
const errorResult = (text, subtype = "success") =>
  emit({ type: "result", subtype, is_error: true, session_id: "fake", result: text });
const assistant = (content, extra = {}) =>
  emit({ type: "assistant", message: { role: "assistant", content, ...extra }, parent_tool_use_id: null, session_id: "fake" });
const toolResult = (id, content, toolUseResult) =>
  emit({
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] },
    parent_tool_use_id: null,
    session_id: "fake",
    ...(toolUseResult === undefined ? {} : { tool_use_result: toolUseResult }),
  });
const apiRetry = (error) =>
  emit({ type: "system", subtype: "api_retry", attempt: 1, max_retries: 10, retry_delay_ms: 1000, error_status: 429, error });

let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdin += chunk;
});
process.stdin.on("end", () => {
  writeFileSync(
    join(cwd, "last-call.json"),
    JSON.stringify({
      argv,
      envKeys: Object.keys(process.env),
      stdin,
      systemPrompt: systemPromptFile && existsSync(systemPromptFile) ? readFileSync(systemPromptFile, "utf8") : null,
      pid: process.pid,
    }),
  );
  appendFileSync(join(cwd, "calls.log"), `start ${model}\n`);
  setTimeout(play, delayMs);
});

function finish(code = 0) {
  appendFileSync(join(cwd, "calls.log"), `end ${model}\n`);
  process.exitCode = code;
}

function play() {
  switch (scenario) {
    case "ok-json":
      init();
      assistant([{ type: "text", text: "Done." }]);
      result({ result: "Done.", structured_output: { fitScore: 80, company: "Acme" } });
      return finish();
    case "ok-text":
      init();
      result({ result: "plain answer" });
      return finish();
    case "noise":
      process.stdout.write("Warning: something on stdout that is not JSON\n");
      init();
      process.stdout.write("{not json either\n\n");
      result({ result: "Done.", structured_output: { ok: true } });
      process.stdout.write("trailing noise");
      return finish();
    case "web":
      init();
      assistant([{ type: "tool_use", id: "tu1", name: "WebSearch", input: { query: "jobs at acme" } }]);
      toolResult("tu1", "Links: [{\"title\":\"Acme careers\",\"url\":\"https://acme.example/jobs/1\"}]", {
        query: "jobs at acme",
        results: [{ tool_use_id: "srv1", content: [{ title: "Acme job 2", url: "https://acme.example/jobs/2" }] }],
      });
      assistant([{ type: "tool_use", id: "tu2", name: "WebSearch", input: { query: "acme engineer" } }]);
      toolResult("tu2", [{ type: "text", text: "See http://beta.example/careers/3." }]);
      assistant([{ type: "tool_use", id: "tu3", name: "WebFetch", input: { url: "https://gamma.example/listing" } }]);
      toolResult("tu3", "Apply at https://gamma.example/apply/4, or email us.");
      assistant([{ type: "tool_use", id: "tu4", name: "Other", input: {} }]);
      toolResult("tu4", "Not a web tool: https://ignored.example/x");
      assistant([{ type: "text", text: "JOB https://acme.example/jobs/1 | Acme | Engineer" }]);
      result({ result: "JOB https://acme.example/jobs/1 | Acme | Engineer\nJOB https://made-up.example/9 | Nope | Dev" });
      return finish();
    case "refusal":
      init();
      assistant([{ type: "text", text: "I can't help with that." }], { stop_reason: "refusal" });
      result({ result: "I can't help with that.", stop_reason: "refusal" });
      return finish();
    case "limit":
      init();
      errorResult("You've hit your 5-hour limit · resets 3:30pm");
      return finish(1);
    case "limit-no-reset":
      init();
      errorResult("Claude usage limit reached.");
      return finish(1);
    case "limit-at":
      init();
      errorResult(`Claude AI usage limit reached|${param}`);
      return finish(1);
    case "not-logged-in":
      init();
      apiRetry("authentication_failed");
      errorResult("Invalid API key · Please run /login");
      return finish(1);
    case "hang":
      init();
      setInterval(() => {}, 1000);
      return;
    case "retry-hang":
      // A real limit: the CLI reports a retry and keeps retrying, with no result line.
      init();
      apiRetry(param);
      setInterval(() => {}, 1000);
      return;
    case "crash":
      process.stderr.write("boom\n");
      return finish(1);
    default:
      process.stderr.write(`unknown scenario ${scenario}\n`);
      return finish(2);
  }
}
