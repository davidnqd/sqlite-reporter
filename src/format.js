// The compact lines the reporter and the CLI print: one per failure, one summary per run.

import { inspect } from "node:util";

export const MAX_SHOWN = 10;
const MAX_MESSAGE = 160;

const clip = (text, max = MAX_MESSAGE) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const value = (v) => inspect(v, { depth: 2, breakLength: Infinity, maxArrayLength: 10, maxStringLength: 60 });

/** The original error of a failed test: node:test wraps it in ERR_TEST_FAILURE with the original as `cause`. */
export const causeOf = (error) => (error?.code === "ERR_TEST_FAILURE" && error.cause !== undefined ? error.cause : error);

/**
 * One line for an error: expected and actual for an assertion that has them, otherwise its name and
 * first line. `mapValue` is applied to expected and actual before they are formatted (to redact them
 * while they are whole).
 */
export function errorLine(error, mapValue = (v) => v) {
  const cause = causeOf(error);
  if (cause === undefined || cause === null) return "failed";
  if (typeof cause !== "object") return clip(String(cause));
  if (cause.code === "ERR_ASSERTION" && "expected" in cause && cause.operator !== "fail") {
    return clip(`expected ${value(mapValue(cause.expected))}, got ${value(mapValue(cause.actual))}`);
  }
  const first = String(cause.message ?? "").split("\n")[0];
  return clip(`${cause.name ?? "Error"}: ${first}`);
}

/** A stack frame inside Node itself (`at Test.run (node:internal/...)`), which never locates a bug in the tests or the code. */
const NODE_FRAME = /^\s*at (?:async )?(?:.*\()?node:/;

/** Text without Node's own stack frames. */
export const withoutNodeFrames = (text) =>
  text
    .split("\n")
    .filter((line) => !NODE_FRAME.test(line))
    .join("\n");

/** The error line in what a test file wrote to stderr as it failed to load (`SyntaxError: ...`), or null. */
export const loadErrorLine = (stderr) =>
  stderr
    .split("\n")
    .map((line) => line.trim())
    .find((line) => /^[A-Za-z]*(Error|Exception)\b/.test(line)) ?? null;

/** The full text of an error: its stack (which carries an assertion's diff) without Node's own frames, or its inspection. */
export function errorDetail(error) {
  const cause = causeOf(error);
  if (cause === undefined || cause === null) return null;
  if (typeof cause === "object" && typeof cause.stack === "string") return withoutNodeFrames(cause.stack);
  return inspect(cause, { depth: 4 });
}

/** A failure line: `FAIL #2 test/a.test.js:5 name: expected 1, got 2`. */
export const failureLine = (r) => `FAIL #${r.n} ${r.file ?? "?"}${r.line ? `:${r.line}` : ""} ${r.name}: ${r.message}`;

const BIN = "sqlite-reporter";

/** The summary line of a run, named by its `label` (or `id`). A failing run ends with where to look
 *  next: `detail` when its failure lines were printed, `show` when they were not (`quiet`). A run
 *  that never finished (its process died) is `incomplete`, with what it recorded. A run the store
 *  could not record (`notRecorded`, the reason) has no label and says why. */
export function summaryLine(run, { quiet = false } = {}) {
  const label = run.label ?? run.id ?? null;
  const finished = run.duration_ms !== null && run.duration_ms !== undefined;
  const parts = [finished ? (run.fail ? "fail" : "ok") : "incomplete"];
  if (run.fail) parts.push(`${run.fail} failed`);
  parts.push(`${run.pass} passed`);
  if (run.skip) parts.push(`${run.skip} skipped`);
  if (run.todo) parts.push(`${run.todo} todo`);
  if (finished) parts.push(`${(run.duration_ms / 1000).toFixed(1)}s`);
  if (run.notRecorded) {
    parts.push(`not recorded: ${run.notRecorded}`);
    return parts.join(" · ");
  }
  parts.push(`run ${label}`);
  if (run.fail) parts.push(quiet ? `failures: ${BIN} show ${label}` : `detail: ${BIN} detail ${label} <#>`);
  return parts.join(" · ");
}

/** A word quoted for a POSIX shell. */
const shellQuote = (text) => `'${String(text).replaceAll("'", "'\\''")}'`;

/** The command that reruns one test with Node's detailed reporter, or the whole file when the file itself failed. */
export function rerunCommand(r) {
  if (r.name === r.file) return `node --test --test-reporter=spec ${shellQuote(r.file)}`;
  // Escapes only regex syntax: RegExp.escape also escapes spaces and a leading letter (`\x20`), which is correct but hard to read.
  const pattern = `^${r.name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}$`;
  return `node --test --test-reporter=spec --test-name-pattern=${shellQuote(pattern)} ${shellQuote(r.file)}`;
}
