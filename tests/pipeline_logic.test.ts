import { expect, test } from "bun:test";
import { Range } from "semver";
import type { Result, SkipReason } from "../src/analyze_logic.ts";
import type {
  Lockfile,
  ParentRequirement,
  SnapshotKey,
} from "../src/lockfile_logic.ts";
import type { Override, WorkspaceDirectDeps } from "../src/manifest_logic.ts";
import {
  type AuditEntry,
  auditEntry,
  collectNeededRegistryPackages,
  collectPackagesForOverride,
  directRequirements,
  evaluateOverride,
  type FetchOutcome,
  type GatheredSpecs,
  gatherSpecsForTarget,
  judgeSpec,
  leaveShared,
  needsFull,
  type ParentConstraint,
  type ParentSource,
  packagesForTarget,
  parentConstraint,
  parentSourceOf,
  protocolOf,
  type RegistryData,
  registryDataOf,
  selectedBy,
  skipReasonToValue,
  targetOf,
  targetsOf,
  unknownRange,
} from "../src/pipeline_logic.ts";
import type { PackageMetadata } from "../src/registry_logic.ts";
import type { ReleasePolicy } from "../src/release-age_logic.ts";
import type { Requirement } from "../src/resolve_logic.ts";

test.each<[reason: SkipReason, want: string]>([
  ["nested-key", "(nested key)"],
  ["unsupported-key", "(unsupported key)"],
  ["unsupported-selector", "(unsupported selector)"],
  ["protocol-spec", "(protocol spec)"],
  ["unsupported-spec", "(unsupported spec)"],
])("skipReasonToValue(%j) is %j", (reason, want) => {
  expect(skipReasonToValue(reason)).toStrictEqual(want);
});

/** "a", which is what the overrides below are for: 2.5.0 is the newest. */
const A: PackageMetadata = {
  name: "a",
  versions: new Map([
    ["1.0.0", { version: "1.0.0", dependencies: new Map(), deprecated: false }],
    ["2.0.9", { version: "2.0.9", dependencies: new Map(), deprecated: false }],
    ["2.1.9", { version: "2.1.9", dependencies: new Map(), deprecated: false }],
    ["2.5.0", { version: "2.5.0", dependencies: new Map(), deprecated: false }],
  ]),
  latest: "2.5.0",
  modified: new Date("2026-09-22T00:00:00Z"),
  publishedAt: null,
};
/** The same with its dates, of which the last two are young. */
const DATED_A: PackageMetadata = {
  name: "a",
  versions: A.versions,
  latest: "2.5.0",
  modified: null,
  publishedAt: new Map([
    ["1.0.0", new Date("2020-01-01T00:00:00Z")],
    ["2.0.9", new Date("2020-01-02T00:00:00Z")],
    ["2.1.9", new Date("2026-09-21T00:00:00Z")],
    ["2.5.0", new Date("2026-09-22T00:00:00Z")],
  ]),
};
/** A parent that asks for "a", and for "b" by a protocol. */
const P: PackageMetadata = {
  name: "p",
  versions: new Map([
    [
      "1.0.0",
      {
        version: "1.0.0",
        dependencies: new Map([
          ["a", "^2.0.0"],
          ["b", "catalog:"],
        ]),
        deprecated: false,
      },
    ],
  ]),
  latest: "1.0.0",
  modified: null,
  publishedAt: null,
};

const NO_POLICY: ReleasePolicy = { cutoff: null, exclude: [] };
const POLICY: ReleasePolicy = {
  cutoff: new Date("2026-01-01T00:00:00Z"),
  exclude: [{ namePattern: /^free$/, versions: [] }],
};

test.each<
  [outcomes: Iterable<readonly [string, FetchOutcome]>, want: RegistryData]
>([
  [
    [
      ["a", { kind: "found", metadata: A }],
      ["b", { kind: "missing" }],
      ["c", { kind: "failed", message: "no" }],
    ],
    new Map([
      ["a", A],
      ["c", null],
    ]),
  ],
  [[], new Map()],
])("registryDataOf(%p) is %p", (outcomes, want) => {
  expect(registryDataOf(outcomes)).toStrictEqual(want);
});

test.each<
  [
    outcome: FetchOutcome,
    name: string,
    targets: ReadonlySet<string>,
    releasePolicy: ReleasePolicy,
    want: boolean,
  ]
