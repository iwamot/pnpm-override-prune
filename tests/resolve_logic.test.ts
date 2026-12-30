import { expect, test } from "bun:test";
import {
  computeNaturalResolutions,
  maxSatisfyingIn,
  nonDeprecatedPick,
  pickVersion,
  type Requirement,
  type Resolution,
  sameReleaseAs,
  type VersionPool,
} from "../src/resolve_logic.ts";

test.each<[versions: readonly string[], spec: string, want: string | null]>([
  [["1.0.0", "1.10.0", "1.9.0"], "^1.0.0", "1.10.0"],
  [["1.0.0", "2.0.0"], "*", "2.0.0"],
  [["1.0.0", "2.0.0"], "", "2.0.0"],
  [["1.0.0", "2.0.0"], "1.0.0 || 3.x", "1.0.0"],
  [["1.0.0"], "^2.0.0", null],
  [[], "*", null],
  // A prerelease is taken only by a range that names one of its release.
  [["1.0.0", "2.0.0-rc.1"], ">=1.0.0", "1.0.0"],
  [["2.0.0-rc.1"], "*", null],
  [["2.0.0-rc.1", "2.0.0-rc.2"], ">=2.0.0-rc.1", "2.0.0-rc.2"],
  [["2.1.0-rc.1"], ">=2.0.0-rc.1", null],
  [["not-a-version", "1.0.0"], "*", "1.0.0"],
  [["1.0.0"], "next", null],
])("maxSatisfyingIn(%j, %j) is %j", (versions, spec, want) => {
  expect(maxSatisfyingIn(versions, spec)).toStrictEqual(want);
});

test.each<[a: string, b: string, want: boolean]>([
  ["1.2.3", "1.2.3", true],
  ["1.2.3-rc.1", "1.2.3", true],
  ["1.2.3-rc.1", "1.2.3-beta+build", true],
  ["1.2.3", "1.2.4", false],
  ["1.2.3", "1.3.3", false],
  ["1.2.3", "2.2.3", false],
  ["1.2.3", "latest", false],
  ["latest", "1.2.3", false],
  ["", "", false],
])("sameReleaseAs(%j, %j) is %j", (a, b, want) => {
  expect(sameReleaseAs(a, b)).toStrictEqual(want);
});

test.each<
  [spec: string, pool: VersionPool, picked: string, want: string | null]
>([
  // The pick is not deprecated.
  [
    "^1.0.0",
    { versions: ["1.0.0", "1.1.0"], latest: null, deprecated: new Set() },
    "1.1.0",
    null,
  ],
  [
    "^1.0.0",
    {
      versions: ["1.0.0", "1.1.0", "1.2.0", "2.0.0"],
      latest: null,
      deprecated: new Set(["1.2.0"]),
    },
    "1.2.0",
    "1.1.0",
  ],
  // Every other one that the range allows is deprecated too.
  [
    "^1.0.0",
    {
      versions: ["1.0.0", "1.1.0", "2.0.0"],
      latest: null,
      deprecated: new Set(["1.0.0", "1.1.0"]),
    },
    "1.1.0",
    null,
  ],
  [
    "*",
    { versions: ["1.0.0"], latest: "1.0.0", deprecated: new Set(["1.0.0"]) },
    "1.0.0",
    null,
  ],
  [
    "*",
    { versions: [], latest: null, deprecated: new Set(["1.0.0"]) },
    "1.0.0",
    null,
  ],
  // A prerelease gives way to one of the same release, the highest first.
  [
    "*",
    {
      versions: ["1.1.0-rc.1", "1.1.0-rc.10", "1.1.0-rc.9", "2.0.0"],
      latest: "1.1.0-rc.1",
      deprecated: new Set(["1.1.0-rc.1"]),
    },
    "1.1.0-rc.1",
    "1.1.0-rc.10",
  ],
  [
    "*",
    {
      versions: ["1.1.0-rc.1", "1.0.0", "2.0.0"],
      latest: "1.1.0-rc.1",
      deprecated: new Set(["1.1.0-rc.1"]),
    },
    "1.1.0-rc.1",
    "2.0.0",
  ],
  // Under another range than "*" the same release has no precedence.
  [
    ">=1.1.0-rc.1",
    {
      versions: ["1.1.0-rc.1", "1.1.0-rc.2", "2.0.0"],
      latest: "1.1.0-rc.1",
      deprecated: new Set(["1.1.0-rc.1"]),
    },
    "1.1.0-rc.1",
    "2.0.0",
  ],
  [
    "*",
    {
      versions: ["1.1.0", "1.1.0-rc.2", "1.0.0"],
      latest: "1.1.0",
      deprecated: new Set(["1.1.0"]),
    },
    "1.1.0",
    "1.0.0",
  ],
])("nonDeprecatedPick(%j, %p, %j) is %j", (spec, pool, picked, want) => {
  expect(nonDeprecatedPick(spec, pool, picked)).toStrictEqual(want);
});

