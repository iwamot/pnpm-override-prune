import { expect, test } from "bun:test";
import type { Mapping } from "../src/mapping_logic.ts";
import type { Parsed } from "../src/parsed_logic.ts";
import {
  type Cut,
  cutAfterInFlow,
  cutInFlow,
  cutsInBlock,
  cutsInFlow,
  endOfLine,
  endOfParent,
  type GapParts,
  gapBefore,
  partsOfGap,
  removeKeys,
  startWithComments,
  withCuts,
} from "../src/splice_logic.ts";

test.each<
  [
    content: string,
    path: readonly string[],
    keys: ReadonlySet<string>,
    want: Parsed<string>,
  ]
>([
  // A key a line. The comments right above a key go with it, and those with a
  // blank line after them stay.
  [
    `# Settings.
packages:
  - "."   # odd   spaces

overrides:
  # About both.

  # About a.
  #
  a: ">=1" # by a
  # About b.
  "@s/b@<1": >-
    1.0
    || 2.0
  c: '3'

# About z.
z: 1
`,
    ["overrides"],
    new Set(["a", "@s/b@<1"]),
    {
      kind: "parsed",
      value: `# Settings.
packages:
  - "."   # odd   spaces

overrides:
  # About both.

  c: '3'

# About z.
z: 1
`,
    },
  ],
  [
    "x:\r\n  a: 1\r\n  b: 2\r\nz: 1\r\n",
    ["x"],
    new Set(["b"]),
    { kind: "parsed", value: "x:\r\n  a: 1\r\nz: 1\r\n" },
  ],
  // The last line may have no line break.
  [
    "x:\n  a: 1\n  b: 2",
    ["x"],
    new Set(["a"]),
    { kind: "parsed", value: "x:\n  b: 2" },
  ],
  [
    "x:\n  a: 1\n  b: 2",
    ["x"],
    new Set(["b"]),
    { kind: "parsed", value: "x:\n  a: 1\n" },
  ],
  // A mapping without a key left would be null.
  [
    "x: # note\n  a: 1\n  b: 2\nz: 1\n",
    ["x"],
    new Set(["a", "b"]),
    { kind: "parsed", value: "x: {} # note\nz: 1\n" },
  ],
  // Keys are told apart as they are written.
  [
    "x:\n  1.1: 1\n  1.10: 1\n  '1.1.0': 1\n",
    ["x"],
    new Set(["1.10"]),
    { kind: "parsed", value: "x:\n  1.1: 1\n  '1.1.0': 1\n" },
  ],
  [
    "x:\n  rules:\n    a: 1\n    b: 2\n  a: 3\n",
    ["x", "rules"],
    new Set(["a"]),
    { kind: "parsed", value: "x:\n  rules:\n    b: 2\n  a: 3\n" },
  ],
  [
    "\uFEFFx:\n  a: 1\n  b: 2\n",
    ["x"],
    new Set(["a"]),
    { kind: "parsed", value: "\uFEFFx:\n  b: 2\n" },
  ],
  // JSON, as npm, pnpm and people write it.
  [
    `{
  "files": ["a",   "b"],
  "overrides": {
    "a": "1",
    "b": "2",
    "c": "3"
  },
  "z": 1
}
`,
    ["overrides"],
    new Set(["a"]),
    {
      kind: "parsed",
      value: `{
  "files": ["a",   "b"],
  "overrides": {
    "b": "2",
    "c": "3"
  },
  "z": 1
}
`,
    },
  ],
  [
    '{\n\t"overrides": {\n\t\t"a": "1",\n\t\t"b": "2",\n\t\t"c": "3"\n\t}\n}',
    ["overrides"],
    new Set(["b", "c"]),
    {
      kind: "parsed",
      value: '{\n\t"overrides": {\n\t\t"a": "1"\n\t}\n}',
    },
  ],
  [
    '{"x":{"a":"1","b":"2","c":"3"}}',
    ["x"],
    new Set(["b"]),
    { kind: "parsed", value: '{"x":{"a":"1","c":"3"}}' },
  ],
  [
    '{\r\n  "x": {\r\n    "a": "1"\r\n  }\r\n}\r\n',
    ["x"],
    new Set(["a"]),
    { kind: "parsed", value: '{\r\n  "x": {}\r\n}\r\n' },
  ],
  // The last of two containers is the one that counts for JSON.
  [
    '{"x":{"a":"1"},"x":{"a":"2","b":"3"}}',
    ["x"],
    new Set(["a"]),
    { kind: "parsed", value: '{"x":{"a":"1"},"x":{"b":"3"}}' },
  ],
  [
    '{"x":{"a":"1","b":"2","a":"3"}}',
    ["x"],
    new Set(["a"]),
    { kind: "parsed", value: '{"x":{"b":"2"}}' },
  ],
  // Braces in YAML may have comments.
  [
    "x: {\n    # about a, {it}\n    a: 1, # by a\n    b: '#', # by b\n    # about c\n    c: 3, # by c\n    # left\n  } # shut\n",
    ["x"],
    new Set(["a", "c"]),
    {
      kind: "parsed",
      value: "x: {\n    b: '#', # by b\n    # left\n  } # shut\n",
    },
  ],
  ["x: 1\n", ["x"], new Set(["a"]), { kind: "parsed", value: "x: 1\n" }],
  ["x: {}\n", ["x"], new Set(["a"]), { kind: "parsed", value: "x: {}\n" }],
  [
    "x:\n  a: 1\n",
    ["x"],
    new Set([]),
    { kind: "parsed", value: "x:\n  a: 1\n" },
  ],
  [
    "x:\n  a: 1\n",
    ["x"],
    new Set(["b"]),
    { kind: "parsed", value: "x:\n  a: 1\n" },
  ],
  ["", ["x"], new Set(["a"]), { kind: "parsed", value: "" }],
  [
    `{"x":{"a":${"[".repeat(50_000)}${"]".repeat(50_000)}}}`,
    ["x"],
    new Set(["a"]),
    {
      kind: "malformed",
      message: "malformed manifest: it is nested too deep",
    },
  ],
])("removeKeys(%.80s, %j, %p) is %j", (content, path, keys, want) => {
  expect(removeKeys(content, path, keys)).toStrictEqual(want);
});

