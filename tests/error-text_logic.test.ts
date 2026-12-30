import { expect, test } from "bun:test";
import { errorText, isMissingFile } from "../src/error-text_logic.ts";

test.each<[thrown: unknown, want: string]>([
  [new Error("EISDIR: illegal operation"), "EISDIR: illegal operation"],
  [new SyntaxError("a", { cause: new Error("b") }), "a"],
  [new DOMException("timed out", "TimeoutError"), "timed out"],
  [new Error("日本語\nsecond"), "日本語\nsecond"],
  [new Error(""), ""],
  ["text", "text"],
  ["", ""],
  [undefined, "undefined"],
  [null, "null"],
  [12, "12"],
  [Symbol("s"), "Symbol(s)"],
  [{ message: "no error" }, "[object Object]"],
  // These two cannot be turned into a text.
  [Object.create(null), "unknown error"],
  [{ toString: null, valueOf: null }, "unknown error"],
])("errorText(%p) is %j", (thrown, want) => {
  expect(errorText(thrown)).toStrictEqual(want);
});

test.each<[thrown: unknown, want: boolean]>([
  [Object.assign(new Error("a"), { code: "ENOENT" }), true],
  // Part of the path is a file: that is no missing file, but a wrong path.
  [Object.assign(new Error("a"), { code: "ENOTDIR" }), false],
  [Object.assign(new Error("ENOENT: b"), { code: "EACCES" }), false],
  [Object.assign(new Error("a"), { code: "enoent" }), false],
  [Object.assign(new Error("a"), { code: 2 }), false],
  [new Error("ENOENT: no such file or directory"), false],
  [{ code: "ENOENT" }, false],
  ["ENOENT", false],
  [null, false],
  [undefined, false],
])("isMissingFile(%p) is %j", (thrown, want) => {
  expect(isMissingFile(thrown)).toStrictEqual(want);
});
