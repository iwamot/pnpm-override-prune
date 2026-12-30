import { expect, test } from "bun:test";
import { multiMapOf } from "../src/multi-map_logic.ts";

test.each<
  [
    pairs: readonly (readonly [string, number])[],
    want: ReadonlyMap<string, readonly number[]>,
  ]
>([
  [[], new Map()],
  [[["a", 1]], new Map([["a", [1]]])],
  [
    [
      ["a", 1],
      ["b", 2],
      ["a", 3],
      ["a", 1],
    ],
    new Map([
      ["a", [1, 3, 1]],
      ["b", [2]],
    ]),
  ],
  // Names that every object has are keys like any other.
  [
    [
      ["__proto__", 1],
      ["", 2],
      ["constructor", 3],
      ["__proto__", 4],
    ],
    new Map([
      ["__proto__", [1, 4]],
      ["", [2]],
      ["constructor", [3]],
    ]),
  ],
])("multiMapOf(%j) is %j", (pairs, want) => {
  expect(multiMapOf(pairs)).toStrictEqual(want);
});
