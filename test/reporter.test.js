import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openStore, runFiles } from "../src/store.js";
import { main } from "../src/cli.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const reporter = join(root, "src", "reporter.js");
// node:test marks its child processes with NODE_TEST_CONTEXT, which turns a nested `node --test`
// into a sub-run that never calls its reporter; the fixture runs must start clean.
const { NODE_TEST_CONTEXT: _context, ...cleanEnv } = process.env;

/** Runs node --test on fixture files with the reporter and a fresh database. */
const run = (files, env = {}) => {
  const db = join(mkdtempSync(join(tmpdir(), "nts-")), "results.db");
  const result = spawnSync(process.execPath, ["--test", `--test-reporter=${reporter}`, ...files.map((f) => `fixtures/${f}`)], {
    cwd: root,
    env: { ...cleanEnv, SQLITE_REPORTER_DB: db, ...env },
    encoding: "utf8",
  });
  return { ...result, db, lines: result.stdout.trimEnd().split("\n") };
};

/** Runs the CLI against the database at `db` and returns its lines and exit code. */
const cli = (db, args) => {
  const lines = [];
  const code = main(args, { project: root, out: (line) => lines.push(...String(line).split("\n")), path: db });
  return { code, lines };
};

/** Starts node --test on a fixture in the background, with its output collected. */
const start = (fixture, db) => {
  const child = spawn(process.execPath, ["--test", `--test-reporter=${reporter}`, `fixtures/${fixture}`], {
    cwd: root,
    env: { ...cleanEnv, SQLITE_REPORTER_DB: db },
  });
  let stdout = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  return { child, output: () => stdout.trimEnd().split("\n") };
};

const freshDb = () => {
  const db = join(mkdtempSync(join(tmpdir(), "nts-")), "results.db");
  openStore(db).close();
  return db;
};

/** Waits until the shared database at `db` holds a result, so a test acts midway through a run, not before it. */
const firstResult = async (db) => {
  const reader = new DatabaseSync(db);
  try {
    for (let waited = 0; waited < 10_000; waited += 25) {
      if (reader.prepare("SELECT count(*) AS n FROM results").get().n > 0) return;
      await sleep(25);
    }
    throw new Error("no result was written");
  } finally {
    reader.close();
  }
};

test("a run holds no database lock while its tests run", async () => {
  const db = freshDb();
  const { child } = start("slow.js", db);
  await firstResult(db); // the fast test has reported; the slow one is still running

  const other = new DatabaseSync(db);
  other.exec("PRAGMA busy_timeout = 0");
  assert.doesNotThrow(() => other.exec("BEGIN IMMEDIATE; COMMIT;"), "another writer gets the lock at once");
  other.close();

  const [code] = await once(child, "exit");
  assert.equal(code, 0);
  assert.equal(openStore(db).prepare("SELECT pass FROM runs").get().pass, 2);
});

test("a run that finds the database locked moves to its own file and says so", () => {
  const db = freshDb();
  const holder = new DatabaseSync(db);
  holder.exec("BEGIN IMMEDIATE");

  const { status, lines } = run(["mixed.js"], { SQLITE_REPORTER_DB: db });
  holder.exec("ROLLBACK");
  holder.close();
  const label = /run ([0-9a-f]{8}) /.exec(lines.at(-1))?.[1];

  assert.equal(status, 1);
  assert.ok(label, lines.at(-1));
  assert.equal(runFiles(db).length, 1);
  assert.equal(cli(db, ["show", label]).lines[0], "FAIL #1 fixtures/mixed.js:5 a failing test: expected 'a', got 'a AND'");
  assert.match(cli(db, ["detail", label, "1"]).lines.at(-1), /^rerun: /);
  assert.equal(cli(db, ["runs"]).lines.length, 1);
});

test("a run locked out midway moves to its own file with what it wrote, and leaves no stray run behind", async () => {
  const db = freshDb();
  const { child, output } = start("slow-fail.js", db);
  await firstResult(db); // "fast" is written; "slow failure" will finish while the lock is held
  const holder = new DatabaseSync(db);
  holder.exec("BEGIN IMMEDIATE");

  await once(child, "exit");
  holder.exec("ROLLBACK");
  holder.close();
  const label = /run ([0-9a-f]{8}) /.exec(output().at(-1))?.[1];
  const moved = openStore(runFiles(db)[0]);
  const runs = cli(db, ["runs"]).lines;
  const show = cli(db, ["show"]).lines;

  assert.ok(label, output().at(-1));
  assert.deepEqual(
    moved
      .prepare("SELECT name FROM results ORDER BY rowid")
      .all()
      .map((r) => r.name),
    ["fast", "slow failure"],
  );
  assert.equal(runs.length, 1, "the partial run left in the shared database is hidden");
  assert.match(runs[0], new RegExp(`fail · 1 failed · 1 passed · [\\d.]+s · run ${label}$`));
  assert.equal(show[0], "FAIL #1 fixtures/slow-fail.js:5 slow failure: expected 2, got 1");
});

