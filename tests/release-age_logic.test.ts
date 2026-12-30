import { expect, test } from "bun:test";
import type { Parsed } from "../src/parsed_logic.ts";
import type { PackageMetadata } from "../src/registry_logic.ts";
import {
  admittedPool,
  createReleasePolicy,
  cutoffOf,
  type ExcludeRule,
  eligibleVersions,
  exactVersionsOf,
  exemptVersions,
  invalidExclude,
  isPrerelease,
  namePatternToRegExp,
  needsPublishTimes,
  parseExcludeRule,
  publishedPool,
  type ReleaseAgeSettings,
  type ReleasePolicy,
  repointLatest,
} from "../src/release-age_logic.ts";
import type { VersionPool } from "../src/resolve_logic.ts";

test.each<[reason: string, pattern: string, want: Parsed<never>]>([
  [
    "use exact versions only",
    "a@^1",
    {
      kind: "malformed",
      message:
        'invalid value in minimumReleaseAgeExclude: use exact versions only: "a@^1"',
    },
  ],
])("invalidExclude(%j, %j) is %j", (reason, pattern, want) => {
  expect(invalidExclude(reason, pattern)).toStrictEqual(want);
});

// Bun tells a slash in a literal, which has a backslash, from one without.
const ANY_OF_MYORG = "^@myorg/.*$";
const ONLY_A = "^@s/a$";

test.each<[pattern: string, want: RegExp]>([
  ["webpack", /^webpack$/],
  ["@myorg/*", new RegExp(ANY_OF_MYORG)],
  ["*", /^.*$/],
  ["*-a-*", /^.*-a-.*$/],
  // Every other character stands for itself.
  ["a.b+c?", /^a\.b\+c\?$/],
  ["^$(a|b)[c]{2}\\", /^\^\$\(a\|b\)\[c\]\{2\}\\$/],
  ["", /^$/],
])("namePatternToRegExp(%j) is %p", (pattern, want) => {
  expect(namePatternToRegExp(pattern)).toStrictEqual(want);
});

test.each<[union: string, want: readonly string[] | null]>([
  ["1.2.3", ["1.2.3"]],
  ["1.2.3 || 1.2.4", ["1.2.3", "1.2.4"]],
  ["1.2.3||2.0.0-rc.1", ["1.2.3", "2.0.0-rc.1"]],
  [" v1.2.3 ", ["1.2.3"]],
  ["1.2.3 || ^2.0.0", null],
  ["1.2", null],
  ["1.2.3 ||", null],
  ["latest", null],
  ["", null],
])("exactVersionsOf(%j) is %j", (union, want) => {
  expect(exactVersionsOf(union)).toStrictEqual(want);
});

test.each<[pattern: string, want: Parsed<ExcludeRule>]>([
  // The forms that pnpm's documentation gives.
  [
    "webpack",
    { kind: "parsed", value: { namePattern: /^webpack$/, versions: [] } },
  ],
  [
    "@myorg/*",
    {
      kind: "parsed",
      value: { namePattern: new RegExp(ANY_OF_MYORG), versions: [] },
    },
  ],
  [
    "nx@21.6.5",
    { kind: "parsed", value: { namePattern: /^nx$/, versions: ["21.6.5"] } },
  ],
  [
    "@s/a@4.47.0 || 5.102.1",
    {
      kind: "parsed",
      value: {
        namePattern: new RegExp(ONLY_A),
        versions: ["4.47.0", "5.102.1"],
      },
    },
  ],
  [
    "@myorg/*@1.0.0",
    {
      kind: "malformed",
      message:
        'invalid value in minimumReleaseAgeExclude: name patterns are not allowed with version unions: "@myorg/*@1.0.0"',
    },
  ],
  [
    "nx@^21",
    {
      kind: "malformed",
      message:
        'invalid value in minimumReleaseAgeExclude: use exact versions only: "nx@^21"',
    },
  ],
  [
    "nx@",
    {
      kind: "malformed",
      message:
        'invalid value in minimumReleaseAgeExclude: use exact versions only: "nx@"',
    },
  ],
  ["", { kind: "parsed", value: { namePattern: /^$/, versions: [] } }],
])("parseExcludeRule(%j) is %p", (pattern, want) => {
  expect(parseExcludeRule(pattern)).toStrictEqual(want);
});

const NOW = new Date("2026-09-22T12:00:00Z");

test.each<[minutes: number, now: Date, want: Date | null]>([
  [1440, NOW, new Date("2026-09-21T12:00:00Z")],
  [1, NOW, new Date("2026-09-22T11:59:00Z")],
  [0.5, NOW, new Date("2026-09-22T11:59:30Z")],
  [0, NOW, null],
  [-1, NOW, null],
  [Number.NaN, NOW, null],
  // Longer ago than a date can be.
  [Number.POSITIVE_INFINITY, NOW, new Date(-8.64e15)],
  [1e300, NOW, new Date(-8.64e15)],
])("cutoffOf(%j, %p) is %p", (minutes, now, want) => {
  expect(cutoffOf(minutes, now)).toStrictEqual(want);
});

