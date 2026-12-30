import { expect, test } from "bun:test";
import {
  extractImporterPaths,
  extractImporterVersions,
  extractMainDocument,
  extractTransitiveParents,
  installedBy,
  type Lockfile,
  malformedLockfile,
  type ParentRequirement,
  parseLockfile,
  parseLockfileYaml,
  parseResolvedVersion,
  parseSnapshotKey,
  requirementsOf,
  type SnapshotKey,
  unaliasedKey,
  unsupportedVersion,
} from "../src/lockfile_logic.ts";
import type { Parsed } from "../src/parsed_logic.ts";

test.each<[found: string | null, want: Parsed<never>]>([
  [
    null,
    {
      kind: "malformed",
      message: "lockfile is missing 'lockfileVersion' field",
    },
  ],
  [
    "6.0",
    {
      kind: "malformed",
      message: "lockfile version '6.0' is not supported (expected '9.0')",
    },
  ],
  [
    "",
    {
      kind: "malformed",
      message: "lockfile version '' is not supported (expected '9.0')",
    },
  ],
])("unsupportedVersion(%j) is %j", (found, want) => {
  expect(unsupportedVersion(found)).toStrictEqual(want);
});

test.each<[thrown: unknown, want: Parsed<never>]>([
  [
    new Error("unexpected end"),
    { kind: "malformed", message: "malformed lockfile: unexpected end" },
  ],
  [
    "root must be an object",
    {
      kind: "malformed",
      message: "malformed lockfile: root must be an object",
    },
  ],
])("malformedLockfile(%p) is %j", (thrown, want) => {
  expect(malformedLockfile(thrown)).toStrictEqual(want);
});

test.each<[value: string, want: string]>([
  ["1.0.0", "1.0.0"],
  ["1.0.0(peer@2.0.0)", "1.0.0"],
  ["1.0.0(@s/peer@2.0.0(deep@3.0.0))(b@1.0.0)", "1.0.0"],
  ["2.0.0-rc.1+build.7", "2.0.0-rc.1+build.7"],
  ["link:../a", "link:../a"],
  ["(peer@2.0.0)", ""],
  ["", ""],
])("parseResolvedVersion(%j) is %j", (value, want) => {
  expect(parseResolvedVersion(value)).toStrictEqual(want);
});

test.each<[key: string, want: SnapshotKey | null]>([
  ["foo@1.2.3", { name: "foo", version: "1.2.3" }],
  ["@s/foo@2.0.0-rc.1", { name: "@s/foo", version: "2.0.0-rc.1" }],
  [
    "@s/foo@1.2.3(@s/peer@4.0.0)(b@1.0.0)",
    { name: "@s/foo", version: "1.2.3" },
  ],
  // Where a package that is not from the registry comes from.
  [
    "foo@git+ssh://git@github.com/a/foo.git#68588c0",
    { name: "foo", version: "git+ssh://git@github.com/a/foo.git#68588c0" },
  ],
  [
    "@s/foo@https://user@host.example/@s/foo/-/foo-1.0.0.tgz",
    {
      name: "@s/foo",
      version: "https://user@host.example/@s/foo/-/foo-1.0.0.tgz",
    },
  ],
  [
    "foo@file:packages/foo(b@1.0.0)",
    { name: "foo", version: "file:packages/foo" },
  ],
  // aube's keys for aliases.
  ["al@npm:debug@4.3.1", { name: "debug", version: "4.3.1" }],
  ["@x/al@npm:@s/real@1.0.0", { name: "@s/real", version: "1.0.0" }],
  ["a@npm:b@npm:c@1.0.0", { name: "c", version: "1.0.0" }],
  ["a@npm:b", null],
  ["a@npm:", null],
  ["foo", null],
  ["foo@", null],
  ["@s", null],
  ["@s/foo", null],
  ["@s/foo@(peer@1.0.0)", null],
  ["foo(peer@1.0.0)", null],
  ["", null],
])("parseSnapshotKey(%j) is %j", (key, want) => {
  expect(parseSnapshotKey(key)).toStrictEqual(want);
});

