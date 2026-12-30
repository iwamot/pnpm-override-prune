import { expect, test } from "bun:test";
import {
  cannotAccess,
  entryDisplay,
  entryWidth,
  entryWord,
  exitCodeFor,
  fileNotFound,
  formatError,
  formatHelp,
  formatIgnoredCredentials,
  formatLine,
  formatSectionHeader,
  formatSummary,
  formatVersion,
  importerNotFound,
  lockfileNotFound,
  type Section,
  type SummaryOptions,
  sectionsOf,
  summarize,
} from "../src/format_logic.ts";
import type { Override, OverrideSource } from "../src/manifest_logic.ts";
import type { ProjectPaths } from "../src/paths_logic.ts";
import type { AuditEntry } from "../src/pipeline_logic.ts";

const IN_WORKSPACE: Override = {
  key: "foo",
  spec: ">=1.0.0",
  source: "pnpm-workspace.yaml",
};
const IN_OVERRIDES: Override = {
  key: "@s/bar@<2",
  spec: "^2.0.0",
  source: "package.json:overrides",
};
const IN_RESOLUTIONS: Override = {
  key: "foo",
  spec: "1.0.0",
  source: "package.json:resolutions",
};

test.each<[overrides: readonly Override[], want: readonly Section[]]>([
  [[], []],
  [
    [IN_WORKSPACE, IN_RESOLUTIONS, IN_OVERRIDES],
    [
      { source: "package.json:overrides", overrides: [IN_OVERRIDES] },
      { source: "package.json:resolutions", overrides: [IN_RESOLUTIONS] },
      { source: "pnpm-workspace.yaml", overrides: [IN_WORKSPACE] },
    ],
  ],
  // What is apart is gathered, in the order given.
  [
    [
      { key: "b", spec: "1", source: "package.json:pnpm.overrides" },
      { key: "a", spec: "1", source: "aube-workspace.yaml" },
      { key: "c", spec: "1", source: "package.json:aube.overrides" },
      { key: "a", spec: "1", source: "package.json:pnpm.overrides" },
    ],
    [
      {
        source: "package.json:pnpm.overrides",
        overrides: [
          { key: "b", spec: "1", source: "package.json:pnpm.overrides" },
          { key: "a", spec: "1", source: "package.json:pnpm.overrides" },
        ],
      },
      {
        source: "package.json:aube.overrides",
        overrides: [
          { key: "c", spec: "1", source: "package.json:aube.overrides" },
        ],
      },
      {
        source: "aube-workspace.yaml",
        overrides: [{ key: "a", spec: "1", source: "aube-workspace.yaml" }],
      },
    ],
  ],
])("sectionsOf(%j) is %j", (overrides, want) => {
  expect(sectionsOf(overrides)).toStrictEqual(want);
});

test.each<[override: Override, want: string]>([
  [IN_WORKSPACE, "foo >=1.0.0"],
  [IN_OVERRIDES, "@s/bar@<2 ^2.0.0"],
  [{ key: "", spec: "", source: "pnpm-workspace.yaml" }, " "],
])("entryDisplay(%j) is %j", (override, want) => {
  expect(entryDisplay(override)).toStrictEqual(want);
});

test.each<[overrides: readonly Override[], want: number]>([
  [[], 0],
  [[IN_WORKSPACE], 11],
  [[IN_WORKSPACE, IN_OVERRIDES], 16],
  [[IN_OVERRIDES, IN_WORKSPACE], 16],
])("entryWidth(%j) is %j", (overrides, want) => {
  expect(entryWidth(overrides)).toStrictEqual(want);
});

test.each<[source: OverrideSource, count: number, want: string]>([
  // pnpm 10 reads pnpm-workspace.yaml, pnpm.overrides and resolutions; pnpm 11
  // and later read pnpm-workspace.yaml only; aube reads all six locations.
  ["pnpm-workspace.yaml", 1, "=== pnpm-workspace.yaml (1 entry) ===\n"],
  ["pnpm-workspace.yaml", 2, "=== pnpm-workspace.yaml (2 entries) ===\n"],
  [
    "aube-workspace.yaml",
    1,
    "=== aube-workspace.yaml (1 entry) ===\nNote: Only aube reads this location.\n",
  ],
  [
    "package.json:overrides",
    3,
    "=== package.json:overrides (3 entries) ===\nNote: Only aube reads this location.\n",
  ],
  [
    "package.json:aube.overrides",
    1,
    "=== package.json:aube.overrides (1 entry) ===\nNote: Only aube reads this location.\n",
  ],
  [
    "package.json:pnpm.overrides",
    1,
    "=== package.json:pnpm.overrides (1 entry) ===\nNote: pnpm 11 and later do not read this location.\n",
  ],
  [
    "package.json:resolutions",
    1,
    "=== package.json:resolutions (1 entry) ===\nNote: pnpm 11 and later do not read this location.\n",
  ],
])("formatSectionHeader(%j, %j) is %j", (source, count, want) => {
  expect(formatSectionHeader(source, count)).toStrictEqual(want);
});

