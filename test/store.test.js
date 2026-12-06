import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KEEP_RUNS, dbPath, openRun, openStore, prune, pruneRunFiles, redactor, runFiles } from "../src/store.js";

const scratch = () => realpathSync(mkdtempSync(join(tmpdir(), "nts-")));
const fresh = () => openStore(join(scratch(), "results.db"));
const addRun = (db, project, startedAt) =>
  Number(db.prepare("INSERT INTO runs (project, started_at) VALUES (?, ?)").run(project, startedAt).lastInsertRowid);

/** A scratch project: a package.json at its root and a nested source directory. */
const project = () => {
  const root = scratch();
  writeFileSync(join(root, "package.json"), "{}");
  mkdirSync(join(root, "src", "deep"), { recursive: true });
  return root;
};

test("the database lives in the nearest package's node_modules/.cache", () => {
  const root = project();

  assert.equal(dbPath({}, join(root, "src", "deep")), join(root, "node_modules", ".cache", "sqlite-reporter", "results.db"));
});

test("SQLITE_REPORTER_DB, then CACHE_DIR, override the cache directory", () => {
  const root = project();

  assert.equal(dbPath({ SQLITE_REPORTER_DB: "/x.db", CACHE_DIR: "/c" }, root), "/x.db");
  assert.equal(dbPath({ CACHE_DIR: "/c" }, root), "/c/sqlite-reporter/results.db");
});

test("outside a package, or with node_modules not writable, the database lives in the XDG state directory", () => {
  const outside = scratch();
  const locked = project();
  mkdirSync(join(locked, "node_modules"));
  chmodSync(join(locked, "node_modules"), 0o555);

  assert.equal(dbPath({ XDG_STATE_HOME: "/s" }, outside), "/s/sqlite-reporter/results.db");
  assert.equal(dbPath({ XDG_STATE_HOME: "/s" }, locked), "/s/sqlite-reporter/results.db");

  chmodSync(join(locked, "node_modules"), 0o755);
});

test("a run writes each result at once, and finishing it records the totals", () => {
  const path = join(scratch(), "results.db");
  const run = openRun(path, { project: "/p", started_at: "2026-12-06T00:00:00.000Z" }, new Date("2026-12-06T00:00:00.000Z"));
  const reader = openStore(path);
  const count = () => reader.prepare("SELECT count(*) AS n FROM results").get().n;

  run.add({ n: null, file: "a.test.js", line: 1, name: "ok", status: "pass", duration_ms: 1, message: null, detail: null });
  const afterOne = count();
  run.finish({ duration_ms: 5, pass: 1, fail: 0, skip: 0, todo: 0 });
  run.close();

  assert.equal(afterOne, 1, "written before the run ends");
  assert.equal(run.label, "1");
  assert.deepEqual({ ...reader.prepare("SELECT duration_ms, pass FROM runs").get() }, { duration_ms: 5, pass: 1 });
});

test("pruning skips a run file that vanished after it was listed", () => {
  const path = join(scratch(), "results.db");
  // A dangling link is listed like a run file but cannot be read, as when another run prunes it first.
  symlinkSync(join(scratch(), "gone.db"), path.replace("results.db", "results-22222222-2222-4222-8222-222222222222.db"));

  assert.doesNotThrow(() => pruneRunFiles(path, new Date("2026-12-06")));
});

test("run files not written to for 30 days are removed", () => {
  const path = join(scratch(), "results.db");
  const oldFile = path.replace("results.db", "results-00000000-0000-4000-8000-000000000000.db");
  const newFile = path.replace("results.db", "results-11111111-1111-4111-8111-111111111111.db");
  writeFileSync(oldFile, "");
  writeFileSync(newFile, "");
  utimesSync(oldFile, new Date("2026-10-01"), new Date("2026-10-01"));
  utimesSync(newFile, new Date("2026-12-05"), new Date("2026-12-05"));

  pruneRunFiles(path, new Date("2026-12-06"));

  assert.deepEqual(runFiles(path), [newFile]);
});

test("pruning drops runs older than 30 days and their results", () => {
  const db = fresh();
  const old = addRun(db, "/p", "2026-10-01T00:00:00.000Z");
  const recent = addRun(db, "/p", "2026-12-01T00:00:00.000Z");
  db.prepare("INSERT INTO results (run_id, name, status) VALUES (?, 'x', 'pass')").run(old);

  prune(db, "/p", new Date("2026-12-06T00:00:00.000Z"));

  assert.deepEqual(
    db
      .prepare("SELECT id FROM runs")
      .all()
      .map((r) => r.id),
    [recent],
  );
  assert.equal(db.prepare("SELECT count(*) AS n FROM results").get().n, 0);
});

test("pruning keeps the last runs of a project and leaves other projects alone", () => {
  const db = fresh();
  for (let i = 0; i < KEEP_RUNS + 2; i++) addRun(db, "/p", "2026-12-05T00:00:00.000Z");
  addRun(db, "/other", "2026-12-05T00:00:00.000Z");

  prune(db, "/p", new Date("2026-12-06T00:00:00.000Z"));

  const count = (project) => db.prepare("SELECT count(*) AS n FROM runs WHERE project = ?").get(project).n;
  assert.equal(count("/p"), KEEP_RUNS);
  assert.equal(count("/other"), 1);
});

test("redaction replaces secret-looking environment values only", () => {
  const redact = redactor({ GITHUB_TOKEN: "ghp_abcdefgh123", HOME: "/Users/someone", SHORT_KEY: "abc" });

  assert.equal(redact("token ghp_abcdefgh123 in /Users/someone abc"), "token [redacted] in /Users/someone abc");
  assert.equal(redact(null), null);
});