test.each<[key: string, entry: unknown, want: string]>([
  ["al@4.3.1", { aliasOf: "debug" }, "debug@4.3.1"],
  ["@x/al@4.3.1(p@1.0.0)", { aliasOf: "@s/real" }, "@s/real@4.3.1"],
  ["al@npm:debug@4.3.1", { aliasOf: "debug" }, "debug@4.3.1"],
  ["debug@4.3.1", { resolution: {} }, "debug@4.3.1"],
  ["a@1.0.0(p@1.0.0)", undefined, "a@1.0.0(p@1.0.0)"],
  ["a@1.0.0", null, "a@1.0.0"],
  ["a@1.0.0", { aliasOf: 1 }, "a@1.0.0"],
  ["bad", { aliasOf: "debug" }, "bad"],
])("unaliasedKey(%j, %j) is %j", (key, entry, want) => {
  expect(unaliasedKey(key, entry)).toStrictEqual(want);
});

test.each<[raw: Record<string, unknown>, want: readonly string[]]>([
  [
    { importers: { ".": {}, "packages/b": null, "packages/a": 1 } },
    [".", "packages/b", "packages/a"],
  ],
  [{ importers: {} }, []],
  [{ importers: ["."] }, []],
  [{ importers: null }, []],
  [{}, []],
])("extractImporterPaths(%j) is %j", (raw, want) => {
  expect(extractImporterPaths(raw)).toStrictEqual(want);
});

test.each<[importer: unknown, want: ReadonlyMap<string, string>]>([
  [
    {
      dependencies: { a: { specifier: "^1", version: "1.2.3(p@1.0.0)" } },
      devDependencies: { "@s/b": { specifier: "*", version: "link:../b" } },
      optionalDependencies: { c: { version: "3.0.0" } },
      dependenciesMeta: { d: { version: "4.0.0" } },
    },
    new Map([
      ["a", "1.2.3"],
      ["@s/b", "link:../b"],
      ["c", "3.0.0"],
    ]),
  ],
  // What is not as pnpm writes it is left out, and nothing with it.
  [
    {
      dependencies: { a: "1.0.0", b: { version: 1 }, c: null, d: {} },
      devDependencies: ["e"],
      optionalDependencies: { f: { version: "1.0.0" } },
    },
    new Map([["f", "1.0.0"]]),
  ],
  [{}, new Map()],
  [null, new Map()],
  ["a", new Map()],
])("installedBy(%j) is %p", (importer, want) => {
  expect(installedBy(importer)).toStrictEqual(want);
});

test.each<
  [
    raw: Record<string, unknown>,
    want: ReadonlyMap<string, ReadonlyMap<string, string>>,
  ]
>([
  [
    {
      importers: {
        ".": { dependencies: { a: { version: "1.0.0" } } },
        "packages/x": { devDependencies: { a: { version: "2.0.0" } } },
        "packages/y": null,
      },
    },
    new Map([
      [".", new Map([["a", "1.0.0"]])],
      ["packages/x", new Map([["a", "2.0.0"]])],
      ["packages/y", new Map()],
    ]),
  ],
  [{ importers: "a" }, new Map()],
  [{}, new Map()],
])("extractImporterVersions(%j) is %p", (raw, want) => {
  expect(extractImporterVersions(raw)).toStrictEqual(want);
});

test.each<
  [
    snapshotKey: string,
    snapshot: unknown,
    entry: unknown,
    want: readonly (readonly [string, ParentRequirement])[],
  ]