test("a run that dies keeps the results it wrote, marked incomplete", async () => {
  const db = freshDb();
  const { child } = start("slow.js", db);
  await firstResult(db);

  child.kill("SIGKILL");
  await once(child, "exit");

  assert.match(cli(db, ["runs"]).lines[0], /incomplete · 1 passed · run 1$/);
});

test("a passing run prints one line", () => {
  const { status, lines } = run(["passing.js"]);

  assert.equal(status, 0);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^ok · 1 passed · [\d.]+s · run 1$/);
});

test("a failing run prints each failure on one line, then a summary, and exits 1", () => {
  const { status, lines } = run(["mixed.js"], { FIXTURE_API_TOKEN: "supersecret123" });

  assert.equal(status, 1);
  assert.deepEqual(lines.slice(0, 4), [
    "FAIL #1 fixtures/mixed.js:5 a failing test: expected 'a', got 'a AND'",
    "FAIL #2 fixtures/mixed.js:6 a crashing test: TypeError: boom",
    "FAIL #3 fixtures/mixed.js:13 inner fail: expected 2, got 1",
    "FAIL #4 fixtures/mixed.js:18 a leaked secret: expected 'x', got '[redacted]'",
  ]);
  assert.match(lines[4], /^fail · 4 failed · 3 passed · 1 skipped · 1 todo · [\d.]+s · run 1 · detail: sqlite-reporter detail 1 <#>$/);
  assert.equal(lines.length, 5);
});

test("every leaf test is stored, and no secret reaches the store", () => {
  const { db } = run(["mixed.js"], { FIXTURE_API_TOKEN: "supersecret123" });

  const store = openStore(db);
  const rows = store.prepare("SELECT name, status FROM results ORDER BY rowid").all();
  const leaked = store
    .prepare("SELECT count(*) AS n FROM results WHERE detail LIKE '%supersecret123%' OR message LIKE '%supersecret123%'")
    .get();

  assert.equal(rows.length, 9, "suites and parents are not counted");
  assert.equal(
    rows.some((r) => r.name === "a group" || r.name === "a parent"),
    false,
  );
  assert.equal(leaked.n, 0);
});

test("quiet prints only the summary, pointing to show, and still records every failure", () => {
  const { status, lines, db } = run(["mixed.js"], { SQLITE_REPORTER_QUIET: "1" });

  const stored = openStore(db).prepare("SELECT count(*) AS n FROM results WHERE status = 'fail'").get().n;

  assert.equal(status, 1);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^fail · 4 failed · 3 passed · 1 skipped · 1 todo · [\d.]+s · run 1 · failures: sqlite-reporter show 1$/);
  assert.equal(stored, 4);
});

test("quiet is off for an empty value, 0 or false", () => {
  for (const value of ["", "0", "false", "FALSE"]) {
    const { lines } = run(["mixed.js"], { SQLITE_REPORTER_QUIET: value });

    assert.equal(lines.length, 5, `SQLITE_REPORTER_QUIET=${JSON.stringify(value)}`);
  }
});

test("more than ten failures show ten and a count", () => {
  const { lines } = run(["many.js"]);

  assert.equal(lines.filter((line) => line.startsWith("FAIL")).length, 10);
  assert.equal(lines[10], "+2 more: sqlite-reporter show 1");
});

test("the CLI lists a run's failures and gives one in full with a rerun command", () => {
  const { db } = run(["mixed.js"]);

  const show = cli(db, ["show"]);
  const detail = cli(db, ["detail", "1", "1"]);
  const runs = cli(db, ["runs"]);

  assert.equal(show.lines.length, 5);
  assert.equal(show.lines[0], "FAIL #1 fixtures/mixed.js:5 a failing test: expected 'a', got 'a AND'");
  assert.equal(detail.lines[0], show.lines[0]);
  assert.ok(detail.lines.some((line) => line.startsWith("AssertionError")));
  assert.ok(
    detail.lines.some((line) => line.includes("fixtures/mixed.js:5")),
    "the frame in the test file stays",
  );
  assert.equal(detail.lines.filter((line) => line.includes("(node:")).length, 0, "Node's own frames are dropped");
  assert.equal(detail.lines.at(-1), "rerun: node --test --test-reporter=spec --test-name-pattern='^a failing test$' 'fixtures/mixed.js'");
  assert.equal(runs.lines.length, 1);
});