>([
  [{ kind: "found", metadata: A }, "a", new Set(["a"]), POLICY, true],
  // The versions of a parent are not dated.
  [{ kind: "found", metadata: A }, "a", new Set(["b"]), POLICY, false],
  [{ kind: "found", metadata: A }, "a", new Set(["a"]), NO_POLICY, false],
  [{ kind: "found", metadata: A }, "free", new Set(["free"]), POLICY, false],
  [{ kind: "found", metadata: DATED_A }, "a", new Set(["a"]), POLICY, false],
  [{ kind: "missing" }, "a", new Set(["a"]), POLICY, false],
  [{ kind: "failed", message: "no" }, "a", new Set(["a"]), POLICY, false],
])(
  "needsFull(%p, %j, %p, %p) is %j",
  (outcome, name, targets, policy, want) => {
    expect(needsFull(outcome, name, targets, policy)).toStrictEqual(want);
  },
);

test.each<
  [parent: SnapshotKey, importerPaths: readonly string[], want: ParentSource]
>([
  [{ name: "p", version: "1.0.0" }, ["."], "registry"],
  [{ name: "p", version: "1.0.0-rc.1+b" }, [], "registry"],
  // A workspace package that pnpm injects.
  [{ name: "p", version: "file:packages/p" }, [".", "packages/p"], "workspace"],
  [{ name: "p", version: "file:packages/p" }, ["packages"], "unreadable"],
  [{ name: "p", version: "file:p-1.0.0.tgz" }, ["."], "unreadable"],
  [
    { name: "p", version: "git+ssh://git@github.com/a/p.git#1" },
    ["."],
    "unreadable",
  ],
])("parentSourceOf(%j, %j) is %j", (parent, importerPaths, want) => {
  expect(parentSourceOf(parent, importerPaths)).toStrictEqual(want);
});

const LOCKFILE: Lockfile = {
  version: "9.0",
  importerPaths: [".", "packages/x"],
  importerVersions: new Map([
    [".", new Map([["a", "2.5.0"]])],
    ["packages/x", new Map([["b", "1.0.0"]])],
  ]),
  transitiveParents: new Map([
    [
      "a",
      [
        {
          parentKey: "p@1.0.0(q@1.0.0)",
          resolvedVersion: "2.5.0",
          isAnyVersionPeer: false,
        },
        {
          parentKey: "x@file:packages/x",
          resolvedVersion: "2.5.0",
          isAnyVersionPeer: false,
        },
      ],
    ],
    [
      "b",
      [
        {
          parentKey: "p@1.0.0",
          resolvedVersion: "1.0.0",
          isAnyVersionPeer: false,
        },
      ],
    ],
    [
      "c",
      [
        {
          parentKey: "p@1.0.0",
          resolvedVersion: "1.0.0",
          isAnyVersionPeer: false,
        },
        {
          parentKey: "g@git+ssh://git@host.example/g.git#1",
          resolvedVersion: "1.0.0",
          isAnyVersionPeer: false,
        },
        {
          parentKey: "p@1.0.0(q@1.0.0)",
          resolvedVersion: "1.0.0",
          isAnyVersionPeer: false,
        },
      ],
    ],
  ]),
};

const DIRECT: WorkspaceDirectDeps = new Map([
  [
    "a",
    [
      { importerKey: ".", depType: "dependencies", spec: "~2.1.0" },
      { importerKey: "packages/x", depType: "peerDependencies", spec: "*" },
    ],
  ],
  [
    "d",
    [
      { importerKey: ".", depType: "dependencies", spec: "catalog:" },
      { importerKey: ".", depType: "devDependencies", spec: "catalog:x" },
      { importerKey: "packages/x", depType: "dependencies", spec: "next" },
    ],
  ],
]);

test.each<
  [
    target: string,
    lockfile: Lockfile,
    workspaceDirectDeps: WorkspaceDirectDeps,
    want: readonly Requirement[],
  ]
>([
  [
    "a",
    LOCKFILE,
    DIRECT,
    [
      { spec: "~2.1.0", installed: "2.5.0" },
      { spec: "*", installed: null },
    ],
  ],
  ["b", LOCKFILE, DIRECT, []],
])("directRequirements(%j, %p, %p) is %j", (target, lockfile, deps, want) => {
  expect(directRequirements(target, lockfile, deps)).toStrictEqual(want);
});

const DATA: RegistryData = new Map([
  ["a", A],
  ["p", P],
  ["failed", null],
]);

test.each<
  [
    target: string,
    parent: ParentRequirement,
    importerPaths: readonly string[],
    registryData: RegistryData,
    want: ParentConstraint | null,
  ]
