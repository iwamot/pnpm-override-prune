import { expect, test } from "bun:test";
import { Comparator, Range } from "semver";
import {
  type Categorization,
  categorize,
  classify,
  hasProtocolPrefix,
  isKeptBy,
  isLowered,
  isMetBy,
  isNestedKey,
  isPackageName,
  isResolvableSpec,
  isWithin,
  type ParsedKey,
  parseKey,
  parseSelector,
  prunedValue,
  type Result,
  reasonToKeep,
  type SkipReason,
  specSkipReason,
  upperBoundOf,
  upperLimitOf,
} from "../src/analyze_logic.ts";
import type { Parsed } from "../src/parsed_logic.ts";
import type { Resolution } from "../src/resolve_logic.ts";

test.each<[spec: string, want: boolean]>([
  ["1.2.3", true],
  ["^1.2.3", true],
  ["~1.2", true],
  [">=1.2.3 <2.0.0", true],
  ["1 || 2.x", true],
  ["1.2.3 - 2.0.0", true],
  ["*", true],
  ["x", true],
  // npm reads a spec of nothing as any version.
  ["", true],
  ["latest", true],
  ["next", false],
  ["Latest", false],
  ["^1 || next", false],
  ["catalog:", false],
  ["npm:foo@1.0.0", false],
  ["https://host.example/a.tgz", false],
])("isResolvableSpec(%j) is %j", (spec, want) => {
  expect(isResolvableSpec(spec)).toStrictEqual(want);
});

test.each<[comparator: Comparator, want: string | null]>([
  [new Comparator("<3.0.0"), "<3.0.0"],
  [new Comparator("<3.0.0-0"), "<3.0.0"],
  // Only the "-0" that semver adds goes.
  [new Comparator("<3.0.0-rc.0"), "<3.0.0-rc.0"],
  [new Comparator("<=3.0.0"), "<=3.0.0"],
  [new Comparator("3.0.0"), "<=3.0.0"],
  [new Comparator(">=3.0.0"), null],
  [new Comparator(">3.0.0"), null],
  [new Comparator(""), null],
])("upperLimitOf(%s) is %j", (comparator, want) => {
  expect(upperLimitOf(comparator)).toStrictEqual(want);
});

test.each<[spec: string, want: string | null]>([
  ["^2.1.0", "<3.0.0"],
  ["^0.2.1", "<0.3.0"],
  ["~2.1.0", "<2.2.0"],
  ["2.x", "<3.0.0"],
  ["2.1.0", "<=2.1.0"],
  [">=1.0.0 <2.0.0", "<2.0.0"],
  [">=1.0.0 <=2.0.0", "<=2.0.0"],
  ["1.0.0 - 2.0.0", "<=2.0.0"],
  ["<3.0.0-rc.1", "<3.0.0-rc.1"],
  ["^1.0.0 || ^3.0.0", "<2.0.0 || <4.0.0"],
  // One alternative without a limit is enough for there to be none.
  ["^1.0.0 || >=3.0.0", null],
  [">=1.0.0", null],
  [">1.0.0", null],
  ["*", null],
  ["", null],
  ["latest", null],
  ["catalog:", null],
])("upperBoundOf(%j) is %j", (spec, want) => {
  expect(upperBoundOf(spec)).toStrictEqual(want);
});

test.each<[key: string, want: boolean]>([
  ["parent>child", true],
  ["@s/parent@1>@s/child", true],
  ["parent@^1.0.0>child@<2", true],
  ["a>b>c", true],
  ["lodash", false],
  // A ">" that starts a comparator.
  ["lodash@>1.0.0", false],
  ["@s/a@>=1.0.0 <2", false],
  ["a@<1 || >2", false],
  ["a@<1 ||>2", false],
  [">a", false],
  ["", false],
])("isNestedKey(%j) is %j", (key, want) => {
  expect(isNestedKey(key)).toStrictEqual(want);
});

test.each<[key: string, want: ParsedKey]>([
  ["lodash", { name: "lodash", selectorRaw: null }],
  ["lodash@<4.17.21", { name: "lodash", selectorRaw: "<4.17.21" }],
  ["@s/pkg", { name: "@s/pkg", selectorRaw: null }],
  ["@s/pkg@^1.0.0", { name: "@s/pkg", selectorRaw: "^1.0.0" }],
  ["lodash@", { name: "lodash", selectorRaw: "" }],
  ["a@b@1", { name: "a@b", selectorRaw: "1" }],
  ["@", { name: "@", selectorRaw: null }],
  ["", { name: "", selectorRaw: null }],
])("parseKey(%j) is %j", (key, want) => {
  expect(parseKey(key)).toStrictEqual(want);
});

