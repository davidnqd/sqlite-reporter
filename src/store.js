// The results store: a SQLite database in the project's cache directory, with runs keyed by the
// directory a run started in. Each result is written as soon as its test finishes, in its own short
// transaction, so a crashed run keeps what it finished and memory stays flat. When the database
// stays locked, a run moves to its own file, `results-<uuid>.db`, beside it. Old runs and old run
// files are pruned, and secrets from the environment are redacted before anything is stored.

import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { inspect } from "node:util";

export const KEEP_DAYS = 30;
export const KEEP_RUNS = 500;
/** How long a write waits for a lock before the run moves to its own file. */
export const BUSY_MS = 1000;
const NAME = "sqlite-reporter";
const DAY_MS = 86_400_000;

/** The nearest directory at or above `dir` that holds a package.json, or null. */
function packageRoot(dir) {
  for (let current = resolve(dir); ; current = dirname(current)) {
    if (existsSync(join(current, "package.json"))) return current;
    if (dirname(current) === current) return null;
  }
}

const writable = (path) => {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * The database path, by the find-cache-dir convention:
 * 1. `SQLITE_REPORTER_DB`, a file path;
 * 2. `$CACHE_DIR/sqlite-reporter/results.db`;
 * 3. `node_modules/.cache/sqlite-reporter/results.db` in the nearest directory with a package.json,
 *    unless its node_modules exists and cannot be written;
 * 4. otherwise `results.db` under the XDG state directory (`~/.local/state/sqlite-reporter`).
 */
export function dbPath(env = process.env, cwd = process.cwd()) {
  if (env.SQLITE_REPORTER_DB) return env.SQLITE_REPORTER_DB;
  if (env.CACHE_DIR) return join(env.CACHE_DIR, NAME, "results.db");
  const root = packageRoot(cwd);
  if (root) {
    const modules = join(root, "node_modules");
    if (!existsSync(modules) || writable(modules)) return join(modules, ".cache", NAME, "results.db");
  }
  const state = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(state, NAME, "results.db");
}

/** Opens (and creates) the store at `path`. */
export function openStore(path = dbPath()) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = ${BUSY_MS};
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      started_at TEXT NOT NULL,
      duration_ms REAL,
      pass INTEGER, fail INTEGER, skip INTEGER, todo INTEGER,
      moved_from INTEGER
    );
    CREATE TABLE IF NOT EXISTS results (
      run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      n INTEGER,
      file TEXT, line INTEGER, name TEXT NOT NULL,
      status TEXT NOT NULL,
      duration_ms REAL,
      message TEXT, detail TEXT
    );
    CREATE INDEX IF NOT EXISTS runs_project ON runs(project, id);
    CREATE INDEX IF NOT EXISTS results_run ON results(run_id, n);
  `);
  return db;
}

/** Whether a SQLite error means another connection holds the lock (SQLITE_BUSY or SQLITE_LOCKED). */
export const isBusy = (error) => error?.code === "ERR_SQLITE_ERROR" && (error.errcode === 5 || error.errcode === 6);

const RUN_FILE = /^results-([0-9a-f]{8}-[0-9a-f-]{27})\.db$/;

/** The run files beside the database at `path`: `results-<uuid>.db`, one run each. */
export function runFiles(path) {
  const dir = dirname(path);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => RUN_FILE.test(name))
    .map((name) => join(dir, name));
}

/** The short label of a run file, the first 8 characters of its UUID; null for the shared database. */
export const fileLabel = (path) => RUN_FILE.exec(basename(path))?.[1].slice(0, 8) ?? null;

/** Removes run files not written to for KEEP_DAYS. A file that vanishes meanwhile (another run pruned it) is skipped. */
export function pruneRunFiles(path, now = new Date()) {
  for (const file of runFiles(path)) {
    try {
      if (now.getTime() - statSync(file).mtimeMs < KEEP_DAYS * DAY_MS) continue;
      for (const suffix of ["", "-wal", "-shm"]) rmSync(file + suffix, { force: true });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

/** Deletes the database at `path` and its run files, with their WAL files; returns how many databases were removed. */
export function clearStore(path) {
  const databases = [path, ...runFiles(path)].filter((file) => existsSync(file));
  for (const file of databases) {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(file + suffix, { force: true });
  }
  return databases.length;
}

/** Removes runs older than KEEP_DAYS, and all but the last KEEP_RUNS of `project`. */
export function prune(db, project, now = new Date()) {
  const cutoff = new Date(now.getTime() - KEEP_DAYS * DAY_MS).toISOString();
  db.prepare("DELETE FROM runs WHERE started_at < ?").run(cutoff);
  db.prepare("DELETE FROM runs WHERE project = ? AND id NOT IN (SELECT id FROM runs WHERE project = ? ORDER BY id DESC LIMIT ?)").run(
    project,
    project,
    KEEP_RUNS,
  );
  db.exec("DELETE FROM results WHERE run_id NOT IN (SELECT id FROM runs)");
}

const insertRun = (db, run, movedFrom = null) =>
  Number(
    (movedFrom === null
      ? db.prepare("INSERT INTO runs (project, started_at) VALUES (?, ?)").run(run.project, run.started_at)
      : db.prepare("INSERT INTO runs (project, started_at, moved_from) VALUES (?, ?, ?)").run(run.project, run.started_at, movedFrom)
    ).lastInsertRowid,
  );

const insertResult = (db, id, r) =>
  db
    .prepare("INSERT INTO results VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(id, r.n, r.file, r.line, r.name, r.status, r.duration_ms, r.message, r.detail);

/**
 * Starts recording a run (`{ project, started_at }`) in the database at `path`. Returns:
 * - `add(result)`: writes one result now (`{ n, file, line, name, status, duration_ms, message, detail }`).
 * - `finish({ duration_ms, pass, fail, skip, todo })`: marks the run complete. A run never finished
 *   (the process died) stays in the store as incomplete, with every result it wrote.
 * - `close()`, and `label`: the run's id, or its file's label when it moved to its own file.
 *
 * When the shared database stays locked for BUSY_MS, the run moves to a new `results-<uuid>.db`
 * beside it, copying the results it already wrote, and carries on there. The partial run it leaves
 * in the shared database cannot be removed while the lock is held, so the new file records its id
 * (`moved_from`) and readRuns hides it.
 */
export function openRun(path, run, now = new Date()) {
  let file = path;
  let db = null;
  let id = null;

  const start = (target, movedFrom = null) => {
    file = target;
    db = openStore(target);
    if (target === path) prune(db, run.project, now);
    id = insertRun(db, run, movedFrom);
  };

  const moveToOwnFile = () => {
    const left = db && id !== null ? id : null;
    const written = left !== null ? db.prepare("SELECT * FROM results WHERE run_id = ? ORDER BY rowid").all(left) : [];
    db?.close();
    start(join(dirname(path), `results-${randomUUID()}.db`), left);
    for (const row of written) insertResult(db, id, row);
  };

  const guarded = (action) => {
    try {
      return action();
    } catch (error) {
      if (!isBusy(error) || file !== path) throw error;
      moveToOwnFile();
      return action();
    }
  };

  guarded(() => {
    if (db === null || id === null) start(path);
  });

  return {
    add: (result) => guarded(() => insertResult(db, id, result)),
    finish: (totals) =>
      guarded(() =>
        db
          .prepare("UPDATE runs SET duration_ms = ?, pass = ?, fail = ?, skip = ?, todo = ? WHERE id = ?")
          .run(totals.duration_ms, totals.pass, totals.fail, totals.skip, totals.todo, id),
      ),
    close: () => db?.close(),
    get label() {
      return fileLabel(file) ?? String(id);
    },
  };
}

/** An incomplete run's counts, taken from the results it wrote. */
function withCounts(db, run) {
  if (run.duration_ms !== null) return run;
  const counts = { pass: 0, fail: 0, skip: 0, todo: 0 };
  for (const { status, n } of db.prepare("SELECT status, count(*) AS n FROM results WHERE run_id = ? GROUP BY status").all(run.id)) {
    counts[status] = n;
  }
  return { ...run, ...counts };
}

/**
 * The runs of `project` across the shared database at `path` and its run files, newest first, each
 * with its `label` and the open `db` it lives in. Call `close()` on the result when done.
 */
export function readRuns(path, project) {
  const sources = [path, ...runFiles(path)].filter((file) => existsSync(file));
  const dbs = sources.map((file) => ({ file, db: openStore(file) }));
  const all = dbs.flatMap(({ file, db }) =>
    db
      .prepare("SELECT * FROM runs WHERE project = ?")
      .all(project)
      .map((run) => ({ ...withCounts(db, run), label: fileLabel(file) ?? String(run.id), shared: file === path, db })),
  );
  // A run that moved to its own file left a partial copy in the shared database; hide it.
  const moved = new Set(
    all.filter((run) => !run.shared && run.moved_from !== null && run.moved_from !== undefined).map((run) => run.moved_from),
  );
  const runs = all.filter((run) => !(run.shared && moved.has(run.id)));
  runs.sort((a, b) => b.started_at.localeCompare(a.started_at) || b.id - a.id);
  return { runs, close: () => dbs.forEach(({ db }) => db.close()) };
}

const SECRET_NAME = /token|secret|password|passwd|key|auth|credential|cookie|session/i;

/** A secret's prefix this long, followed by more of the secret, is redacted even when the rest was cut off. */
const PREFIX = 16;
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/**
 * A function that replaces the values of secret-looking environment variables with `[redacted]` in
 * text, in each form a value can take there: as is, escaped as `inspect` or JSON escape it (a `\`
 * becomes `\\`), and cut short (a long value's first characters, up to a quote or a space).
 * `redact.value(v)` does the same inside a value (strings in arrays and plain objects) before it
 * is formatted.
 */
export function redactor(env = process.env) {
  const forms = new Set();
  for (const [name, value] of Object.entries(env)) {
    if (!SECRET_NAME.test(name) || typeof value !== "string" || value.length < 8) continue;
    forms.add(value);
    forms.add(JSON.stringify(value).slice(1, -1));
    forms.add(inspect(value).slice(1, -1));
  }
  const patterns = [...forms]
    .sort((a, b) => b.length - a.length)
    .map((form) =>
      form.length > PREFIX ? new RegExp(`${escapeRegExp(form.slice(0, PREFIX))}[^\\s'"\`]*`, "g") : new RegExp(escapeRegExp(form), "g"),
    );
  const redact = (text) => {
    if (text === null || text === undefined) return text;
    let out = String(text);
    for (const pattern of patterns) out = out.replace(pattern, "[redacted]");
    return out;
  };
  redact.value = (value, depth = 0) => {
    if (typeof value === "string") return redact(value);
    if (depth > 3 || value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map((item) => redact.value(item, depth + 1));
    if (Object.getPrototypeOf(value) !== Object.prototype) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact.value(item, depth + 1)]));
  };
  return redact;
}
