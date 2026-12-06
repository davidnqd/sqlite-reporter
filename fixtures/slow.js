import test from "node:test";

test("fast", () => {});
test("slow", () => new Promise((resolve) => setTimeout(resolve, 1500)));