test.each<[spec: string, want: boolean]>([
  // Every protocol that the README names.
  ["catalog:", true],
  ["workspace:*", true],
  ["file:../a", true],
  ["link:../a", true],
  ["portal:../a", true],
  ["npm:foo@1.0.0", true],
  ["github:a/b", true],
  ["git://host.example/a.git", true],
  ["git+ssh://git@host.example/a.git", true],
  ["http://host.example/a.tgz", true],
  ["https://host.example/a.tgz", true],
  ["^1.0.0", false],
  ["a/b", false],
  ["git", false],
  [" npm:foo", false],
  ["NPM:foo", false],
  ["", false],
])("hasProtocolPrefix(%j) is %j", (spec, want) => {
  expect(hasProtocolPrefix(spec)).toStrictEqual(want);
});

test.each<[name: string, want: boolean]>([
  ["lodash", true],
  ["lodash.merge", true],
  ["@s/pkg", true],
  ["日本", true],
  // Keys of pnpm for a kind of dependency, and for many packages.
  ["ms:prod", false],
  ["minimat*", false],
  ["**/ms", false],
  ["@s/*", false],
  ["*", false],
  ["a/b", false],
  ["@s", false],
  ["@s/", false],
  ["@/a", false],
  ["@s/a/b", false],
  ["a b", false],
  ["a@b", false],
  ["", false],
])("isPackageName(%j) is %j", (name, want) => {
  expect(isPackageName(name)).toStrictEqual(want);
});

test.each<[raw: string | null, want: Parsed<Range | null>]>([
  [null, { kind: "parsed", value: null }],
  ["<2", { kind: "parsed", value: new Range("<2", { loose: false }) }],
  ["", { kind: "parsed", value: new Range("", { loose: false }) }],
  ["latest", { kind: "malformed", message: "Invalid comparator: latest" }],
  ["npm:foo", { kind: "malformed", message: "Invalid comparator: npm:foo" }],
])("parseSelector(%j) is %p", (raw, want) => {
  expect(parseSelector(raw)).toStrictEqual(want);
});

test.each<[spec: string, want: SkipReason | null]>([
  ["^1.0.0", null],
  ["latest", null],
  ["*", null],
  ["catalog:", "protocol-spec"],
  ["npm:foo@1.0.0", "protocol-spec"],
  // pnpm: "-" takes the dependency out, and "$foo" is what foo has.
  ["-", "unsupported-spec"],
  ["$foo", "unsupported-spec"],
  ["next", "unsupported-spec"],
  ["", "unsupported-spec"],
])("specSkipReason(%j) is %j", (spec, want) => {
  expect(specSkipReason(spec)).toStrictEqual(want);
});

test.each<[key: string, spec: string, want: Categorization]>([
  [
    "lodash",
    ">=4.17.21",
    { kind: "target", name: "lodash", selector: null, spec: ">=4.17.21" },
  ],
  [
    "@s/a@<5.1.2",
    "latest",
    {
      kind: "target",
      name: "@s/a",
      selector: new Range("<5.1.2", { loose: false }),
      spec: "latest",
    },
  ],
  ["a>b", "catalog:", { kind: "skip", reason: "nested-key" }],
  ["ms:prod", "catalog:", { kind: "skip", reason: "unsupported-key" }],
  ["a@latest", "catalog:", { kind: "skip", reason: "unsupported-selector" }],
  ["a@1", "catalog:", { kind: "skip", reason: "protocol-spec" }],
  ["a", "next", { kind: "skip", reason: "unsupported-spec" }],
  ["", "1.0.0", { kind: "skip", reason: "unsupported-key" }],
])("categorize(%j, %j) is %p", (key, spec, want) => {
  expect(categorize(key, spec)).toStrictEqual(want);
});