test.each<[content: string, cuts: readonly Cut[], want: string]>([
  ["abcdef", [{ from: 1, to: 3, text: "" }], "adef"],
  [
    "abcdef",
    [
      { from: 0, to: 0, text: "<" },
      { from: 2, to: 4, text: "--" },
      { from: 5, to: 6, text: "" },
    ],
    "<ab--e",
  ],
  ["abc", [], "abc"],
])("withCuts(%j, %j) is %j", (content, cuts, want) => {
  expect(withCuts(content, cuts)).toStrictEqual(want);
});

const THREE = "{ a: 1, b: 2, c: 3 }";
const IN_THREE: Mapping = {
  isInBraces: true,
  start: 0,
  end: 20,
  entries: [
    { name: "a", start: 2, end: 6 },
    { name: "b", start: 8, end: 12 },
    { name: "c", start: 14, end: 18 },
  ],
};

test.each<
  [
    content: string,
    mapping: Mapping,
    keys: ReadonlySet<string>,
    want: readonly Cut[],
  ]
>([
  [THREE, IN_THREE, new Set([]), []],
  [THREE, IN_THREE, new Set(["a"]), [{ from: 2, to: 8, text: "" }]],
  [THREE, IN_THREE, new Set(["b"]), [{ from: 8, to: 14, text: "" }]],
  [THREE, IN_THREE, new Set(["c"]), [{ from: 12, to: 18, text: "" }]],
  [
    THREE,
    IN_THREE,
    new Set(["a", "c"]),
    [
      { from: 2, to: 8, text: "" },
      { from: 12, to: 18, text: "" },
    ],
  ],
  [THREE, IN_THREE, new Set(["b", "c"]), [{ from: 6, to: 18, text: "" }]],
  [
    THREE,
    IN_THREE,
    new Set(["a", "b", "c"]),
    [{ from: 0, to: 20, text: "{}" }],
  ],
  [
    "{ }",
    { isInBraces: true, start: 0, end: 3, entries: [] },
    new Set(["a"]),
    [],
  ],
])("cutsInFlow(%j, %j, %p) is %j", (content, mapping, keys, want) => {
  expect(cutsInFlow(content, mapping, keys)).toStrictEqual(want);
});

