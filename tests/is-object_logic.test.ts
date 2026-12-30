import { expect, test } from "bun:test";
import { isObject, textsOf } from "../src/is-object_logic.ts";

test.each<[x: unknown, want: boolean]>([
  [{}, true],
  [{ a: 1 }, true],
  [{ length: 0 }, true],
  [Object.create(null), true],
  [[], false],
  [["a"], false],
  [[{}], false],
  [null, false],
  [undefined, false],
  ["", false],
  ["{}", false],
  [0, false],
  [true, false],
])("isObject(%j) is %j", (x, want) => {
  expect(isObject(x)).toStrictEqual(want);
});

test.each<[x: unknown, want: readonly (readonly [string, string])[]]>([
  [
    { a: "1", "@s/b": "^2" },
    [
      ["a", "1"],
      ["@s/b", "^2"],
    ],
  ],
  [{ a: "" }, [["a", ""]]],
  [{ a: 1, b: null, c: ["1"], d: { e: "1" }, f: "2" }, [["f", "2"]]],
  [{}, []],
  // Neither an array nor a text is a mapping, though both have entries.
  [["1"], []],
  ["12", []],
  [null, []],
  [undefined, []],
])("textsOf(%j) is %j", (x, want) => {
  expect(textsOf(x)).toStrictEqual(want);
});