>([
  [
    "a",
    {
      parentKey: "p@1.0.0(q@1.0.0)",
      resolvedVersion: "2.5.0",
      isAnyVersionPeer: false,
    },
    ["."],
    DATA,
    {
      kind: "spec",
      requirement: { spec: "^2.0.0", installed: "2.5.0" },
    },
  ],
  // What the registry lists counts before what the lockfile has.
  [
    "a",
    {
      parentKey: "p@1.0.0",
      resolvedVersion: "2.5.0",
      isAnyVersionPeer: true,
    },
    ["."],
    DATA,
    {
      kind: "spec",
      requirement: { spec: "^2.0.0", installed: "2.5.0" },
    },
  ],
  [
    "z",
    {
      parentKey: "p@1.0.0",
      resolvedVersion: "1.0.0",
      isAnyVersionPeer: true,
    },
    ["."],
    DATA,
    { kind: "spec", requirement: { spec: "*", installed: "1.0.0" } },
  ],
  // The registry has the package without the target, without the version, or
  // not at all.
  [
    "z",
    {
      parentKey: "p@1.0.0",
      resolvedVersion: "1.0.0",
      isAnyVersionPeer: false,
    },
    ["."],
    DATA,
    { kind: "unreadable", name: "p" },
  ],
  [
    "a",
    {
      parentKey: "p@2.0.0",
      resolvedVersion: "1.0.0",
      isAnyVersionPeer: false,
    },
    ["."],
    DATA,
    { kind: "unreadable", name: "p" },
  ],
  [
    "a",
    {
      parentKey: "@s/private@1.0.0",
      resolvedVersion: "1.0.0",
      isAnyVersionPeer: false,
    },
    ["."],
    DATA,
    { kind: "unreadable", name: "@s/private" },
  ],
  // The registry's package of that name is another one.
  [
    "a",
    {
      parentKey: "p@https://host.example/p.tgz",
      resolvedVersion: "2.5.0",
      isAnyVersionPeer: false,
    },
    ["."],
    DATA,
    { kind: "unreadable", name: "p" },
  ],
  [
    "a",
    {
      parentKey: "x@file:packages/x",
      resolvedVersion: "2.5.0",
      isAnyVersionPeer: false,
    },
    [".", "packages/x"],
    DATA,
    null,
  ],
  [
    "a",
    { parentKey: "bad", resolvedVersion: "2.5.0", isAnyVersionPeer: false },
    ["."],
    DATA,
    null,
  ],
])(
  "parentConstraint(%j, %j, %j, %p) is %j",
  (target, parent, paths, data, want) => {
    expect(parentConstraint(target, parent, paths, data)).toStrictEqual(want);
  },
);

test.each<
  [
    target: string,
    lockfile: Lockfile,
    workspaceDirectDeps: WorkspaceDirectDeps,
    registryData: RegistryData,
    want: GatheredSpecs,
  ]
>([
  [
    "a",
    LOCKFILE,
    DIRECT,
    DATA,
    {
      requirements: [
        { spec: "~2.1.0", installed: "2.5.0" },
        { spec: "*", installed: null },
        { spec: "^2.0.0", installed: "2.5.0" },
      ],
      unresolvableSpecs: [],
      unreadableParents: [],
    },
  ],
  [
    "b",
    LOCKFILE,
    DIRECT,
    DATA,
    {
      requirements: [],
      unresolvableSpecs: ["catalog:"],
      unreadableParents: [],
    },
  ],
  [
    "c",
    LOCKFILE,
    DIRECT,
    DATA,
    { requirements: [], unresolvableSpecs: [], unreadableParents: ["p", "g"] },
  ],
  [
    "d",
    LOCKFILE,
    DIRECT,
    DATA,
    {
      requirements: [],
      unresolvableSpecs: ["catalog:", "catalog:x", "next"],
      unreadableParents: [],
    },
  ],
  [
    "none",
    LOCKFILE,
    DIRECT,
    DATA,
    { requirements: [], unresolvableSpecs: [], unreadableParents: [] },
  ],
])(
  "gatherSpecsForTarget(%j, %p, %p, %p) is %j",
  (target, lockfile, deps, data, want) => {
    expect(gatherSpecsForTarget(target, lockfile, deps, data)).toStrictEqual(
      want,
    );
  },
);

