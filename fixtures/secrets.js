import test from "node:test";
import assert from "node:assert/strict";

test("a long token", () => assert.equal(process.env.LONG_API_TOKEN, "x"));
test("an escaped password", () => assert.equal(process.env.Q_PASSWORD, "x"));
test(`named after ${process.env.Q_PASSWORD}`, () => assert.fail("boom"));
