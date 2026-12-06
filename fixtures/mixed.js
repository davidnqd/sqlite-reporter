import { describe, it, test } from "node:test";
import assert from "node:assert/strict";

test("a passing test", () => assert.equal(1, 1));
test("a failing test", () => assert.equal("a AND", "a"));
test("a crashing test", () => {
  throw new TypeError("boom");
});
test.skip("a skipped test", () => {});
test.todo("a todo test");
describe("a group", () => {
  it("inner pass", () => assert.ok(true));
  it("inner fail", () => assert.equal(1, 2));
});
test("a parent", async (t) => {
  await t.test("child pass", () => assert.ok(true));
});
test("a leaked secret", () => assert.equal(process.env.FIXTURE_API_TOKEN, "x"));