test.each<[spec: string, want: string]>([
  ["catalog:", "catalog:"],
  ["catalog:shared", "catalog:"],
  ["npm:b@^1.0.0", "npm:"],
  ["git+ssh://git@host.example/a.git", "git+ssh:"],
  ["next", "next"],
  ["", ""],
])("protocolOf(%j) is %j", (spec, want) => {
  expect(protocolOf(spec)).toStrictEqual(want);
});

test.each<[override: Override, want: string | null]>([
  [{ key: "a", spec: "^2", source: "pnpm-workspace.yaml" }, "a"],
  [{ key: "@s/a@<2", spec: "^2", source: "pnpm-workspace.yaml" }, "@s/a"],
  [{ key: "p>a", spec: "^2", source: "pnpm-workspace.yaml" }, null],
  [{ key: "a", spec: "catalog:", source: "pnpm-workspace.yaml" }, null],
])("targetOf(%j) is %j", (override, want) => {
  expect(targetOf(override)).toStrictEqual(want);
});

test.each<[overrides: readonly Override[], want: ReadonlySet<string>]>([
  [
    [
      { key: "a", spec: "^2", source: "pnpm-workspace.yaml" },
      { key: "a@<2", spec: "^2", source: "package.json:overrides" },
      { key: "p>c", spec: "^2", source: "package.json:overrides" },
      { key: "b", spec: "^2", source: "package.json:overrides" },
    ],
    new Set(["a", "b"]),
  ],
  [[], new Set()],
])("targetsOf(%j) is %p", (overrides, want) => {
  expect(targetsOf(overrides)).toStrictEqual(want);
});

test.each<[gathered: GatheredSpecs, want: string | null]>([
  [
    {
      requirements: [{ spec: "^2", installed: null }],
      unresolvableSpecs: ["catalog:", "npm:b@1", "catalog:x"],
      unreadableParents: ["p"],
    },
    "(constrained by catalog:, npm: spec)",
  ],
  [
    {
      requirements: [{ spec: "^2", installed: null }],
      unresolvableSpecs: [],
      unreadableParents: ["p", "@s/g"],
    },
    "(constrained by p, @s/g, range unknown)",
  ],
  [
    {
      requirements: [{ spec: "^2", installed: null }],
      unresolvableSpecs: [],
      unreadableParents: [],
    },
    null,
  ],
])("unknownRange(%j) is %j", (gathered, want) => {
  expect(unknownRange(gathered)).toStrictEqual(want);
});

const REQUIREMENTS: readonly Requirement[] = [
  { spec: "^1.0.0", installed: null },
  { spec: ">=1.5.0", installed: null },
  { spec: "^2.0.0", installed: null },
  { spec: "latest", installed: null },
  { spec: "", installed: null },
];

test.each<
  [
    selector: Range | null,
    requirements: readonly Requirement[],
    want: readonly Requirement[],
  ]
>([
  [null, REQUIREMENTS, REQUIREMENTS],
  [
    new Range("<1.5.1"),
    REQUIREMENTS,
    [
      { spec: "^1.0.0", installed: null },
      { spec: ">=1.5.0", installed: null },
      { spec: "", installed: null },
    ],
  ],
  [
    new Range("<1.5.0"),
    REQUIREMENTS,
    [
      { spec: "^1.0.0", installed: null },
      { spec: "", installed: null },
    ],
  ],
  [new Range("<1"), [{ spec: "^1.0.0", installed: null }], []],
  [new Range("<1"), [], []],
])("selectedBy(%s, %j) is %j", (selector, requirements, want) => {
  expect(selectedBy(selector, requirements)).toStrictEqual(want);
});

test.each<
  [
    spec: string,
    requirements: readonly Requirement[],
    metadata: PackageMetadata,
    releasePolicy: ReleasePolicy,
    want: Result,
  ]