>([
  [
    "a@1.0.0(p@1.0.0)",
    {
      dependencies: { x: "3.0.0(p@1.0.0)", "@s/y": "1.0.0" },
      optionalDependencies: { z: "2.0.0" },
      transitivePeerDependencies: { w: "1.0.0" },
    },
    // pnpm writes "*" for an optional peer of any version, and the range of
    // the override in the place of any other.
    { peerDependencies: { "@s/y": "*", x: ">=1.0.0", other: "*" } },
    [
      [
        "x",
        {
          parentKey: "a@1.0.0(p@1.0.0)",
          resolvedVersion: "3.0.0",
          isAnyVersionPeer: false,
        },
      ],
      [
        "@s/y",
        {
          parentKey: "a@1.0.0(p@1.0.0)",
          resolvedVersion: "1.0.0",
          isAnyVersionPeer: true,
        },
      ],
      [
        "z",
        {
          parentKey: "a@1.0.0(p@1.0.0)",
          resolvedVersion: "2.0.0",
          isAnyVersionPeer: false,
        },
      ],
    ],
  ],
  [
    "al@4.3.1",
    { dependencies: { ms: "2.1.3" } },
    { aliasOf: "debug" },
    [
      [
        "ms",
        {
          parentKey: "debug@4.3.1",
          resolvedVersion: "2.1.3",
          isAnyVersionPeer: false,
        },
      ],
    ],
  ],
  [
    "a@1.0.0",
    { dependencies: { x: 1, y: null, z: "1.0.0" }, optionalDependencies: [] },
    { peerDependencies: "z" },
    [
      [
        "z",
        {
          parentKey: "a@1.0.0",
          resolvedVersion: "1.0.0",
          isAnyVersionPeer: false,
        },
      ],
    ],
  ],
  ["a@1.0.0", {}, undefined, []],
  ["a@1.0.0", null, undefined, []],
  ["a@1.0.0", "x", null, []],
])("requirementsOf(%j, %j, %j) is %j", (key, snapshot, entry, want) => {
  expect(requirementsOf(key, snapshot, entry)).toStrictEqual(want);
});

test.each<
  [
    raw: Record<string, unknown>,
    want: ReadonlyMap<string, readonly ParentRequirement[]>,
  ]
>([
  [
    {
      packages: {
        "a@1.0.0": { peerDependencies: { x: "*" } },
        "al@2.0.0": { aliasOf: "b" },
      },
      snapshots: {
        "a@1.0.0(p@1.0.0)": { dependencies: { x: "1.0.0" } },
        "a@1.0.0(p@2.0.0)": { dependencies: { x: "2.0.0" } },
        "al@2.0.0": { dependencies: { x: "1.0.0", y: "1.0.0" } },
        "c@1.0.0": {},
      },
    },
    new Map([
      [
        "x",
        [
          {
            parentKey: "a@1.0.0(p@1.0.0)",
            resolvedVersion: "1.0.0",
            isAnyVersionPeer: true,
          },
          {
            parentKey: "a@1.0.0(p@2.0.0)",
            resolvedVersion: "2.0.0",
            isAnyVersionPeer: true,
          },
          {
            parentKey: "b@2.0.0",
            resolvedVersion: "1.0.0",
            isAnyVersionPeer: false,
          },
        ],
      ],
      [
        "y",
        [
          {
            parentKey: "b@2.0.0",
            resolvedVersion: "1.0.0",
            isAnyVersionPeer: false,
          },
        ],
      ],
    ]),
  ],
  [
    { packages: null, snapshots: { "a@1.0.0": { dependencies: { x: "1" } } } },
    new Map([
      [
        "x",
        [
          {
            parentKey: "a@1.0.0",
            resolvedVersion: "1",
            isAnyVersionPeer: false,
          },
        ],
      ],
    ]),
  ],
  [{ snapshots: ["a"] }, new Map()],
  [{}, new Map()],
])("extractTransitiveParents(%j) is %p", (raw, want) => {
  expect(extractTransitiveParents(raw)).toStrictEqual(want);
});