test("the rerun command runs only the failed test", () => {
  const { db } = run(["mixed.js"]);
  const command = cli(db, ["detail", "1", "3"])
    .lines.at(-1)
    .replace(/^rerun: /, "");

  const rerun = spawnSync(command, { cwd: root, env: cleanEnv, shell: true, encoding: "utf8" });

  assert.match(rerun.stdout, /inner fail/);
  assert.doesNotMatch(rerun.stdout, /a passing test|a crashing test/);
});

test("the CLI answers an unknown run or failure in one line", () => {
  const { db } = run(["passing.js"]);

  assert.deepEqual(cli(db, ["show", "99"]), { code: 1, lines: ["no such run"] });
  assert.deepEqual(cli(db, ["detail", "1", "5"]), { code: 1, lines: ["no failure #5 in run 1"] });
});

test("a failing todo test counts as todo, as in Node's own counts, and the run passes", () => {
  const { status, lines } = run(["todo-fail.js"]);

  assert.equal(status, 0);
  assert.deepEqual(
    lines.map((line) => line.replace(/[\d.]+s/, "Ts")),
    ["ok · 0 passed · 1 todo · Ts · run 1"],
  );
});

test("a file that fails to load reports the error it wrote, and reruns as a whole file", () => {
  // As under a runner on a color terminal, which colors the file's stderr.
  const { status, lines, db } = run(["load-error.js"], { FORCE_COLOR: "1" });

  const detail = cli(db, ["detail", "1", "1"]).lines;

  assert.equal(status, 1);
  assert.equal(lines[0], "FAIL #1 fixtures/load-error.js:1 fixtures/load-error.js: Error: load fail");
  assert.ok(detail.includes("Error: load fail"));
  assert.ok(
    detail.some((line) => line.includes("fixtures/load-error.js:4")),
    "the frame that threw",
  );
  assert.equal(detail.filter((line) => line.includes("node:internal")).length, 1, "only the runner's own header line, no Node frames");
  assert.ok(!detail.some((line) => line.includes("\x1b")), "no color codes");
  assert.equal(detail.at(-1), "rerun: node --test --test-reporter=spec 'fixtures/load-error.js'");
});

test("secrets are redacted when long, escaped, or in a test name, in the output and the store", () => {
  const longToken = `tok_${"A1b2C3d4".repeat(12)}`;
  const password = "C:\\s3cr3tpw'1";
  const { lines, db } = run(["secrets.js"], { LONG_API_TOKEN: longToken, Q_PASSWORD: password });

  const stored = openStore(db)
    .prepare("SELECT name || ' ' || coalesce(message, '') || ' ' || coalesce(detail, '') AS text FROM results")
    .all()
    .map((r) => r.text)
    .join("\n");
  const everything = `${lines.join("\n")}\n${stored}`;

  assert.equal(lines.filter((line) => line.startsWith("FAIL")).length, 3);
  assert.equal(everything.includes(longToken.slice(0, 12)), false, "no part of the long token");
  assert.equal(everything.includes("s3cr3tpw"), false, "no part of the escaped password");
});

test("a store that cannot be used still prints the failures, and says the run was not recorded", () => {
  const notADatabase = join(mkdtempSync(join(tmpdir(), "nts-")), "results.db");
  writeFileSync(notADatabase, "plain text, not SQLite");

  const { status, lines } = run(["mixed.js"], { SQLITE_REPORTER_DB: notADatabase });

  assert.equal(status, 1);
  assert.equal(lines[0], "FAIL #1 fixtures/mixed.js:5 a failing test: expected 'a', got 'a AND'");
  assert.match(lines.at(-1), /^fail · 4 failed · 3 passed · 1 skipped · 1 todo · [\d.]+s · not recorded: file is not a database$/);
});

test("clear deletes the database and its run files, and says so in one line", () => {
  const { db } = run(["passing.js"]);
  const holder = new DatabaseSync(db);
  holder.exec("BEGIN IMMEDIATE");
  run(["passing.js"], { SQLITE_REPORTER_DB: db }); // locked out: writes a run file
  holder.exec("ROLLBACK");
  holder.close();
  const before = runFiles(db).length;

  const cleared = cli(db, ["clear"]);
  const again = cli(db, ["clear"]);

  assert.equal(before, 1);
  assert.deepEqual(cleared, { code: 0, lines: [`cleared 2 databases in ${dirname(db)}`] });
  assert.equal(existsSync(db), false);
  assert.deepEqual(readdirSync(dirname(db)), []);
  assert.deepEqual(again, { code: 0, lines: [`nothing to clear in ${dirname(db)}`] });
  assert.deepEqual(cli(db, ["runs"]).lines, ["no runs here"]);
});