>([
  [
    "^2.1.0",
    [{ spec: "^2.0.0", installed: "2.5.0" }],
    A,
    NO_POLICY,
    { status: "prune", value: "2.5.0" },
  ],
  // No version from this year counts, so the spec gets a lower one.
  [
    ">=2.1.0",
    [{ spec: "^2.0.0", installed: "2.5.0" }],
    DATED_A,
    POLICY,
    { status: "keep", value: "2.0.9" },
  ],
  // The README: when no mature version satisfies a spec, the newest is used.
  [
    ">=2.1.0",
    [{ spec: "~2.1.0", installed: "2.5.0" }],
    DATED_A,
    POLICY,
    { status: "prune", value: "2.5.0 -> 2.1.9 (downgrade)" },
  ],
  // The tag moves back too, for the override and for who asks for it.
  [
    "latest",
    [{ spec: "latest", installed: "2.5.0" }],
    DATED_A,
    POLICY,
    { status: "prune", value: "2.5.0 -> 2.0.9 (downgrade)" },
  ],
  [
    "latest",
    [{ spec: "latest", installed: "2.5.0" }],
    DATED_A,
    { cutoff: new Date("2019-01-01T00:00:00Z"), exclude: [] },
    { status: "prune", value: "2.5.0" },
  ],
  // No version is there for the spec: it installs nothing.
  [
    "^2.1.0",
    [{ spec: "^9.0.0", installed: "2.5.0" }],
    A,
    NO_POLICY,
    { status: "prune", value: "(unused)" },
  ],
])(
  "judgeSpec(%j, %j, %p, %p) is %j",
  (spec, requirements, metadata, policy, want) => {
    expect(judgeSpec(spec, requirements, metadata, policy)).toStrictEqual(want);
  },
);

test.each<
  [
    override: Override,
    lockfile: Lockfile,
    workspaceDirectDeps: WorkspaceDirectDeps,
    registryData: RegistryData,
    releasePolicy: ReleasePolicy,
    want: Result,
  ]
>([
  [
    { key: "a", spec: ">=2.0.0", source: "pnpm-workspace.yaml" },
    LOCKFILE,
    DIRECT,
    DATA,
    NO_POLICY,
    { status: "prune", value: "2.5.0 -> 2.1.9 (downgrade)" },
  ],
  [
    { key: "a", spec: ">=2.2.0", source: "pnpm-workspace.yaml" },
    LOCKFILE,
    DIRECT,
    DATA,
    NO_POLICY,
    { status: "keep", value: "2.1.9" },
  ],
  // Only who asks for a version below 2.0.9 is subject to this one.
  [
    { key: "a@<2.0.9", spec: ">=2.2.0", source: "pnpm-workspace.yaml" },
    LOCKFILE,
    DIRECT,
    DATA,
    NO_POLICY,
    { status: "prune", value: "2.5.0" },
  ],
  [
    { key: "p>a", spec: ">=2", source: "pnpm-workspace.yaml" },
    LOCKFILE,
    DIRECT,
    new Map([["a", null]]),
    NO_POLICY,
    { status: "skip", value: "(nested key)" },
  ],
  // A failed fetch is no "nothing asks for it", whatever else is known.
  [
    { key: "a", spec: ">=2", source: "pnpm-workspace.yaml" },
    LOCKFILE,
    DIRECT,
    new Map([
      ["a", null],
      ["p", null],
    ]),
    NO_POLICY,
    { status: "error", value: "(fetch failed: a, p)" },
  ],
  [
    { key: "d", spec: ">=2", source: "pnpm-workspace.yaml" },
    LOCKFILE,
    DIRECT,
    DATA,
    NO_POLICY,
    { status: "skip", value: "(constrained by catalog:, next spec)" },
  ],
  [
    { key: "c", spec: ">=2", source: "pnpm-workspace.yaml" },
    LOCKFILE,
    DIRECT,
    DATA,
    NO_POLICY,
    { status: "skip", value: "(constrained by p, g, range unknown)" },
  ],
  // The registry does not know the parent, which may be a private one.
  [
    { key: "b", spec: ">=2", source: "pnpm-workspace.yaml" },
    LOCKFILE,
    DIRECT,
    new Map(),
    NO_POLICY,
    { status: "skip", value: "(constrained by p, range unknown)" },
  ],
  [
    { key: "none", spec: ">=2", source: "pnpm-workspace.yaml" },
    LOCKFILE,
    DIRECT,
    DATA,
    NO_POLICY,
    { status: "prune", value: "(unused)" },
  ],
  [
    { key: "a@<2", spec: ">=2", source: "pnpm-workspace.yaml" },
    LOCKFILE,
    new Map(),
    DATA,
    NO_POLICY,
    { status: "prune", value: "(selector miss)" },
  ],
  [
    { key: "a", spec: ">=2", source: "pnpm-workspace.yaml" },
    LOCKFILE,
    DIRECT,
    new Map([["p", P]]),
    NO_POLICY,
    { status: "error", value: "(registry miss)" },
  ],
])(
  "evaluateOverride(%j, %p, %p, %p, %p) is %j",
  (override, lockfile, deps, data, policy, want) => {
    expect(
      evaluateOverride(override, lockfile, deps, data, policy),
    ).toStrictEqual(want);
  },
);