test.each<[content: string, want: string]>([
  ["lockfileVersion: '9.0'\n", "lockfileVersion: '9.0'\n"],
  ["a: 1\r\nb: 2\r\n", "a: 1\nb: 2\n"],
  // pnpm puts a document of its own first, for the tools it runs with.
  ["---\nenv: 1\n\n---\nmain: 1\n", "main: 1\n"],
  ["---\r\nenv: 1\r\n---\r\nmain: 1\r\n", "main: 1\n"],
  ["---\nenv: |\n  ---\n  a\n---\nmain: 1\n", "main: 1\n"],
  ["---\nenv: 1\n---\nmain: 1\n---\nmore: 1\n", "main: 1\n---\nmore: 1\n"],
  // There is no other document yet.
  ["---\nenv: 1\n", ""],
  ["---\n", ""],
  ["---", "---"],
  ["", ""],
])("extractMainDocument(%j) is %j", (content, want) => {
  expect(extractMainDocument(content)).toStrictEqual(want);
});

const NO_MAPPING: Parsed<never> = {
  kind: "malformed",
  message: "malformed lockfile: root must be an object",
};

test.each<[content: string, want: Parsed<Record<string, unknown>>]>([
  [
    "lockfileVersion: '9.0'\na: { b: 1.0 }\n",
    { kind: "parsed", value: { lockfileVersion: "9.0", a: { b: 1 } } },
  ],
  ["---\nenv: 1\n---\nmain: 1\n", { kind: "parsed", value: { main: 1 } }],
  ["{}", { kind: "parsed", value: {} }],
  ["", NO_MAPPING],
  ["---\nenv: 1\n", NO_MAPPING],
  ["- a\n", NO_MAPPING],
  ["text", NO_MAPPING],
  [
    "a: 1\na: 2\n",
    {
      kind: "malformed",
      message:
        "malformed lockfile: Map keys must be unique at line 2, column 1:\n\na: 1\na: 2\n^\n",
    },
  ],
])("parseLockfileYaml(%j) is %j", (content, want) => {
  expect(parseLockfileYaml(content)).toStrictEqual(want);
});

test.each<[content: string, want: Parsed<Lockfile>]>([
  // As pnpm 12 writes it for a project that pins its package manager.
  [
    `---
lockfileVersion: '9.0'

importers:

  .:
    packageManagerDependencies:
      pnpm:
        specifier: 12.0.0
        version: 12.0.0

snapshots:

  pnpm@12.0.0: {}

---
lockfileVersion: '9.0'

settings:
  autoInstallPeers: true

overrides:
  ms: '>=2.1.0'

importers:

  .:
    dependencies:
      debug:
        specifier: ^4.0.0
        version: 4.3.1

packages:

  debug@4.3.1:
    resolution: {integrity: sha512-a}

  ms@2.1.3:
    resolution: {integrity: sha512-b}

snapshots:

  debug@4.3.1:
    dependencies:
      ms: 2.1.3

  ms@2.1.3: {}
`,
    {
      kind: "parsed",
      value: {
        version: "9.0",
        importerPaths: ["."],
        importerVersions: new Map([[".", new Map([["debug", "4.3.1"]])]]),
        transitiveParents: new Map([
          [
            "ms",
            [
              {
                parentKey: "debug@4.3.1",
                resolvedVersion: "2.1.3",
                isAnyVersionPeer: false,
              },
            ],
          ],
        ]),
      },
    },
  ],
  [
    "lockfileVersion: '9.0'\n",
    {
      kind: "parsed",
      value: {
        version: "9.0",
        importerPaths: [],
        importerVersions: new Map(),
        transitiveParents: new Map(),
      },
    },
  ],
  [
    "lockfileVersion: '6.0'\n",
    {
      kind: "malformed",
      message: "lockfile version '6.0' is not supported (expected '9.0')",
    },
  ],
  // pnpm writes a text; up to version 5.4 it was a number.
  [
    "lockfileVersion: 5.4\n",
    {
      kind: "malformed",
      message: "lockfile is missing 'lockfileVersion' field",
    },
  ],
  [
    "importers: {}\n",
    {
      kind: "malformed",
      message: "lockfile is missing 'lockfileVersion' field",
    },
  ],
  ["", NO_MAPPING],
])("parseLockfile(%j) is %p", (content, want) => {
  expect(parseLockfile(content)).toStrictEqual(want);
});
