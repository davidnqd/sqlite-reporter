import test from "node:test";

test("never runs", () => {});
throw new Error("load fail");
