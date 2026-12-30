import { expect, test } from "bun:test";
import {
  buildWorkspaceDirectDeps,
  collectOverridesFromMap,
  type DirectDep,
  directDepsIn,
  mappingAt,
  type Override,
  type OverrideSource,
  parseManifestJson,
  parsePackageJsonOverrides,
  parseWorkspaceOverrides,
  parseWorkspaceReleaseAge,
  parseWorkspaceYaml,
  releaseAgeSettings,
  type WorkspaceDirectDeps,
  type WorkspaceFilename,
  withAnchors,
  workspaceOverridesPath,
} from "../src/manifest_logic.ts";
import type { Parsed } from "../src/parsed_logic.ts";
import type { ReleaseAgeSettings } from "../src/release-age_logic.ts";

test.each<
  [
    root: Record<string, unknown>,
    path: readonly string[],
    want: Record<string, unknown> | null,
  ]
>([
  [{ a: { b: { c: "1" } } }, ["a", "b"], { c: "1" }],
  [{ a: "1" }, [], { a: "1" }],
  [{ a: "1" }, ["a"], null],
  [{ a: "1" }, ["a", "length"], null],
  [{ a: ["b"] }, ["a"], null],
  [{ a: null }, ["a"], null],
  [{ a: {} }, ["b", "a"], null],
])("mappingAt(%j, %j) is %j", (root, path, want) => {
  expect(mappingAt(root, path)).toStrictEqual(want);
});

test.each<
  [
    obj: Record<string, unknown>,
    source: OverrideSource,
    want: readonly Override[],
  ]
>([
  [
    { b: ">=1", "@s/a@<2": "^2", c: "" },
    "package.json:resolutions",
    [
      { key: "b", spec: ">=1", source: "package.json:resolutions" },
      { key: "@s/a@<2", spec: "^2", source: "package.json:resolutions" },
      { key: "c", spec: "", source: "package.json:resolutions" },
    ],
  ],
  // npm's nested form, with "." for the package itself.
  [
    { a: { ".": "1", b: { c: "2" } }, d: "3" },
    "package.json:overrides",
    [
      { key: "a>.", spec: "1", source: "package.json:overrides" },
      { key: "a>b>c", spec: "2", source: "package.json:overrides" },
      { key: "d", spec: "3", source: "package.json:overrides" },
    ],
  ],
  [
    { "": { a: "1" } },
    "package.json:overrides",
    [{ key: "a", spec: "1", source: "package.json:overrides" }],
  ],
  [{ a: 1, b: null, c: ["1"], d: true, e: {} }, "package.json:overrides", []],
  [{}, "package.json:overrides", []],
])("collectOverridesFromMap(%j, %j) is %j", (obj, source, want) => {
  expect(collectOverridesFromMap(obj, source)).toStrictEqual(want);
});

// The words after "malformed manifest: " are those of Bun, which runs the
// tests, or of the YAML parser.
const NO_JSON: Parsed<never> = {
  kind: "malformed",
  message: "malformed manifest: JSON Parse error: Unexpected EOF",
};

test.each<[content: string, want: Parsed<unknown>]>([
  ['{"a": {"b": ["é"]}}', { kind: "parsed", value: { a: { b: ["é"] } } }],
  ["\r\n[1]\n", { kind: "parsed", value: [1] }],
  ["null", { kind: "parsed", value: null }],
  ["\uFEFF{}", { kind: "parsed", value: {} }],
  // Of a key written twice the last counts.
  ['{"a": 1, "a": 2}', { kind: "parsed", value: { a: 2 } }],
  ["", NO_JSON],
  ["\uFEFF", NO_JSON],
  [
    "\uFEFF\uFEFF{}",
    {
      kind: "malformed",
      message:
        "malformed manifest: JSON Parse error: Unrecognized token '\uFEFF'",
    },
  ],
  [
    '{"a": 1,}',
    {
      kind: "malformed",
      message:
        "malformed manifest: JSON Parse error: Property name must be a string literal",
    },
  ],
])("parseManifestJson(%j) is %j", (content, want) => {
  expect(parseManifestJson(content)).toStrictEqual(want);
});

