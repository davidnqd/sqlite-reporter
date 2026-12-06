import test from "node:test";
import assert from "node:assert/strict";

for (let i = 1; i <= 12; i++) test(`failure ${i}`, () => assert.equal(i, 0));