test.each<
  [settings: ReleaseAgeSettings, now: Date, want: Parsed<ReleasePolicy>]
>([
  [
    { minimumReleaseAge: 60, minimumReleaseAgeExclude: ["a", "b@1.0.0"] },
    NOW,
    {
      kind: "parsed",
      value: {
        cutoff: new Date("2026-09-22T11:00:00Z"),
        exclude: [
          { namePattern: /^a$/, versions: [] },
          { namePattern: /^b$/, versions: ["1.0.0"] },
        ],
      },
    },
  ],
  [
    { minimumReleaseAge: 0, minimumReleaseAgeExclude: [] },
    NOW,
    { kind: "parsed", value: { cutoff: null, exclude: [] } },
  ],
  // The first that is wrong is named, even where the check is off.
  [
    { minimumReleaseAge: 0, minimumReleaseAgeExclude: ["a", "b@1", "c@2"] },
    NOW,
    {
      kind: "malformed",
      message:
        'invalid value in minimumReleaseAgeExclude: use exact versions only: "b@1"',
    },
  ],
])("createReleasePolicy(%j, %p) is %p", (settings, now, want) => {
  expect(createReleasePolicy(settings, now)).toStrictEqual(want);
});

const RULES: ReleasePolicy = {
  cutoff: new Date("2026-01-01T00:00:00Z"),
  exclude: [
    { namePattern: /^@s\/.*$/, versions: [] },
    { namePattern: /^@s\/a$/, versions: ["1.0.0"] },
    { namePattern: /^b$/, versions: ["1.0.0", "1.1.0"] },
    { namePattern: /^b$/, versions: ["2.0.0"] },
  ],
};

test.each<
  [policy: ReleasePolicy, name: string, want: true | readonly string[]]
>([
  [RULES, "@s/a", true],
  [RULES, "b", ["1.0.0", "1.1.0", "2.0.0"]],
  [RULES, "bb", []],
  [{ cutoff: null, exclude: [] }, "b", []],
])("exemptVersions(%p, %j) is %j", (policy, name, want) => {
  expect(exemptVersions(policy, name)).toStrictEqual(want);
});

const DATED: PackageMetadata = {
  name: "b",
  versions: new Map([
    ["1.0.0", { version: "1.0.0", dependencies: new Map(), deprecated: false }],
    ["1.1.0", { version: "1.1.0", dependencies: new Map(), deprecated: true }],
    ["1.2.0", { version: "1.2.0", dependencies: new Map(), deprecated: false }],
    ["1.3.0", { version: "1.3.0", dependencies: new Map(), deprecated: false }],
  ]),
  latest: "1.2.0",
  modified: null,
  // The third is a moment too young, and the fourth has no date.
  publishedAt: new Map([
    ["1.0.0", new Date("2025-01-01T00:00:00Z")],
    ["1.1.0", new Date("2026-01-01T00:00:00Z")],
    ["1.2.0", new Date("2026-01-01T00:00:00.001Z")],
  ]),
};
const UNDATED: PackageMetadata = {
  name: "b",
  versions: DATED.versions,
  latest: "1.2.0",
  modified: new Date("2026-01-01T00:00:00Z"),
  publishedAt: null,
};
const PLAIN: ReleasePolicy = {
  cutoff: new Date("2026-01-01T00:00:00Z"),
  exclude: [],
};

test.each<
  [meta: PackageMetadata, policy: ReleasePolicy, name: string, want: boolean]
>([
  // Nothing has changed since the cutoff.
  [UNDATED, PLAIN, "b", false],
  [
    {
      name: "b",
      versions: new Map(),
      latest: null,
      modified: new Date("2026-01-01T00:00:00.001Z"),
      publishedAt: null,
    },
    PLAIN,
    "b",
    true,
  ],
  [
    {
      name: "b",
      versions: new Map(),
      latest: null,
      modified: null,
      publishedAt: null,
    },
    PLAIN,
    "b",
    true,
  ],
  [
    {
      name: "b",
      versions: new Map(),
      latest: null,
      modified: null,
      publishedAt: null,
    },
    RULES,
    "b",
    true,
  ],
  [
    {
      name: "@s/a",
      versions: new Map(),
      latest: null,
      modified: null,
      publishedAt: null,
    },
    RULES,
    "@s/a",
    false,
  ],
  [
    {
      name: "b",
      versions: new Map(),
      latest: null,
      modified: null,
      publishedAt: null,
    },
    { cutoff: null, exclude: [] },
    "b",
    false,
  ],
  [DATED, PLAIN, "b", false],
])("needsPublishTimes(%p, %p, %j) is %j", (meta, policy, name, want) => {
  expect(needsPublishTimes(meta, policy, name)).toStrictEqual(want);
});