test.each<[content: string, want: Parsed<readonly Override[]>]>([
  // Every location that the README names, in one order.
  [
    `{
  "resolutions": { "a": "4" },
  "aube": { "overrides": { "a": "3" } },
  "pnpm": { "overrides": { "a": "2", "b>c": "2" }, "patchedDependencies": {} },
  "overrides": { "a": "1", "p": { "q": "1" } },
  "dependencies": { "a": "9" }
}`,
    {
      kind: "parsed",
      value: [
        { key: "a", spec: "1", source: "package.json:overrides" },
        { key: "p>q", spec: "1", source: "package.json:overrides" },
        { key: "a", spec: "2", source: "package.json:pnpm.overrides" },
        { key: "b>c", spec: "2", source: "package.json:pnpm.overrides" },
        { key: "a", spec: "3", source: "package.json:aube.overrides" },
        { key: "a", spec: "4", source: "package.json:resolutions" },
      ],
    },
  ],
  [
    '{"overrides": ["a"], "pnpm": "a", "aube": {}, "resolutions": null}',
    { kind: "parsed", value: [] },
  ],
  ["{}", { kind: "parsed", value: [] }],
  ["[]", { kind: "parsed", value: [] }],
  ["null", { kind: "parsed", value: [] }],
  ["", NO_JSON],
])("parsePackageJsonOverrides(%j) is %j", (content, want) => {
  expect(parsePackageJsonOverrides(content)).toStrictEqual(want);
});

test.each<
  [
    importerKey: string,
    manifest: unknown,
    want: readonly (readonly [string, DirectDep])[],
  ]
>([
  [
    "packages/a",
    {
      optionalDependencies: { d: "4" },
      peerDependencies: { c: "3" },
      devDependencies: { a: "2" },
      dependencies: { a: "1", "@s/b": "catalog:" },
      overrides: { e: "5" },
    },
    [
      ["a", { importerKey: "packages/a", depType: "dependencies", spec: "1" }],
      [
        "@s/b",
        {
          importerKey: "packages/a",
          depType: "dependencies",
          spec: "catalog:",
        },
      ],
      [
        "a",
        { importerKey: "packages/a", depType: "devDependencies", spec: "2" },
      ],
      [
        "c",
        { importerKey: "packages/a", depType: "peerDependencies", spec: "3" },
      ],
      [
        "d",
        {
          importerKey: "packages/a",
          depType: "optionalDependencies",
          spec: "4",
        },
      ],
    ],
  ],
  [".", { dependencies: { a: 1, b: null }, devDependencies: ["a"] }, []],
  [".", {}, []],
  [".", null, []],
  [".", ["a"], []],
])("directDepsIn(%j, %j) is %j", (importerKey, manifest, want) => {
  expect(directDepsIn(importerKey, manifest)).toStrictEqual(want);
});

test.each<
  [
    importerContents: ReadonlyMap<string, string>,
    want: Parsed<WorkspaceDirectDeps>,
  ]
>([
  [
    new Map([
      [".", '{"dependencies": {"a": "1"}}'],
      ["packages/b", "[]"],
      ["packages/a", '{"devDependencies": {"a": "2", "b": "2"}}'],
    ]),
    {
      kind: "parsed",
      value: new Map([
        [
          "a",
          [
            { importerKey: ".", depType: "dependencies", spec: "1" },
            {
              importerKey: "packages/a",
              depType: "devDependencies",
              spec: "2",
            },
          ],
        ],
        [
          "b",
          [
            {
              importerKey: "packages/a",
              depType: "devDependencies",
              spec: "2",
            },
          ],
        ],
      ]),
    },
  ],
  [new Map(), { kind: "parsed", value: new Map() }],
  // Without the ranges of one, no verdict could be trusted.
  [
    new Map([
      [".", '{"dependencies": {"a": "1"}}'],
      ["packages/a", ""],
    ]),
    NO_JSON,
  ],
])("buildWorkspaceDirectDeps(%p) is %p", (importerContents, want) => {
  expect(buildWorkspaceDirectDeps(importerContents)).toStrictEqual(want);
});

const TWICE: Parsed<never> = {
  kind: "malformed",
  message:
    "malformed manifest: Map keys must be unique at line 2, column 1:\n\na: 1\na: 2\n^\n",
};