test.each<[keys: readonly string[], want: string]>([
  [[], ""],
  [
    ["//npm.example.com/:_authToken", "//r.example:8080/a/:_auth"],
    `warning: ignored //npm.example.com/:_authToken in the project's .npmrc, where environment variables are not expanded; set it in the user's .npmrc
warning: ignored //r.example:8080/a/:_auth in the project's .npmrc, where environment variables are not expanded; set it in the user's .npmrc
`,
  ],
])("formatIgnoredCredentials(%j) is %j", (keys, want) => {
  expect(formatIgnoredCredentials(keys)).toStrictEqual(want);
});

test.each<[thrown: unknown, want: string]>([
  [new Error("file not found: a"), "error: file not found: a\n"],
  ["日本語", "error: 日本語\n"],
  [undefined, "error: undefined\n"],
])("formatError(%p) is %j", (thrown, want) => {
  expect(formatError(thrown)).toStrictEqual(want);
});

test.each<[path: string, want: string]>([
  ["../a b/package.json", "file not found: ../a b/package.json"],
  ["", "file not found: "],
])("fileNotFound(%j) is %j", (path, want) => {
  expect(fileNotFound(path)).toStrictEqual(want);
});

test.each<[path: string, importerKey: string, want: string]>([
  [
    "app/packages/a/package.json",
    "packages/a",
    "file not found: app/packages/a/package.json (the lockfile lists packages/a)",
  ],
])("importerNotFound(%j, %j) is %j", (path, importerKey, want) => {
  expect(importerNotFound(path, importerKey)).toStrictEqual(want);
});

test.each<[paths: ProjectPaths, want: string]>([
  [
    {
      dir: "app",
      npmrc: "app/.npmrc",
      workspaces: [],
      lockfiles: [
        { filename: "pnpm-lock.yaml", path: "app/pnpm-lock.yaml" },
        { filename: "aube-lock.yaml", path: "app/aube-lock.yaml" },
      ],
    },
    "no lockfile found in app (looked for pnpm-lock.yaml, aube-lock.yaml)",
  ],
])("lockfileNotFound(%j) is %j", (paths, want) => {
  expect(lockfileNotFound(paths)).toStrictEqual(want);
});

test.each<
  [action: "read" | "write", path: string, thrown: unknown, want: string]
>([
  [
    "read",
    "a/.npmrc",
    new Error("EISDIR: illegal operation"),
    "cannot read a/.npmrc: EISDIR: illegal operation",
  ],
  ["write", "日本", "it has changed", "cannot write 日本: it has changed"],
])("cannotAccess(%j, %j, %p) is %j", (action, path, thrown, want) => {
  expect(cannotAccess(action, path, thrown)).toStrictEqual(want);
});

test.each<[entry: AuditEntry, width: number, want: string]>([
  // The labels are lined up, and so are the verdicts.
  [
    { override: IN_WORKSPACE, result: { status: "prune", value: "1.5.0" } },
    11,
    "[PRUNE] foo >=1.0.0  1.5.0\n",
  ],
  [
    { override: IN_WORKSPACE, result: { status: "keep", value: "0.9.0" } },
    16,
    "[KEEP]  foo >=1.0.0       0.9.0\n",
  ],
  [
    { override: IN_WORKSPACE, result: { status: "skip", value: "(a, b)" } },
    11,
    "[SKIP]  foo >=1.0.0  (a, b)\n",
  ],
  [
    { override: IN_WORKSPACE, result: { status: "error", value: "(c)" } },
    12,
    "[ERROR] foo >=1.0.0   (c)\n",
  ],
  // A width too small for the entry leaves it whole.
  [
    { override: IN_WORKSPACE, result: { status: "keep", value: "1" } },
    0,
    "[KEEP]  foo >=1.0.0  1\n",
  ],
  [
    { override: IN_WORKSPACE, result: { status: "keep", value: "1" } },
    Number.NaN,
    "[KEEP]  foo >=1.0.0  1\n",
  ],
  // No column is further than the thousandth.
  [
    { override: IN_WORKSPACE, result: { status: "keep", value: "1" } },
    1000,
    `[KEEP]  foo >=1.0.0${" ".repeat(989)}  1\n`,
  ],
  [
    { override: IN_WORKSPACE, result: { status: "keep", value: "1" } },
    1001,
    `[KEEP]  foo >=1.0.0${" ".repeat(989)}  1\n`,
  ],
  [
    { override: IN_WORKSPACE, result: { status: "keep", value: "1" } },
    Number.POSITIVE_INFINITY,
    `[KEEP]  foo >=1.0.0${" ".repeat(989)}  1\n`,
  ],
])("formatLine(%j, %j) is %j", (entry, width, want) => {
  expect(formatLine(entry, width)).toStrictEqual(want);
});

