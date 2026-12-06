# sqlite-reporter

A `node:test` reporter that records every result in SQLite and prints only what needs attention: one line when everything passes, one line per failure, and a command to fetch any failure in full.

## Why

Test output is read by more than people now. When an AI coding agent runs your tests, every line of output goes into its context window, where it costs tokens, crowds out the code it is working on, and stays there for the rest of the session. Most of that output is noise for the decision at hand: the names of tests that passed, and the test runner's own stack frames.

sqlite-reporter prints the decision, not the transcript:

- **A passing run is one line.** The full results are still recorded, so nothing is lost.
- **A failing run is one line per failure,** with the file, line, test name and expected and actual values, capped at 10 lines.
- **Detail is fetched only when needed,** one failure at a time, from the database: the full error, the diff, and the command that reruns just that test.
- **History is a query away.** Every run stays in SQLite for 30 days, across projects.

Measured on a 123-test suite and on a file with 4 failures (bytes of output, about 4 bytes per token):

|             | `spec` (default) | `dot` | sqlite-reporter |
| ----------- | ---------------- | ----- | --------------- |
| 123 passing | 8,709            | 130   | 34              |
| 4 failing   | 3,609            | 3,055 | 373             |

People benefit too: a failing run reads as a short list, and the full detail is still there when you want it.

## Install

sqlite-reporter is not on npm yet. Use a local checkout:

```sh
npm install --save-dev ../sqlite-reporter
```

It needs Node.js 24.15 or later in the 24 line, or 25.7 or later: the versions where the built-in `node:sqlite` is a release candidate rather than experimental. It has no runtime dependencies.

## Use

```sh
node --test --test-reporter=sqlite-reporter
```

A passing run:

```
ok · 123 passed · 2.1s · run 41
```

A failing run, which exits with code 1 as usual:

```
FAIL #1 test/terms.test.js:42 setTerm removes an empty value: expected 'a', got 'a AND'
FAIL #2 test/query.test.js:88 compile repairs a quote: TypeError: Cannot read properties of null
fail · 2 failed · 121 passed · 2.2s · run 42 · detail: sqlite-reporter detail 42 <#>
```

Set `SQLITE_REPORTER_QUIET=1` to print only the summary line, even when tests fail. Every failure is still recorded, and the summary says where to find them:

```
fail · 2 failed · 121 passed · 2.2s · run 42 · failures: sqlite-reporter show 42
```

Printing the failures is usually cheaper for an agent: it needs them next, and fetching them costs another command. Quiet suits runs where only pass or fail matters, such as a script or a loop that retries.

To keep another reporter on the terminal and record the run as well, give each reporter a destination:

```sh
node --test --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=sqlite-reporter --test-reporter-destination=/dev/null
```

## Reading results

```sh
npx sqlite-reporter runs              # recent runs of this directory
npx sqlite-reporter show [run]        # the failures of a run (default: the latest)
npx sqlite-reporter detail <run> <#>  # one failure in full, and the command that reruns it
npx sqlite-reporter clear             # delete the database and its run files
```

`detail` prints the error and its diff, capped at 60 lines (`--full` removes the cap), and ends with a command such as:

```
rerun: node --test --test-reporter=spec --test-name-pattern='^setTerm removes an empty value$' test/terms.test.js
```

## Storage

- The database is `results.db`, found the way the find-cache-dir convention finds a cache directory, first match wins:
  1. `SQLITE_REPORTER_DB`, a file path, for example one database shared by every project;
  2. `$CACHE_DIR/sqlite-reporter/`;
  3. `node_modules/.cache/sqlite-reporter/` in the nearest directory with a `package.json`, already ignored by git;
  4. outside a package, or when `node_modules` cannot be written, `$XDG_STATE_HOME/sqlite-reporter/` (by default `~/.local/state/sqlite-reporter/`).
- `clear` deletes the database, its WAL files and its run files; the next run starts a new one. When `SQLITE_REPORTER_DB` points at a database shared by several projects, it clears all of them. Removing `node_modules` removes the default database too; nothing else depends on it.
- Runs are keyed by the directory `node --test` ran in, so `runs` and `show` default to the current project. Run them from that same directory.
- Each result is written as soon as its test finishes, so a run whose process dies keeps everything it finished; `runs` lists it as `incomplete`. Memory stays flat however many tests run.
- Runs older than 30 days are pruned when a run starts, keeping at most the last 500 per project.
- Before anything is stored, the values of environment variables whose names look secret (containing `token`, `secret`, `password`, `key`, `auth`, `credential`, `cookie` or `session`, and at least 8 characters long) are replaced with `[redacted]`.
- Parallel runs, for example in several git worktrees sharing one database, are safe. Each write holds the lock for a moment. If the database stays locked for a second (say, another tool holds it), the run moves to its own file beside it, `results-<uuid>.db`, copying what it already wrote, and is named by the first 8 characters of the UUID (`run 3f2c9a1e`). `runs`, `show` and `detail` read those files too, and they are removed after 30 days without a write.

The schema is two tables, open to any SQLite client:

- `runs(id, project, started_at, duration_ms, pass, fail, skip, todo)`
- `results(run_id, n, file, line, name, status, duration_ms, message, detail)`, where `status` is `pass`, `fail`, `skip` or `todo`, and `n` numbers the failures of a run.

## What counts as a test

Only leaf tests are counted and stored. A `describe` suite, or a test with subtests, is reported through its subtests, unless it fails on its own (for example in a hook). The counts can therefore be lower than the `tests` total of Node's built-in reporters, which also count suites and parents.

## License

MIT