test.each<[content: string, want: Parsed<unknown>]>([
  [
    "a: 1.10\nb: yes\nc: null\n1.10: '2'\n",
    { kind: "parsed", value: { a: 1.1, b: "yes", c: null, "1.1": "2" } },
  ],
  ["\uFEFFa: 1\r\n", { kind: "parsed", value: { a: 1 } }],
  ["a: &v 1\nb: *v\n", { kind: "parsed", value: { a: 1, b: 1 } }],
  ["", { kind: "parsed", value: null }],
  ["a: 1\na: 2\n", TWICE],
])("parseWorkspaceYaml(%j) is %j", (content, want) => {
  expect(parseWorkspaceYaml(content)).toStrictEqual(want);
});

test.each<[workspace: unknown, want: ReleaseAgeSettings]>([
  [
    { minimumReleaseAge: 60, minimumReleaseAgeExclude: ["a", "@s/*"] },
    { minimumReleaseAge: 60, minimumReleaseAgeExclude: ["a", "@s/*"] },
  ],
  [
    { minimumReleaseAge: 0 },
    { minimumReleaseAge: 0, minimumReleaseAgeExclude: [] },
  ],
  [
    { minimumReleaseAgeExclude: "a" },
    { minimumReleaseAge: 1440, minimumReleaseAgeExclude: ["a"] },
  ],
  [
    { minimumReleaseAge: "60", minimumReleaseAgeExclude: ["a", 1, null] },
    { minimumReleaseAge: 1440, minimumReleaseAgeExclude: ["a"] },
  ],
  [
    { minimumReleaseAgeExclude: { a: "b" } },
    { minimumReleaseAge: 1440, minimumReleaseAgeExclude: [] },
  ],
  [{}, { minimumReleaseAge: 1440, minimumReleaseAgeExclude: [] }],
  [null, { minimumReleaseAge: 1440, minimumReleaseAgeExclude: [] }],
  [["a"], { minimumReleaseAge: 1440, minimumReleaseAgeExclude: [] }],
])("releaseAgeSettings(%j) is %j", (workspace, want) => {
  expect(releaseAgeSettings(workspace)).toStrictEqual(want);
});

test.each<[content: string, want: Parsed<ReleaseAgeSettings>]>([
  [
    "minimumReleaseAge: 2880\nminimumReleaseAgeExclude:\n  - webpack\n",
    {
      kind: "parsed",
      value: {
        minimumReleaseAge: 2880,
        minimumReleaseAgeExclude: ["webpack"],
      },
    },
  ],
  [
    "",
    {
      kind: "parsed",
      value: { minimumReleaseAge: 1440, minimumReleaseAgeExclude: [] },
    },
  ],
  ["a: 1\na: 2\n", TWICE],
])("parseWorkspaceReleaseAge(%j) is %j", (content, want) => {
  expect(parseWorkspaceReleaseAge(content)).toStrictEqual(want);
});

test.each<[parsed: unknown, want: readonly string[]]>([
  [{ overrides: { a: "1" } }, ["overrides"]],
  // The grouped form of pnpm 12.24.
  [
    { overrides: { unused: "warn", rules: { a: "1" } } },
    ["overrides", "rules"],
  ],
  [{ overrides: { rules: {} } }, ["overrides", "rules"]],
  // Without a mapping under it, "rules" is a package.
  [{ overrides: { rules: "1.0.0" } }, ["overrides"]],
  [{ overrides: { rules: null } }, ["overrides"]],
  [{ rules: { a: "1" } }, ["overrides"]],
  [{ overrides: null }, ["overrides"]],
  [null, ["overrides"]],
])("workspaceOverridesPath(%j) is %j", (parsed, want) => {
  expect(workspaceOverridesPath(parsed)).toStrictEqual(want);
});

test.each<
  [
    content: string,
    source: WorkspaceFilename,
    want: Parsed<readonly Override[]>,
  ]
