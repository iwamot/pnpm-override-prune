import { expect, test } from "bun:test";
import { Alias, type Document, parseDocument, Scalar } from "yaml";
import {
  type AliasUse,
  aliasTargets,
  aliasUsesIn,
  endOf,
  type Layout,
  layoutOf,
  type Mapping,
  mappingIn,
  nameOf,
  type ReadDocument,
  rangeOf,
  readAsWritten,
  sharedAnchors,
  startOf,
} from "../src/mapping_logic.ts";
import type { Parsed } from "../src/parsed_logic.ts";

test.each<[key: unknown, want: string]>([
  [new Scalar("@s/a@<1"), "@s/a@<1"],
  [new Scalar(""), ""],
  [new Scalar(1.1), "1.1"],
  [new Scalar(null), "null"],
  ["foo", "foo"],
  [null, "null"],
  [new Alias("v"), "*v"],
  [parseDocument("a: 1").contents, ""],
  [parseDocument("[a]").contents, ""],
  [new Scalar({ a: 1 }), ""],
  [Object.create(null), ""],
])("nameOf(%p) is %j", (key, want) => {
  expect(nameOf(key)).toStrictEqual(want);
});

test.each<[node: unknown, want: readonly number[]]>([
  // Where the value ends, and where what comes after it does.
  [{ range: [3, 5, 8] }, [3, 5, 8]],
  [new Scalar("a"), []],
  [{ range: null }, []],
  [{ range: "0,1" }, []],
  [{}, []],
  ["range", []],
  [null, []],
  [undefined, []],
])("rangeOf(%p) is %j", (node, want) => {
  expect(rangeOf(node)).toStrictEqual(want);
});

test.each<[key: unknown, want: number]>([
  [{ range: [3, 5, 8] }, 3],
  [{ range: [0, 1, 1] }, 0],
  [new Scalar("a"), 0],
  [null, 0],
])("startOf(%p) is %j", (key, want) => {
  expect(startOf(key)).toStrictEqual(want);
});

test.each<[key: unknown, value: unknown, want: number]>([
  [{ range: [3, 5, 5] }, { range: [7, 9, 12] }, 9],
  [{ range: [3, 5, 8] }, null, 5],
  [{ range: [3, 5, 8] }, new Scalar("a"), 5],
  [new Scalar("a"), null, 0],
])("endOf(%p, %p) is %j", (key, value, want) => {
  expect(endOf(key, value)).toStrictEqual(want);
});

test.each<[doc: Document, want: readonly (readonly [Alias, unknown])[]]>([
  [
    parseDocument("a: &v 1\nb: *v\nc: &v x\nd: *v\n"),
    [
      [
        Object.assign(new Alias("v"), { range: [11, 13, 14] }),
        Object.assign(new Scalar(1), {
          anchor: "v",
          range: [6, 7, 8],
          source: "1",
          type: "PLAIN",
        }),
      ],
      [
        Object.assign(new Alias("v"), { range: [25, 27, 28] }),
        Object.assign(new Scalar("x"), {
          anchor: "v",
          range: [20, 21, 22],
          source: "x",
          type: "PLAIN",
        }),
      ],
    ],
  ],
  // No part before it has the anchor.
  [
    parseDocument("a: *v\nb: &v 1\n"),
    [[Object.assign(new Alias("v"), { range: [3, 5, 6] }), undefined]],
  ],
  [parseDocument("a: &v 1\n"), []],
  [parseDocument(""), []],
])("aliasTargets(document %#)", (doc, want) => {
  expect(aliasTargets(doc)).toStrictEqual(want);
});

