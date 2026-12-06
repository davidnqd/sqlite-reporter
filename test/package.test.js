import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

test("the package holds the reporter, the CLI and the license, and nothing from the tests", () => {
  const [pack] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: root, encoding: "utf8" }));

  const files = pack.files.map((f) => f.path).sort();

  assert.deepEqual(files, [
    "LICENSE",
    "README.md",
    "bin/sqlite-reporter.js",
    "package.json",
    "src/cli.js",
    "src/format.js",
    "src/reporter.js",
    "src/store.js",
  ]);
});