>([
  [
    `packages:
  - "."
overrides:
  foo: ">=1.2.3"
  "@s/a@<2": catalog:shared
  "a>b": 2
  c: { d: 3 }
catalog:
  e: 4
`,
    "aube-workspace.yaml",
    {
      kind: "parsed",
      value: [
        { key: "foo", spec: ">=1.2.3", source: "aube-workspace.yaml" },
        {
          key: "@s/a@<2",
          spec: "catalog:shared",
          source: "aube-workspace.yaml",
        },
        { key: "a>b", spec: "2", source: "aube-workspace.yaml" },
        { key: "c>d", spec: "3", source: "aube-workspace.yaml" },
      ],
    },
  ],
  // Without quotes a key and a value are taken as they are written.
  [
    "overrides:\n  1.10: 1.10\n  a: 0x10\n  b: 1e3\n  c: true\n  d: ~\n  e:\n",
    "pnpm-workspace.yaml",
    {
      kind: "parsed",
      value: [
        { key: "1.10", spec: "1.10", source: "pnpm-workspace.yaml" },
        { key: "a", spec: "0x10", source: "pnpm-workspace.yaml" },
        { key: "b", spec: "1e3", source: "pnpm-workspace.yaml" },
        { key: "c", spec: "true", source: "pnpm-workspace.yaml" },
        { key: "d", spec: "~", source: "pnpm-workspace.yaml" },
        { key: "e", spec: "", source: "pnpm-workspace.yaml" },
      ],
    },
  ],
  [
    "overrides:\n  unused: ignore\n  rules:\n    a: '1'\n",
    "pnpm-workspace.yaml",
    {
      kind: "parsed",
      value: [{ key: "a", spec: "1", source: "pnpm-workspace.yaml" }],
    },
  ],
  [
    "overrides:\n  a: &v '1'\n  b: *v\n",
    "pnpm-workspace.yaml",
    {
      kind: "parsed",
      value: [
        { key: "a", spec: "1", source: "pnpm-workspace.yaml", anchor: "v" },
        { key: "b", spec: "1", source: "pnpm-workspace.yaml" },
      ],
    },
  ],
  // What another setting uses as a whole ties each of its entries.
  [
    "overrides: &o\n  a: '1'\n  b: '2'\nx: *o\n",
    "pnpm-workspace.yaml",
    {
      kind: "parsed",
      value: [
        { key: "a", spec: "1", source: "pnpm-workspace.yaml", anchor: "o" },
        { key: "b", spec: "2", source: "pnpm-workspace.yaml", anchor: "o" },
      ],
    },
  ],
  [
    "x: &o\n  a: '1'\noverrides: *o\n",
    "pnpm-workspace.yaml",
    {
      kind: "parsed",
      value: [
        { key: "a", spec: "1", source: "pnpm-workspace.yaml", anchor: "o" },
      ],
    },
  ],
  // A mapping inside itself is read once on the way down.
  [
    "overrides:\n  p: &p\n    a: '1'\n    p: *p\n",
    "pnpm-workspace.yaml",
    {
      kind: "parsed",
      value: [{ key: "p>a", spec: "1", source: "pnpm-workspace.yaml" }],
    },
  ],
  ["overrides: [a]\n", "pnpm-workspace.yaml", { kind: "parsed", value: [] }],
  ["overrides:\n", "pnpm-workspace.yaml", { kind: "parsed", value: [] }],
  ["packages: []\n", "pnpm-workspace.yaml", { kind: "parsed", value: [] }],
  ["- a\n", "pnpm-workspace.yaml", { kind: "parsed", value: [] }],
  ["", "pnpm-workspace.yaml", { kind: "parsed", value: [] }],
  ["a: 1\na: 2\n", "pnpm-workspace.yaml", TWICE],
  [
    "overrides:\n  a: *v\n",
    "pnpm-workspace.yaml",
    {
      kind: "malformed",
      message:
        "malformed manifest: Unresolved alias (the anchor must be set before the alias): v",
    },
  ],
])("parseWorkspaceOverrides(%j, %j) is %j", (content, source, want) => {
  expect(parseWorkspaceOverrides(content, source)).toStrictEqual(want);
});

test.each<
  [
    overrides: readonly Override[],
    anchors: ReadonlyMap<string, string>,
    want: readonly Override[],
  ]
>([
  [
    [
      { key: "a", spec: "1", source: "pnpm-workspace.yaml" },
      { key: "b", spec: "2", source: "pnpm-workspace.yaml" },
    ],
    new Map([
      ["b", "v"],
      ["c", "w"],
    ]),
    [
      { key: "a", spec: "1", source: "pnpm-workspace.yaml" },
      { key: "b", spec: "2", source: "pnpm-workspace.yaml", anchor: "v" },
    ],
  ],
  [[], new Map([["a", "v"]]), []],
])("withAnchors(%j, %p) is %j", (overrides, anchors, want) => {
  expect(withAnchors(overrides, anchors)).toStrictEqual(want);
});