test.each<[spec: string, pool: VersionPool, want: string | null]>([
  // The tag comes before a higher version that the range allows as well.
  [
    "^1.0.0",
    {
      versions: ["1.0.0", "1.1.0", "1.2.0"],
      latest: "1.1.0",
      deprecated: new Set(),
    },
    "1.1.0",
  ],
  [
    "^1.0.0",
    {
      versions: ["1.0.0", "1.2.0", "2.0.0"],
      latest: "2.0.0",
      deprecated: new Set(),
    },
    "1.2.0",
  ],
  [
    "^1.0.0",
    { versions: ["1.0.0", "1.2.0"], latest: null, deprecated: new Set() },
    "1.2.0",
  ],
  // A prerelease that the tag names satisfies "*", though not ">=0".
  [
    "*",
    {
      versions: ["1.0.0", "2.0.0-rc.1"],
      latest: "2.0.0-rc.1",
      deprecated: new Set(),
    },
    "2.0.0-rc.1",
  ],
  [
    ">=0",
    {
      versions: ["1.0.0", "2.0.0-rc.1"],
      latest: "2.0.0-rc.1",
      deprecated: new Set(),
    },
    "1.0.0",
  ],
  // The README: a non-deprecated version instead of a deprecated one, when
  // the spec allows one.
  [
    "^1.0.0",
    {
      versions: ["1.0.0", "1.1.0", "1.2.0"],
      latest: "1.1.0",
      deprecated: new Set(["1.1.0"]),
    },
    "1.2.0",
  ],
  [
    "1.1.0",
    {
      versions: ["1.0.0", "1.1.0", "1.2.0"],
      latest: "1.1.0",
      deprecated: new Set(["1.1.0"]),
    },
    "1.1.0",
  ],
  [
    "^1.0.0",
    {
      versions: ["1.0.0", "1.1.0", "2.0.0"],
      latest: "2.0.0",
      deprecated: new Set(["1.1.0"]),
    },
    "1.0.0",
  ],
  [
    "~1.1.0",
    {
      versions: ["1.0.0", "1.1.0", "2.0.0"],
      latest: "2.0.0",
      deprecated: new Set(["1.1.0"]),
    },
    "1.1.0",
  ],
  // The tag as a spec is taken as it is.
  [
    "latest",
    {
      versions: ["1.0.0", "2.0.0"],
      latest: "1.0.0",
      deprecated: new Set(["1.0.0"]),
    },
    "1.0.0",
  ],
  [
    "latest",
    { versions: ["1.0.0"], latest: null, deprecated: new Set() },
    null,
  ],
  [
    "^3.0.0",
    {
      versions: ["1.0.0", "2.0.0"],
      latest: "2.0.0",
      deprecated: new Set(),
    },
    null,
  ],
  ["*", { versions: [], latest: null, deprecated: new Set() }, null],
  [
    "next",
    { versions: ["1.0.0"], latest: "1.0.0", deprecated: new Set() },
    null,
  ],
])("pickVersion(%j, %p) is %j", (spec, pool, want) => {
  expect(pickVersion(spec, pool)).toStrictEqual(want);
});

test.each<
  [
    requirements: readonly Requirement[],
    candidates: VersionPool,
    fallback: VersionPool,
    want: readonly Resolution[],
  ]
>([
  [
    [],
    { versions: ["1.0.0"], latest: "1.0.0", deprecated: new Set() },
    { versions: ["1.0.0"], latest: "1.0.0", deprecated: new Set() },
    [],
  ],
  // Each lands on its own; what no mature version satisfies gets the newest
  // one, and what nothing satisfies is left out.
  [
    [
      { spec: "^1.0.0", installed: "1.0.0" },
      { spec: "^2.0.0", installed: null },
      { spec: "^3.0.0", installed: "3.0.0" },
      { spec: "latest", installed: "2.1.0" },
      { spec: "^1.0.0", installed: "1.1.0" },
    ],
    {
      versions: ["1.0.0", "1.1.0"],
      latest: "1.1.0",
      deprecated: new Set(),
    },
    {
      versions: ["1.0.0", "1.1.0", "1.2.0", "2.0.0", "2.1.0"],
      latest: "2.1.0",
      deprecated: new Set(),
    },
    [
      { spec: "^1.0.0", installed: "1.0.0", version: "1.1.0" },
      { spec: "^2.0.0", installed: null, version: "2.1.0" },
      { spec: "latest", installed: "2.1.0", version: "1.1.0" },
      { spec: "^1.0.0", installed: "1.1.0", version: "1.1.0" },
    ],
  ],
  [
    [{ spec: "latest", installed: null }],
    { versions: [], latest: null, deprecated: new Set() },
    { versions: ["1.0.0"], latest: "1.0.0", deprecated: new Set() },
    [{ spec: "latest", installed: null, version: "1.0.0" }],
  ],
])(
  "computeNaturalResolutions(%j, %p, %p) is %j",
  (requirements, candidates, fallback, want) => {
    expect(
      computeNaturalResolutions(requirements, candidates, fallback),
    ).toStrictEqual(want);
  },
);