test.each<[doc: Document, path: readonly string[], want: Mapping | null]>([
  [
    parseDocument("x:\n  a: 1 # by\n  &k '@s/b': &v 2\n"),
    ["x"],
    {
      isInBraces: false,
      start: 5,
      end: 33,
      entries: [
        { name: "a", start: 5, end: 9 },
        { name: "@s/b", start: 20, end: 32 },
      ],
    },
  ],
  [
    parseDocument('{"p":{"x":{"a":"1"}}}'),
    ["p", "x"],
    {
      isInBraces: true,
      start: 10,
      end: 19,
      entries: [{ name: "a", start: 11, end: 18 }],
    },
  ],
  // Of a key written twice JSON.parse takes the last.
  [
    parseDocument('{"x":{"a":1},"x":{}}', { uniqueKeys: false }),
    ["x"],
    { isInBraces: true, start: 17, end: 19, entries: [] },
  ],
  [parseDocument('{"x":{"a":1},"x":1}', { uniqueKeys: false }), ["x"], null],
  // An alias leads to where the mapping is written.
  [
    parseDocument("y: &o { a: 1 }\nx: *o\n"),
    ["x"],
    {
      isInBraces: true,
      start: 6,
      end: 14,
      entries: [{ name: "a", start: 8, end: 12 }],
    },
  ],
  [
    parseDocument("a: 1"),
    [],
    {
      isInBraces: false,
      start: 0,
      end: 4,
      entries: [{ name: "a", start: 0, end: 4 }],
    },
  ],
  [parseDocument("x: 1"), ["x"], null],
  [parseDocument("x: 1"), ["x", "y"], null],
  [parseDocument("x: [a]"), ["x"], null],
  [parseDocument("y: {}"), ["x"], null],
  [parseDocument(""), ["x"], null],
])("mappingIn(%s, %j) is %j", (doc, path, want) => {
  expect(mappingIn(doc, path)).toStrictEqual(want);
});

test.each<[doc: Document, want: readonly AliasUse[]]>([
  [
    parseDocument("a: &v 1\nb: *v\nc: [*v, { d: *v }]\n"),
    [
      { anchor: "v", at: 11, from: 6, to: 7 },
      { anchor: "v", at: 18, from: 6, to: 7 },
      { anchor: "v", at: 27, from: 6, to: 7 },
    ],
  ],
  // The same name given again is another part from there on.
  [
    parseDocument("a: &v 1\nb: *v\nc: &v 22\nd: *v\n"),
    [
      { anchor: "v", at: 11, from: 6, to: 7 },
      { anchor: "v", at: 26, from: 20, to: 22 },
    ],
  ],
  [
    parseDocument("&k a: 1\n? *k\n: 2\n"),
    [{ anchor: "k", at: 10, from: 3, to: 4 }],
  ],
  [
    parseDocument("a: &m { b: *m }\n"),
    [{ anchor: "m", at: 11, from: 6, to: 15 }],
  ],
  [parseDocument("a: &v 1\n"), []],
  [parseDocument(""), []],
])("aliasUsesIn(%s) is %j", (doc, want) => {
  expect(aliasUsesIn(doc)).toStrictEqual(want);
});

const TWO_ENTRIES: Mapping = {
  isInBraces: false,
  start: 10,
  end: 30,
  entries: [
    { name: "a", start: 10, end: 19 },
    { name: "b", start: 20, end: 30 },
  ],
};

