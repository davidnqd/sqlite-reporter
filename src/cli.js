// Reads the store: recent runs, a run's failures, or one failure in full. Every command caps its
// output, so what it prints stays small enough for an agent's context. A run is named by its id in
// the shared database, or by the first 8 characters of its file's UUID when it has its own file.

import { dirname } from "node:path";
import { clearStore, dbPath, readRuns } from "./store.js";
import { failureLine, rerunCommand, summaryLine } from "./format.js";

const USAGE = `usage: sqlite-reporter <command>
  runs [--limit N]        recent runs of this directory (default 10)
  show [run]              the failures of a run (default: the latest here)
  detail <run> <#>        one failure in full, with the command that reruns it
  detail <run> <#> --full without the line cap
  clear                   delete the database and its run files (every project sharing it)`;

const DETAIL_LINES = 60;

/** The run named `label`, or the latest when `label` is undefined; null when there is none. */
const pick = (runs, label) => (label === undefined ? runs[0] : runs.find((run) => run.label === label)) ?? null;

export function main(args, { project = process.cwd(), out = console.log, path = dbPath() } = {}) {
  const [command, ...rest] = args;
  const flag = (name) => rest.includes(name);
  const option = (name, fallback) => {
    const at = rest.indexOf(name);
    return at >= 0 ? Number(rest[at + 1]) : fallback;
  };
  const positional = rest.filter((arg, i) => !arg.startsWith("--") && !rest[i - 1]?.startsWith("--limit"));
  if (command === "clear") {
    const removed = clearStore(path);
    out(removed ? `cleared ${removed} database${removed === 1 ? "" : "s"} in ${dirname(path)}` : `nothing to clear in ${dirname(path)}`);
    return 0;
  }
  if (!["runs", "show", "detail"].includes(command)) {
    out(USAGE);
    return command === undefined || command === "help" || command === "--help" ? 0 : 2;
  }

  const { runs, close } = readRuns(path, project);
  try {
    if (command === "runs") {
      if (runs.length === 0) return (out("no runs here"), 0);
      for (const run of runs.slice(0, option("--limit", 10))) {
        out(`${run.started_at.slice(0, 16).replace("T", " ")} ${summaryLine(run).replace(/ · detail: .*$/, "")}`);
      }
      return 0;
    }

    if (command === "show") {
      const run = pick(runs, positional[0]);
      if (!run) return (out("no such run"), 1);
      const failures = run.db.prepare("SELECT * FROM results WHERE run_id = ? AND status = 'fail' ORDER BY n LIMIT 50").all(run.id);
      for (const row of failures) out(failureLine(row));
      if (run.fail > failures.length) out(`+${run.fail - failures.length} more`);
      out(summaryLine(run));
      return 0;
    }

    const [label, n] = [positional[0], Number(positional[1])];
    if (label === undefined || !Number.isInteger(n)) return (out(USAGE), 2);
    const run = pick(runs, label);
    const row = run?.db.prepare("SELECT * FROM results WHERE run_id = ? AND n = ?").get(run.id, n);
    if (!row) return (out(`no failure #${n} in run ${label}`), 1);
    out(failureLine(row));
    const lines = String(row.detail ?? "").split("\n");
    const shown = flag("--full") ? lines : lines.slice(0, DETAIL_LINES);
    out(shown.join("\n"));
    if (shown.length < lines.length) out(`+${lines.length - shown.length} more lines: add --full`);
    if (row.file) out(`rerun: ${rerunCommand(row)}`);
    return 0;
  } finally {
    close();
  }
}