test.each<[meta: PackageMetadata, want: VersionPool]>([
  [
    DATED,
    {
      versions: ["1.0.0", "1.1.0", "1.2.0", "1.3.0"],
      latest: "1.2.0",
      deprecated: new Set(["1.1.0"]),
    },
  ],
  [
    {
      name: "b",
      versions: new Map(),
      latest: null,
      modified: null,
      publishedAt: null,
    },
    { versions: [], latest: null, deprecated: new Set() },
  ],
])("publishedPool(%p) is %p", (meta, want) => {
  expect(publishedPool(meta)).toStrictEqual(want);
});

test.each<[version: string, want: boolean]>([
  ["1.0.0-rc.1", true],
  ["1.0.0-0", true],
  ["1.0.0-rc.1+build", true],
  ["1.0.0", false],
  ["1.0.0+build-1", false],
  ["next-1", false],
  ["", false],
])("isPrerelease(%j) is %j", (version, want) => {
  expect(isPrerelease(version)).toStrictEqual(want);
});

test.each<
  [pool: VersionPool, admitted: readonly string[], want: string | null]
>([
  [
    { versions: [], latest: "2.0.0", deprecated: new Set() },
    ["1.0.0", "2.0.0", "3.0.0"],
    "2.0.0",
  ],
  // The highest below it, in the order of versions.
  [
    { versions: [], latest: "2.0.0", deprecated: new Set() },
    ["1.9.0", "1.10.0", "2.0.0-rc.1", "3.0.0"],
    "1.10.0",
  ],
  [
    { versions: [], latest: "2.0.0", deprecated: new Set(["1.10.0"]) },
    ["1.9.0", "1.10.0"],
    "1.9.0",
  ],
  [
    { versions: [], latest: "2.0.0", deprecated: new Set(["1.9.0", "1.10.0"]) },
    ["1.9.0", "1.10.0"],
    "1.10.0",
  ],
  // A prerelease moves to a prerelease.
  [
    { versions: [], latest: "2.0.0-rc.2", deprecated: new Set() },
    ["1.0.0", "2.0.0-rc.1", "2.0.0-rc.3"],
    "2.0.0-rc.1",
  ],
  [
    { versions: [], latest: "2.0.0", deprecated: new Set() },
    ["3.0.0", "2.0.0-rc.1"],
    null,
  ],
  [{ versions: [], latest: "2.0.0", deprecated: new Set() }, [], null],
  [{ versions: [], latest: null, deprecated: new Set() }, ["1.0.0"], null],
])("repointLatest(%p, %j) is %j", (pool, admitted, want) => {
  expect(repointLatest(pool, admitted)).toStrictEqual(want);
});

test.each<
  [
    meta: PackageMetadata,
    policy: ReleasePolicy,
    name: string,
    want: readonly string[],
  ]
>([
  [DATED, PLAIN, "b", ["1.0.0", "1.1.0"]],
  [
    DATED,
    {
      cutoff: PLAIN.cutoff,
      exclude: [{ namePattern: /^b$/, versions: ["1.3.0"] }],
    },
    "b",
    ["1.0.0", "1.1.0", "1.3.0"],
  ],
  [DATED, RULES, "@s/a", ["1.0.0", "1.1.0", "1.2.0", "1.3.0"]],
  [
    DATED,
    { cutoff: null, exclude: [] },
    "b",
    ["1.0.0", "1.1.0", "1.2.0", "1.3.0"],
  ],
  [UNDATED, PLAIN, "b", ["1.0.0", "1.1.0", "1.2.0", "1.3.0"]],
  [DATED, { cutoff: new Date("2020-01-01T00:00:00Z"), exclude: [] }, "b", []],
])("eligibleVersions(%p, %p, %j) is %j", (meta, policy, name, want) => {
  expect(eligibleVersions(meta, policy, name)).toStrictEqual(want);
});

test.each<
  [
    meta: PackageMetadata,
    policy: ReleasePolicy,
    name: string,
    want: VersionPool,
  ]
>([
  // The tag moves back past a deprecated version.
  [
    DATED,
    PLAIN,
    "b",
    {
      versions: ["1.0.0", "1.1.0"],
      latest: "1.0.0",
      deprecated: new Set(["1.1.0"]),
    },
  ],
  [
    UNDATED,
    PLAIN,
    "b",
    {
      versions: ["1.0.0", "1.1.0", "1.2.0", "1.3.0"],
      latest: "1.2.0",
      deprecated: new Set(["1.1.0"]),
    },
  ],
  [
    DATED,
    { cutoff: new Date("2020-01-01T00:00:00Z"), exclude: [] },
    "b",
    { versions: [], latest: null, deprecated: new Set(["1.1.0"]) },
  ],
])("admittedPool(%p, %p, %j) is %p", (meta, policy, name, want) => {
  expect(admittedPool(meta, policy, name)).toStrictEqual(want);
});