test.each<[layout: Layout, want: ReadonlyMap<string, string>]>([
  [{ mapping: TWO_ENTRIES, uses: [] }, new Map()],
  // Used from the other entry, and from after the mapping.
  [
    {
      mapping: TWO_ENTRIES,
      uses: [{ anchor: "v", at: 25, from: 15, to: 19 }],
    },
    new Map([["a", "v"]]),
  ],
  [
    {
      mapping: TWO_ENTRIES,
      uses: [
        { anchor: "k", at: 40, from: 10, to: 11 },
        { anchor: "w", at: 50, from: 20, to: 30 },
      ],
    },
    new Map([
      ["a", "k"],
      ["b", "w"],
    ]),
  ],
  // An entry that uses only itself, or something outside, can go.
  [
    {
      mapping: TWO_ENTRIES,
      uses: [
        { anchor: "v", at: 17, from: 13, to: 15 },
        { anchor: "w", at: 25, from: 2, to: 5 },
      ],
    },
    new Map(),
  ],
  // The whole mapping is used elsewhere, or what the mapping is in.
  [
    {
      mapping: TWO_ENTRIES,
      uses: [{ anchor: "o", at: 40, from: 10, to: 30 }],
    },
    new Map([
      ["a", "o"],
      ["b", "o"],
    ]),
  ],
  [
    {
      mapping: TWO_ENTRIES,
      uses: [
        { anchor: "p", at: 40, from: 2, to: 35 },
        { anchor: "v", at: 25, from: 15, to: 19 },
      ],
    },
    new Map([
      ["a", "v"],
      ["b", "p"],
    ]),
  ],
  [
    { mapping: null, uses: [{ anchor: "o", at: 40, from: 10, to: 30 }] },
    new Map(),
  ],
])("sharedAnchors(%j) is %p", (layout, want) => {
  expect(sharedAnchors(layout)).toStrictEqual(want);
});

test.each<[doc: Document, path: readonly string[], want: Layout]>([
  [
    parseDocument("x: { a: &v 1 }\ny: *v\n"),
    ["x"],
    {
      mapping: {
        isInBraces: true,
        start: 3,
        end: 14,
        entries: [{ name: "a", start: 5, end: 12 }],
      },
      uses: [{ anchor: "v", at: 18, from: 11, to: 12 }],
    },
  ],
  [parseDocument("y: 1\n"), ["x"], { mapping: null, uses: [] }],
])("layoutOf(%s, %j) is %j", (doc, path, want) => {
  expect(layoutOf(doc, path)).toStrictEqual(want);
});

const TOO_DEEP: Parsed<never> = {
  kind: "malformed",
  message: "malformed manifest: it is nested too deep",
};

test.each<
  [content: string, keys: "unique" | "repeated", want: Parsed<ReadDocument>]
>([
  [
    "a: 1.10\nb: yes\nc: null\n1.10: '2'\n",
    "unique",
    {
      kind: "parsed",
      value: {
        doc: parseDocument("a: 1.10\nb: yes\nc: null\n1.10: '2'\n", {
          logLevel: "error",
          schema: "failsafe",
        }),
        value: { a: "1.10", b: "yes", c: "null", "1.10": "2" },
      },
    },
  ],
  [
    "\uFEFFa: &v 1\nb: *v\n",
    "unique",
    {
      kind: "parsed",
      value: {
        doc: parseDocument("\uFEFFa: &v 1\nb: *v\n", {
          logLevel: "error",
          schema: "failsafe",
        }),
        value: { a: "1", b: "1" },
      },
    },
  ],
  [
    "",
    "unique",
    {
      kind: "parsed",
      value: {
        doc: parseDocument("", { logLevel: "error", schema: "failsafe" }),
        value: null,
      },
    },
  ],
  [
    "a: 1\na: 2\n",
    "unique",
    {
      kind: "malformed",
      message:
        "malformed manifest: Map keys must be unique at line 2, column 1:\n\na: 1\na: 2\n^\n",
    },
  ],
  [
    '{"a":"1","a":"2"}',
    "repeated",
    {
      kind: "parsed",
      value: {
        doc: parseDocument('{"a":"1","a":"2"}', {
          logLevel: "error",
          schema: "failsafe",
          uniqueKeys: false,
        }),
        value: { a: "2" },
      },
    },
  ],
  [
    "a: *v\n",
    "unique",
    {
      kind: "malformed",
      message:
        "malformed manifest: Unresolved alias (the anchor must be set before the alias): v",
    },
  ],
  [`x: ${"[".repeat(50_000)}${"]".repeat(50_000)}`, "unique", TOO_DEEP],
  [`${'{"a":'.repeat(50_000)}1${"}".repeat(50_000)}`, "repeated", TOO_DEEP],
])("readAsWritten(%.80s, %j)", (content, keys, want) => {
  expect(readAsWritten(content, keys)).toStrictEqual(want);
});
