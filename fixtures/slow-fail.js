import test from "node:test";
import assert from "node:assert/strict";

test("fast", () => {});
test("slow failure", async () => {
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(1, 2);
});
