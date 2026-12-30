import { expect, test } from "bun:test";
import type { Parsed } from "../src/parsed_logic.ts";
import type { AuditEntry } from "../src/pipeline_logic.ts";
import {
  holdsText,
  type Manifest,
  type PackageJsonRemoval,
  type PrunableKeys,
  prunableKeys,
  pruneManifests,
  type Rewrite,
  removeFromPackageJson,
  removeFromWorkspaceYaml,
  textOf,
} from "../src/rewrite_logic.ts";

const PACKAGE_JSON = `{
  "name": "app",
  "overrides": {
    "a": "1",
    "b": "1"
  },
  "pnpm": {
    "overrides": { "a": "2", "b": "2" },
    "patchedDependencies": {}
  },
  "aube": { "overrides": { "a": "3" } },
  "resolutions": {
    "a": "4",
    "@s/b@<2": "4"
  }
}
`;

test.each<[content: string, removal: PackageJsonRemoval, want: Parsed<string>]>(
  [
    [
      PACKAGE_JSON,
      new Map([
        ["package.json:overrides", ["b"]],
        ["package.json:pnpm.overrides", ["a"]],
        ["package.json:aube.overrides", ["a"]],
        ["package.json:resolutions", ["@s/b@<2"]],
      ]),
      {
        kind: "parsed",
        value: `{
  "name": "app",
  "overrides": {
    "a": "1"
  },
  "pnpm": {
    "overrides": { "b": "2" },
    "patchedDependencies": {}
  },
  "aube": { "overrides": {} },
  "resolutions": {
    "a": "4"
  }
}
`,
      },
    ],
    [PACKAGE_JSON, new Map(), { kind: "parsed", value: PACKAGE_JSON }],
    [
      '{"overrides":["a"]}',
      new Map([["package.json:overrides", ["a"]]]),
      { kind: "parsed", value: '{"overrides":["a"]}' },
    ],
    // The one of two that JSON.parse, and so the audit, reads.
    [
      '{"overrides":{"a":"1"},"overrides":{"a":"2"}}',
      new Map([["package.json:overrides", ["a"]]]),
      { kind: "parsed", value: '{"overrides":{"a":"1"},"overrides":{}}' },
    ],
    [
      `{"z":${"[".repeat(50_000)}${"]".repeat(50_000)}}`,
      new Map([
        ["package.json:overrides", ["a"]],
        ["package.json:resolutions", ["a"]],
      ]),
      {
        kind: "malformed",
        message: "malformed manifest: it is nested too deep",
      },
    ],
  ],
)("removeFromPackageJson(%.80s, %p)", (content, removal, want) => {
  expect(removeFromPackageJson(content, removal)).toStrictEqual(want);
});

test.each<[content: string, keys: readonly string[], want: Parsed<string>]>([
  [
    "packages:\n  - a\noverrides:\n  # Why a.\n  a: 1\n  b: 2 # why b\n",
    ["a"],
    {
      kind: "parsed",
      value: "packages:\n  - a\noverrides:\n  b: 2 # why b\n",
    },
  ],
  [
    "overrides:\n  unused: warn\n  rules:\n    unused: 1\n    b: 2\n",
    ["unused"],
    {
      kind: "parsed",
      value: "overrides:\n  unused: warn\n  rules:\n    b: 2\n",
    },
  ],
  ["packages: []\n", ["a"], { kind: "parsed", value: "packages: []\n" }],
  [
    "a: *v\n",
    ["a"],
    {
      kind: "malformed",
      message:
        "malformed manifest: Unresolved alias (the anchor must be set before the alias): v",
    },
  ],
])("removeFromWorkspaceYaml(%j, %j) is %j", (content, keys, want) => {
  expect(removeFromWorkspaceYaml(content, keys)).toStrictEqual(want);
});

test.each<[bytes: Uint8Array | null, want: string | null]>([
  [new Uint8Array([0x61, 0xc3, 0xa9]), "aé"],
  // The mark at the start is kept, so that writing the text back keeps it.
  [new Uint8Array([0xef, 0xbb, 0xbf, 0x61]), "\uFEFFa"],
  [new Uint8Array([0x61, 0xe9]), "a\uFFFD"],
  [new Uint8Array([]), ""],
  [null, null],
])("textOf(%p) is %j", (bytes, want) => {
  expect(textOf(bytes)).toStrictEqual(want);
});

test.each<[bytes: Uint8Array | null, text: string, want: boolean]>([
  [new Uint8Array([0x61, 0xc3, 0xa9]), "aé", true],
  [new Uint8Array([0xef, 0xbb, 0xbf, 0x61]), "\uFEFFa", true],
  [new Uint8Array([]), "", true],
  // Latin-1, of which a reader of UTF-8 makes the replacement character.
  [new Uint8Array([0x61, 0xe9]), "a\uFFFD", false],
  // A file with that character in it is UTF-8.
  [new Uint8Array([0x61, 0xef, 0xbf, 0xbd]), "a\uFFFD", true],
  [new Uint8Array([0x61, 0x62]), "a", false],
  // The file is gone.
  [null, "a", false],
  [null, "", false],
])("holdsText(%p, %j) is %j", (bytes, text, want) => {
  expect(holdsText(bytes, text)).toStrictEqual(want);
});