test.each<[content: string, mapping: Mapping, index: number, want: Cut]>([
  [THREE, IN_THREE, 0, { from: 2, to: 8, text: "" }],
  [THREE, IN_THREE, 1, { from: 8, to: 14, text: "" }],
  // The comment by the entry goes, and the one above the next stays.
  [
    "{\n  a: 1, # by a\n  # up b\n  b: 2\n}",
    {
      isInBraces: true,
      start: 0,
      end: 35,
      entries: [
        { name: "a", start: 4, end: 8 },
        { name: "b", start: 29, end: 33 },
      ],
    },
    0,
    { from: 4, to: 19, text: "" },
  ],
  // "{#" would be no comment.
  [
    "{a: 1,\n  # up b\n  b: 2}",
    {
      isInBraces: true,
      start: 0,
      end: 23,
      entries: [
        { name: "a", start: 1, end: 5 },
        { name: "b", start: 18, end: 22 },
      ],
    },
    0,
    { from: 1, to: 9, text: " " },
  ],
])("cutInFlow(%j, %j, %j) is %j", (content, mapping, index, want) => {
  expect(cutInFlow(content, mapping, index)).toStrictEqual(want);
});

test.each<[content: string, mapping: Mapping, lastKept: number, want: Cut]>([
  [THREE, IN_THREE, 1, { from: 12, to: 18, text: "" }],
  [THREE, IN_THREE, 0, { from: 6, to: 18, text: "" }],
  // The comma stays where there was one before the brace.
  [
    "{a: 1, b: 2,}",
    {
      isInBraces: true,
      start: 0,
      end: 13,
      entries: [
        { name: "a", start: 1, end: 5 },
        { name: "b", start: 7, end: 11 },
      ],
    },
    0,
    { from: 5, to: 12, text: "," },
  ],
  // The comment by the entry that stays may not take in the brace.
  [
    "{a: 1, # by a\n  b: 2}",
    {
      isInBraces: true,
      start: 0,
      end: 21,
      entries: [
        { name: "a", start: 1, end: 5 },
        { name: "b", start: 16, end: 20 },
      ],
    },
    0,
    { from: 5, to: 20, text: " # by a\n  " },
  ],
  [
    "{a: 1, # by a\n  b: 2\n}",
    {
      isInBraces: true,
      start: 0,
      end: 22,
      entries: [
        { name: "a", start: 1, end: 5 },
        { name: "b", start: 16, end: 20 },
      ],
    },
    0,
    { from: 5, to: 20, text: " # by a" },
  ],
])("cutAfterInFlow(%j, %j, %j) is %j", (content, mapping, lastKept, want) => {
  expect(cutAfterInFlow(content, mapping, lastKept)).toStrictEqual(want);
});

test.each<[gap: string, want: GapParts]>([
  [", ", { comma: ",", beside: "", apart: " ", own: "" }],
  ["\n  ", { comma: "", beside: "", apart: "\n  ", own: "" }],
  [
    ", # by, one\n  # up\n  ",
    { comma: ",", beside: " # by, one", apart: "\n  ", own: "# up\n  " },
  ],
  [
    ",\r\n\r\n  # apart\r\n\r\n  # up\r\n  #\r\n  &k ",
    {
      comma: ",",
      beside: "",
      apart: "\r\n\r\n  # apart\r\n\r\n  ",
      own: "# up\r\n  #\r\n  &k ",
    },
  ],
  // A comma after a comment, which may hold one too.
  [
    " # a, b\n  , ? ",
    { comma: " # a, b\n  ,", beside: "", apart: " ", own: "? " },
  ],
  ["", { comma: "", beside: "", apart: "", own: "" }],
])("partsOfGap(%j) is %j", (gap, want) => {
  expect(partsOfGap(gap)).toStrictEqual(want);
});