test.each<[override: Override, result: Result, want: Result]>([
  [
    { key: "a", spec: "1", source: "pnpm-workspace.yaml", anchor: "v" },
    { status: "prune", value: "2.5.0" },
    {
      status: "skip",
      value: "2.5.0, but shared through the YAML anchor &v",
    },
  ],
  [
    { key: "a", spec: "1", source: "pnpm-workspace.yaml", anchor: "v" },
    { status: "keep", value: "2.5.0" },
    { status: "keep", value: "2.5.0" },
  ],
  [
    { key: "a", spec: "1", source: "pnpm-workspace.yaml", anchor: "v" },
    { status: "error", value: "(registry miss)" },
    { status: "error", value: "(registry miss)" },
  ],
  [
    { key: "a", spec: "1", source: "pnpm-workspace.yaml" },
    { status: "prune", value: "2.5.0" },
    { status: "prune", value: "2.5.0" },
  ],
])("leaveShared(%j, %j) is %j", (override, result, want) => {
  expect(leaveShared(override, result)).toStrictEqual(want);
});

test.each<[target: string, lockfile: Lockfile, want: readonly string[]]>([
  // No registry is asked for what comes from elsewhere.
  ["a", LOCKFILE, ["a", "p"]],
  ["c", LOCKFILE, ["c", "p"]],
  ["none", LOCKFILE, ["none"]],
])("packagesForTarget(%j, %p) is %j", (target, lockfile, want) => {
  expect(packagesForTarget(target, lockfile)).toStrictEqual(want);
});

test.each<[override: Override, lockfile: Lockfile, want: readonly string[]]>([
  [
    { key: "a@<2", spec: ">=2", source: "pnpm-workspace.yaml" },
    LOCKFILE,
    ["a", "p"],
  ],
  [{ key: "a", spec: "catalog:", source: "pnpm-workspace.yaml" }, LOCKFILE, []],
])("collectPackagesForOverride(%j, %p) is %j", (override, lockfile, want) => {
  expect(collectPackagesForOverride(override, lockfile)).toStrictEqual(want);
});

test.each<
  [overrides: readonly Override[], lockfile: Lockfile, want: readonly string[]]
>([
  [
    [
      { key: "a", spec: ">=2", source: "pnpm-workspace.yaml" },
      { key: "b", spec: ">=2", source: "pnpm-workspace.yaml" },
      { key: "p>c", spec: ">=2", source: "pnpm-workspace.yaml" },
      { key: "a@<2", spec: ">=2", source: "package.json:overrides" },
    ],
    LOCKFILE,
    ["a", "p", "b"],
  ],
  [[], LOCKFILE, []],
])(
  "collectNeededRegistryPackages(%j, %p) is %j",
  (overrides, lockfile, want) => {
    expect(collectNeededRegistryPackages(overrides, lockfile)).toStrictEqual(
      want,
    );
  },
);

const SHARED: Override = {
  key: "a",
  spec: ">=2.0.0",
  source: "pnpm-workspace.yaml",
  anchor: "v",
};

test.each<
  [
    override: Override,
    lockfile: Lockfile,
    workspaceDirectDeps: WorkspaceDirectDeps,
    outcomes: Iterable<readonly [string, FetchOutcome]>,
    releasePolicy: ReleasePolicy,
    want: AuditEntry,
  ]
>([
  [
    SHARED,
    LOCKFILE,
    DIRECT,
    [
      ["a", { kind: "found", metadata: A }],
      ["p", { kind: "found", metadata: P }],
    ],
    NO_POLICY,
    {
      override: SHARED,
      result: {
        status: "skip",
        value:
          "2.5.0 -> 2.1.9 (downgrade), but shared through the YAML anchor &v",
      },
    },
  ],
  [
    SHARED,
    LOCKFILE,
    DIRECT,
    [
      ["a", { kind: "found", metadata: A }],
      ["p", { kind: "failed", message: "no" }],
    ],
    NO_POLICY,
    {
      override: SHARED,
      result: { status: "error", value: "(fetch failed: p)" },
    },
  ],
])(
  "auditEntry(%j, %p, %p, %p, %p) is %j",
  (override, lockfile, deps, outcomes, policy, want) => {
    expect(
      auditEntry(override, lockfile, deps, outcomes, policy),
    ).toStrictEqual(want);
  },
);
