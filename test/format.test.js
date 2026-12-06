import { test } from "node:test";
import assert from "node:assert/strict";
import { rerunCommand } from "../src/format.js";

test("the rerun command quotes the file path for the shell", () => {
  const command = rerunCommand({ name: "spaced", file: "a b;rm -rf x.test.js" });

  assert.equal(command, "node --test --test-reporter=spec --test-name-pattern='^spaced$' 'a b;rm -rf x.test.js'");
});

test("the rerun command quotes a single quote in the test name or the file", () => {
  const command = rerunCommand({ name: "it's fine", file: "o'brien.test.js" });

  assert.equal(command, `node --test --test-reporter=spec --test-name-pattern='^it'\\''s fine$' 'o'\\''brien.test.js'`);
});