test.each<
  [
    content: string,
    mapping: Mapping,
    index: number,
    want: GapParts & { readonly at: number },
  ]
>([
  [THREE, IN_THREE, 0, { at: 1, comma: "", beside: "", apart: " ", own: "" }],
  [THREE, IN_THREE, 1, { at: 6, comma: ",", beside: "", apart: " ", own: "" }],
  [THREE, IN_THREE, 3, { at: 18, comma: "", beside: "", apart: " ", own: "" }],
])("gapBefore(%j, %j, %j) is %j", (content, mapping, index, want) => {
  expect(gapBefore(content, mapping, index)).toStrictEqual(want);
});

const LINES = "x:\n  # up a\n  a: 1 # by a\n  b: 2\nz: 1\n";
const IN_LINES: Mapping = {
  isInBraces: false,
  start: 14,
  end: 32,
  entries: [
    { name: "a", start: 14, end: 18 },
    { name: "b", start: 28, end: 32 },
  ],
};

test.each<
  [
    content: string,
    mapping: Mapping,
    keys: ReadonlySet<string>,
    want: readonly Cut[],
  ]
>([
  [LINES, IN_LINES, new Set(["a"]), [{ from: 3, to: 26, text: "" }]],
  [LINES, IN_LINES, new Set(["b"]), [{ from: 26, to: 33, text: "" }]],
  [
    LINES,
    IN_LINES,
    new Set(["a", "b"]),
    [
      { from: 2, to: 2, text: " {}" },
      { from: 3, to: 26, text: "" },
      { from: 26, to: 33, text: "" },
    ],
  ],
  [LINES, IN_LINES, new Set(["c"]), []],
  [LINES, IN_LINES, new Set([]), []],
])("cutsInBlock(%j, %j, %p) is %j", (content, mapping, keys, want) => {
  expect(cutsInBlock(content, mapping, keys)).toStrictEqual(want);
});

test.each<[content: string, position: number, want: number]>([
  ["x:\n  a: 1", 5, 3],
  ["x:\n  # one\n  # two\n  a: 1", 21, 3],
  // A blank line, or one with something else, is between them.
  ["x:\n  # one\n\n  a: 1", 14, 12],
  ["x:\n  b: 1 # one\n  a: 1", 18, 16],
  // A comment without an indent belongs to the file.
  ["x:\n# one\n  a: 1", 11, 9],
  ["  # one\n  a: 1", 10, 0],
  ["a: 1", 0, 0],
  ["", 0, 0],
])("startWithComments(%j, %j) is %j", (content, position, want) => {
  expect(startWithComments(content, position)).toStrictEqual(want);
});

test.each<[content: string, position: number, want: number]>([
  ["a: 1\nb: 2\n", 4, 5],
  ["a: 1 # by\r\nb: 2\n", 4, 11],
  ["a: 1 # by", 4, 9],
  // The text of "|" ends after its line break.
  ["a: |\n  x\nb: 1\n", 9, 9],
  ["\na", 0, 1],
  ["", 0, 0],
])("endOfLine(%j, %j) is %j", (content, position, want) => {
  expect(endOfLine(content, position)).toStrictEqual(want);
});

test.each<[content: string, position: number, want: number]>([
  ["x:\n  a: 1", 3, 2],
  ["z: 1\nx: &all # note\n  a: 1", 20, 12],
  ["x:  \r\n\r\n  # apart\r\n\r\n  a: 1", 21, 2],
  ["z: 1\n  rules:\n    a: 1", 14, 13],
])("endOfParent(%j, %j) is %j", (content, position, want) => {
  expect(endOfParent(content, position)).toStrictEqual(want);
});