const ENTRIES: readonly AuditEntry[] = [
  {
    override: { key: "a", spec: "1", source: "package.json:overrides" },
    result: { status: "prune", value: "1.0.0" },
  },
  {
    override: { key: "b", spec: "1", source: "package.json:overrides" },
    result: { status: "keep", value: "1.0.0" },
  },
  {
    override: { key: "a", spec: "2", source: "package.json:resolutions" },
    result: { status: "prune", value: "1.0.0" },
  },
  {
    override: { key: "c", spec: "2", source: "package.json:resolutions" },
    result: { status: "prune", value: "1.0.0" },
  },
  {
    override: { key: "a", spec: "3", source: "pnpm-workspace.yaml" },
    result: { status: "skip", value: "(protocol spec)" },
  },
  {
    override: { key: "b", spec: "3", source: "pnpm-workspace.yaml" },
    result: { status: "error", value: "(registry miss)" },
  },
  {
    override: { key: "c", spec: "3", source: "pnpm-workspace.yaml" },
    result: { status: "prune", value: "(unused)" },
  },
];

test.each<[entries: readonly AuditEntry[], want: PrunableKeys]>([
  [
    ENTRIES,
    {
      packageJson: new Map([
        ["package.json:overrides", ["a"]],
        ["package.json:resolutions", ["a", "c"]],
      ]),
      workspace: ["c"],
    },
  ],
  [
    [
      {
        override: { key: "a", spec: "3", source: "aube-workspace.yaml" },
        result: { status: "prune", value: "(unused)" },
      },
    ],
    { packageJson: new Map(), workspace: ["a"] },
  ],
  [[], { packageJson: new Map(), workspace: [] }],
])("prunableKeys(%j) is %p", (entries, want) => {
  expect(prunableKeys(entries)).toStrictEqual(want);
});

const ONLY_WORKSPACE: readonly AuditEntry[] = [
  {
    override: { key: "c", spec: "3", source: "pnpm-workspace.yaml" },
    result: { status: "prune", value: "(unused)" },
  },
];

test.each<
  [
    packageJson: Manifest,
    workspace: Manifest | null,
    entries: readonly AuditEntry[],
    want: Parsed<readonly Rewrite[]>,
  ]
>([
  // What is kept, skipped or in error stays, under the same key as well.
  [
    {
      path: "package.json",
      content:
        '{"overrides":{"a":"1","b":"1"},"resolutions":{"a":"2","c":"2"}}',
    },
    {
      path: "pnpm-workspace.yaml",
      content: "overrides:\n  a: 3\n  b: 3\n  c: 3\n",
    },
    ENTRIES,
    {
      kind: "parsed",
      value: [
        {
          path: "package.json",
          before:
            '{"overrides":{"a":"1","b":"1"},"resolutions":{"a":"2","c":"2"}}',
          content: '{"overrides":{"b":"1"},"resolutions":{}}',
        },
        {
          path: "pnpm-workspace.yaml",
          before: "overrides:\n  a: 3\n  b: 3\n  c: 3\n",
          content: "overrides:\n  a: 3\n  b: 3\n",
        },
      ],
    },
  ],
  // A file that nothing goes from is not written.
  [
    { path: "package.json", content: '{"overrides":{"c":"1"}}' },
    { path: "pnpm-workspace.yaml", content: "overrides:\n  c: 3\n" },
    ONLY_WORKSPACE,
    {
      kind: "parsed",
      value: [
        {
          path: "pnpm-workspace.yaml",
          before: "overrides:\n  c: 3\n",
          content: "overrides: {}\n",
        },
      ],
    },
  ],
  [
    { path: "package.json", content: "{}" },
    null,
    ONLY_WORKSPACE,
    { kind: "parsed", value: [] },
  ],
  [
    { path: "package.json", content: "{}" },
    { path: "pnpm-workspace.yaml", content: "" },
    [],
    { kind: "parsed", value: [] },
  ],
  // Neither file is given when one cannot be read.
  [
    {
      path: "package.json",
      content: '{"overrides":{"a":"1"},"resolutions":{}}',
    },
    { path: "pnpm-workspace.yaml", content: "a: *v\n" },
    ENTRIES,
    {
      kind: "malformed",
      message:
        "malformed manifest: Unresolved alias (the anchor must be set before the alias): v",
    },
  ],
  [
    {
      path: "package.json",
      content: `{"z":${"[".repeat(50_000)}${"]".repeat(50_000)}}`,
    },
    { path: "pnpm-workspace.yaml", content: "overrides:\n  c: 3\n" },
    ENTRIES,
    {
      kind: "malformed",
      message: "malformed manifest: it is nested too deep",
    },
  ],
])("pruneManifests(%#)", (packageJson, workspace, entries, want) => {
  expect(pruneManifests(packageJson, workspace, entries)).toStrictEqual(want);
});