const PRUNE: AuditEntry = {
  override: IN_WORKSPACE,
  result: { status: "prune", value: "" },
};
const KEEP: AuditEntry = {
  override: IN_WORKSPACE,
  result: { status: "keep", value: "" },
};
const SKIP: AuditEntry = {
  override: IN_WORKSPACE,
  result: { status: "skip", value: "" },
};
const ERROR: AuditEntry = {
  override: IN_WORKSPACE,
  result: { status: "error", value: "" },
};

test.each<[entries: readonly AuditEntry[], fix: boolean, want: SummaryOptions]>(
  [
    [[], false, { prunableCount: 0, errorCount: 0, fixed: false }],
    // Nothing to prune means nothing was pruned.
    [[], true, { prunableCount: 0, errorCount: 0, fixed: false }],
    [[KEEP, SKIP], true, { prunableCount: 0, errorCount: 0, fixed: false }],
    [[ERROR], true, { prunableCount: 0, errorCount: 1, fixed: false }],
    [
      [PRUNE, KEEP, PRUNE],
      false,
      { prunableCount: 2, errorCount: 0, fixed: false },
    ],
    [
      [ERROR, PRUNE, SKIP, ERROR],
      true,
      { prunableCount: 1, errorCount: 2, fixed: true },
    ],
  ],
)("summarize(%j, %j) is %j", (entries, fix, want) => {
  expect(summarize(entries, fix)).toStrictEqual(want);
});

test.each<[count: number, want: string]>([
  [0, "entries"],
  [1, "entry"],
  [2, "entries"],
])("entryWord(%j) is %j", (count, want) => {
  expect(entryWord(count)).toStrictEqual(want);
});

test.each<[opts: SummaryOptions, want: string]>([
  [
    { prunableCount: 0, errorCount: 0, fixed: false },
    "No prunable entries found.\n",
  ],
  [
    { prunableCount: 1, errorCount: 0, fixed: false },
    "Run with --fix to prune entries marked [PRUNE].\n",
  ],
  [{ prunableCount: 1, errorCount: 0, fixed: true }, "Pruned 1 entry.\n"],
  [
    { prunableCount: 2, errorCount: 1, fixed: true },
    "Pruned 2 entries.\n1 entry could not be evaluated.\n",
  ],
  [
    { prunableCount: 0, errorCount: 2, fixed: false },
    "No prunable entries found.\n2 entries could not be evaluated.\n",
  ],
])("formatSummary(%j) is %j", (opts, want) => {
  expect(formatSummary(opts)).toStrictEqual(want);
});

test.each<[opts: SummaryOptions, want: number]>([
  // The exit codes of the README.
  [{ prunableCount: 0, errorCount: 0, fixed: false }, 0],
  [{ prunableCount: 1, errorCount: 0, fixed: true }, 0],
  [{ prunableCount: 1, errorCount: 0, fixed: false }, 1],
  [{ prunableCount: 0, errorCount: 1, fixed: false }, 2],
  [{ prunableCount: 1, errorCount: 1, fixed: false }, 2],
  [{ prunableCount: 1, errorCount: 1, fixed: true }, 2],
])("exitCodeFor(%j) is %j", (opts, want) => {
  expect(exitCodeFor(opts)).toStrictEqual(want);
});

test.each<[version: string, want: string]>([
  ["1.2.3", "pnpm-override-prune 1.2.3\n"],
  ["10.0.0-beta.1", "pnpm-override-prune 10.0.0-beta.1\n"],
])("formatVersion(%j) is %j", (version, want) => {
  expect(formatVersion(version)).toStrictEqual(want);
});

test.each<[want: string]>([
  [
    `Usage: pnpm-override-prune [path] [options]

Detect prunable pnpm.overrides entries by checking the npm registry
against the local pnpm-lock.yaml / aube-lock.yaml.

Arguments:
  path           Path to package.json (default: ./package.json)

Options:
  --fix          Remove prunable entries in place
  -v, --version  Print the version and exit
  -h, --help     Print this help and exit
`,
  ],
])("formatHelp() is %j", (want) => {
  expect(formatHelp()).toStrictEqual(want);
});