test.each<[spec: string, outer: string, want: boolean]>([
  ["^2.0.0", "<3.0.0", true],
  ["~2.0.0", "^2.0.0", true],
  ["2.0.0", "2.0.0", true],
  ["^2.0.0 || ^3.0.0", "<3.0.0", false],
  [">=2.0.0", "<3.0.0", false],
  ["^2.0.0", "<2.5.0", false],
  // The tag may name any version one day.
  ["latest", "*", true],
  ["latest", "<3.0.0", false],
  // A prerelease counts as any other version, and 0.0.0-0 is below 0.0.0.
  ["*", ">=0.0.0", false],
  ["3.0.0-rc.1", "<3.0.0", true],
  ["next", "*", false],
  ["^2.0.0", "next", false],
  ["^2.0.0", "latest", false],
])("isWithin(%j, %j) is %j", (spec, outer, want) => {
  expect(isWithin(spec, outer)).toStrictEqual(want);
});

test.each<
  [spec: string, latest: string | null, version: string, want: boolean]
>([
  ["^1.0.0", "2.0.0", "1.5.0", true],
  ["^1.0.0", "2.0.0", "2.0.0", false],
  [">=1.0.0", null, "1.0.0", true],
  [">1.0.0", null, "1.0.0", false],
  [">=1.0.0", null, "2.0.0-rc.1", true],
  [">=1.0.0", null, "1.0.0-rc.1", false],
  ["latest", "2.0.0", "2.0.0", true],
  ["latest", "2.0.0", "2.1.0", false],
  ["latest", null, "2.0.0", false],
  ["next", "2.0.0", "2.0.0", false],
])("isMetBy(%j, %j, %j) is %j", (spec, latest, version, want) => {
  expect(isMetBy(spec, latest, version)).toStrictEqual(want);
});

test.each<
  [spec: string, latest: string | null, consumer: string, want: boolean]
>([
  // The table of the README, with 2.5.0 as the newest version.
  ["^2.1.0", "2.5.0", "^2.0.0", true],
  ["^2.1.0", "2.5.0", ">=2.0.0", false],
  [">=2.1.0", "2.5.0", ">=2.0.0", true],
  ["2.5.0", "2.5.0", "^2.0.0", false],
  ["2.5.0", "2.5.0", "2.5.0", true],
  ["^2.1.0", "2.5.0", "latest", false],
  [">=2.1.0", "2.5.0", "latest", true],
  // The tag moves on, so only what follows it up stays with it.
  ["latest", "2.5.0", "latest", true],
  ["latest", "2.5.0", "*", true],
  ["latest", "2.5.0", ">=2.0.0", true],
  ["latest", "2.5.0", "^2.0.0", false],
  ["latest", "2.5.0", ">=2.6.0", false],
  ["latest", null, ">=2.0.0", false],
  ["latest", null, "latest", true],
])("isKeptBy(%j, %j, %j) is %j", (spec, latest, consumer, want) => {
  expect(isKeptBy(spec, latest, consumer)).toStrictEqual(want);
});

test.each<
  [
    spec: string,
    ascending: readonly Resolution[],
    latest: string | null,
    want: string | null,
  ]
>([
  [">=2.1.0", [], "2.5.0", null],
  [
    ">=2.1.0",
    [{ spec: "^2.0.0", installed: "2.5.0", version: "2.5.0" }],
    "2.5.0",
    null,
  ],
  [
    ">=2.1.0",
    [
      { spec: "~1.0.0", installed: "2.5.0", version: "1.0.9" },
      { spec: "~2.0.0", installed: "2.5.0", version: "2.0.9" },
      { spec: "^2.0.0", installed: "2.5.0", version: "2.5.0" },
    ],
    "2.5.0",
    "1.0.9",
  ],
  // The one that is outside now counts before one that may be later.
  [
    "^2.1.0",
    [
      { spec: ">=2.0.0 <9", installed: null, version: "2.5.0" },
      { spec: "3.0.0", installed: null, version: "3.0.0" },
    ],
    "2.5.0",
    "3.0.0",
  ],
  [
    "^2.1.0",
    [
      { spec: "^2.0.0", installed: null, version: "2.4.0" },
      { spec: ">=2.0.0", installed: null, version: "2.5.0" },
      { spec: "*", installed: null, version: "2.5.0" },
    ],
    "2.5.0",
    "2.5.0 (>=2.0.0 may resolve outside the override later)",
  ],
])("reasonToKeep(%j, %j, %j) is %j", (spec, ascending, latest, want) => {
  expect(reasonToKeep(spec, ascending, latest)).toStrictEqual(want);
});

