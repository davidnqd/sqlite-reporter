// A node:test reporter: records every test of a run in the store and prints only the failures
// (at most MAX_SHOWN) and one summary line. Use: node --test --test-reporter=sqlite-reporter
//
// Each result is written as its test finishes, so a run that dies keeps what it finished, and only
// the lines to print are held in memory. If the store fails (a path that cannot be written, a file
// that is not a database), the run still prints its failures and says it was not recorded.
//
// Only leaf tests count: a suite, or a test with subtests, is reported by its subtests, unless it
// failed on its own (a failing hook). A test file that fails to load is reported as one failure,
// with the error it wrote to stderr.

import { relative, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { dbPath, openRun, pruneRunFiles, redactor } from "./store.js";
import { MAX_SHOWN, causeOf, errorDetail, errorLine, failureLine, loadErrorLine, summaryLine, withoutNodeFrames } from "./format.js";

/** Whether `SQLITE_REPORTER_QUIET` asks for the summary line only: any value but empty, `0` or `false`. */
export const isQuiet = (value) => value !== undefined && !["", "0", "false"].includes(value.trim().toLowerCase());

/** How much of a test file's stderr is kept, to explain the file failing to load. */
const MAX_STDERR = 8000;

export default async function* reporter(source) {
  const started = Date.now();
  const project = process.cwd();
  const redact = redactor();
  const counts = { pass: 0, fail: 0, skip: 0, todo: 0 };
  const shown = [];
  const stderr = new Map();
  // A test whose subtests reported is a parent: `parents` holds file and nesting levels with children seen.
  const parents = new Set();

  // The store is best effort: the first error stops recording, never the run.
  let run = null;
  let notRecorded = null;
  const record = (action) => {
    if (notRecorded) return;
    try {
      action();
    } catch (error) {
      notRecorded = String(error?.message ?? error).split("\n")[0];
      try {
        run?.close();
      } catch {
        // already failing; the reason above is the one to report
      }
      run = null;
    }
  };

  record(() => {
    const path = dbPath();
    pruneRunFiles(path);
    run = openRun(path, { project, started_at: new Date(started).toISOString() });
  });
  try {
    for await (const { type, data } of source) {
      if (type === "test:stderr") {
        // stderr names the file as given on the command line, test events by its absolute path.
        const fileKey = data.file ? resolve(project, data.file) : null;
        const kept = stderr.get(fileKey) ?? "";
        // Without colors: a runner on a color terminal sets FORCE_COLOR for its test files.
        if (fileKey && kept.length < MAX_STDERR) stderr.set(fileKey, (kept + stripVTControlCharacters(data.message)).slice(0, MAX_STDERR));
        continue;
      }
      if (type !== "test:pass" && type !== "test:fail") continue;
      const fileKey = data.file ?? "";
      if (data.nesting > 0) parents.add(`${fileKey}\0${data.nesting - 1}`);
      const key = `${fileKey}\0${data.nesting}`;
      const isParent = parents.delete(key) || data.details?.type === "suite";
      // A parent counts only when it failed on its own (a hook), not because a subtest did.
      if (isParent && (type === "test:pass" || data.details?.error?.failureType === "subtestsFailed")) continue;

      // As in Node's own counts, a todo or skipped test is never a failure, even when its body fails.
      const status = data.todo !== undefined ? "todo" : data.skip !== undefined ? "skip" : type === "test:fail" ? "fail" : "pass";
      counts[status]++;
      const file = data.file ? relative(project, data.file) : null;
      const row = {
        n: null,
        file,
        line: data.line ?? null,
        name: data.file && data.name === data.file ? file : redact(data.name),
        status,
        duration_ms: data.details?.duration_ms ?? null,
        message: null,
        detail: null,
      };
      if (status === "fail") {
        row.n = counts.fail;
        const error = data.details?.error;
        const loadOutput =
          data.nesting === 0 && data.file && typeof causeOf(error) === "string" ? stderr.get(resolve(project, data.file)) : undefined;
        if (loadOutput) {
          // The file failed outside any test (a syntax error, a bad import, a throw at the top level).
          row.message = redact(loadErrorLine(loadOutput) ?? errorLine(error));
          row.detail = redact(withoutNodeFrames(loadOutput));
        } else {
          row.message = redact(errorLine(error, redact.value));
          row.detail = redact(errorDetail(error));
        }
        if (shown.length < MAX_SHOWN) shown.push(failureLine(row));
      }
      record(() => run.add(row));
    }
    record(() => run.finish({ duration_ms: Date.now() - started, ...counts }));
  } finally {
    record(() => run?.close());
  }

  const label = notRecorded ? null : run.label;
  const summary = { label, notRecorded, duration_ms: Date.now() - started, ...counts };
  const quiet = isQuiet(process.env.SQLITE_REPORTER_QUIET);
  if (!quiet) {
    for (const line of shown) yield `${line}\n`;
    if (counts.fail > shown.length) yield `+${counts.fail - shown.length} more${label ? `: sqlite-reporter show ${label}` : ""}\n`;
  }
  yield `${summaryLine(summary, { quiet })}\n`;
}