test.each<[resolution: Resolution, want: boolean]>([
  [{ spec: "*", installed: "2.5.0", version: "2.1.9" }, true],
  [{ spec: "*", installed: "2.10.0", version: "2.9.0" }, true],
  [{ spec: "*", installed: "2.0.0", version: "2.0.0-rc.1" }, true],
  [{ spec: "*", installed: "2.5.0", version: "2.5.0" }, false],
  [{ spec: "*", installed: "2.1.0", version: "2.5.0" }, false],
  [{ spec: "*", installed: null, version: "2.5.0" }, false],
  [{ spec: "*", installed: "link:../a", version: "2.5.0" }, false],
])("isLowered(%j) is %j", (resolution, want) => {
  expect(isLowered(resolution)).toStrictEqual(want);
});

test.each<[ascending: readonly Resolution[], want: string]>([
  [[], "(unused)"],
  [
    [
      { spec: "~2.1.0", installed: "2.1.9", version: "2.1.9" },
      { spec: "^2.0.0", installed: null, version: "2.5.0" },
    ],
    "2.1.9",
  ],
  [
    [
      { spec: "~2.0.0", installed: "2.0.9", version: "2.0.9" },
      { spec: "~2.1.0", installed: "2.5.0", version: "2.1.9" },
      { spec: "~2.2.0", installed: "2.5.0", version: "2.2.0" },
    ],
    "2.5.0 -> 2.1.9 (downgrade)",
  ],
])("prunedValue(%j) is %j", (ascending, want) => {
  expect(prunedValue(ascending)).toStrictEqual(want);
});

test.each<
  [
    spec: string,
    resolutions: readonly Resolution[],
    latest: string | null,
    want: Result,
  ]
>([
  // The table of the README, with 2.5.0 as the newest version.
  [
    "^2.1.0",
    [{ spec: "^2.0.0", installed: "2.5.0", version: "2.5.0" }],
    "2.5.0",
    { status: "prune", value: "2.5.0" },
  ],
  [
    "^2.1.0",
    [{ spec: "~2.0.0", installed: "2.5.0", version: "2.0.9" }],
    "2.5.0",
    { status: "keep", value: "2.0.9" },
  ],
  [
    "^2.1.0",
    [{ spec: ">=2.0.0", installed: "2.5.0", version: "2.5.0" }],
    "2.5.0",
    {
      status: "keep",
      value: "2.5.0 (>=2.0.0 may resolve outside the override later)",
    },
  ],
  [
    ">=2.1.0",
    [{ spec: ">=2.0.0", installed: "2.5.0", version: "2.5.0" }],
    "2.5.0",
    { status: "prune", value: "2.5.0" },
  ],
  [
    "2.5.0",
    [{ spec: "^2.0.0", installed: "2.5.0", version: "2.5.0" }],
    "2.5.0",
    {
      status: "keep",
      value: "2.5.0 (^2.0.0 may resolve outside the override later)",
    },
  ],
  // The README's example of a downgrade.
  [
    "^2.1.0",
    [{ spec: "~2.1.0", installed: "2.5.0", version: "2.1.9" }],
    "2.5.0",
    { status: "prune", value: "2.5.0 -> 2.1.9 (downgrade)" },
  ],
  // The lowest one is told, wherever it stands.
  [
    ">=2.0.0",
    [
      { spec: "2.10.0", installed: "2.10.0", version: "2.10.0" },
      { spec: "2.9.0", installed: "2.9.0", version: "2.9.0" },
    ],
    "2.10.0",
    { status: "prune", value: "2.9.0" },
  ],
  [
    ">=3.0.0",
    [
      { spec: "2.10.0", installed: "3.0.0", version: "2.10.0" },
      { spec: "2.9.0", installed: "3.0.0", version: "2.9.0" },
    ],
    "2.10.0",
    { status: "keep", value: "2.9.0" },
  ],
  [
    "latest",
    [{ spec: "*", installed: "2.5.0", version: "2.5.0" }],
    "2.5.0",
    { status: "prune", value: "2.5.0" },
  ],
  ["^1.0.0", [], null, { status: "prune", value: "(unused)" }],
])("classify(%j, %j, %j) is %j", (spec, resolutions, latest, want) => {
  expect(classify(spec, resolutions, latest)).toStrictEqual(want);
});
