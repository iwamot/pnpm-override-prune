import { expect, test } from "bun:test";
import type { WorkspaceFilename } from "../src/manifest_logic.ts";
import type { Parsed } from "../src/parsed_logic.ts";
import {
  type ParsedProject,
  type ParsedWorkspace,
  type ProjectContents,
  parseProject,
  parseWorkspace,
} from "../src/project_logic.ts";

const TWICE: Parsed<never> = {
  kind: "malformed",
  message:
    "malformed manifest: Map keys must be unique at line 2, column 1:\n\na: 1\na: 2\n^\n",
};

test.each<
  [
    workspace: {
      readonly filename: WorkspaceFilename;
      readonly content: string;
    } | null,
    want: ParsedWorkspace,
  ]
>([
  [
    {
      filename: "aube-workspace.yaml",
      content: "overrides:\n  a: 1.10\nminimumReleaseAge: 60\n",
    },
    {
      overrides: {
        kind: "parsed",
        value: [{ key: "a", spec: "1.10", source: "aube-workspace.yaml" }],
      },
      releaseAge: {
        kind: "parsed",
        value: { minimumReleaseAge: 60, minimumReleaseAgeExclude: [] },
      },
    },
  ],
  [
    null,
    {
      overrides: { kind: "parsed", value: [] },
      releaseAge: {
        kind: "parsed",
        value: { minimumReleaseAge: 1440, minimumReleaseAgeExclude: [] },
      },
    },
  ],
  [
    { filename: "pnpm-workspace.yaml", content: "a: 1\na: 2\n" },
    { overrides: TWICE, releaseAge: TWICE },
  ],
])("parseWorkspace(%j) is %j", (workspace, want) => {
  expect(parseWorkspace(workspace)).toStrictEqual(want);
});

const NOW = new Date("2026-09-22T12:00:00Z");
const LOCKFILE = "lockfileVersion: '9.0'\nimporters:\n  .: {}\n";

test.each<[contents: ProjectContents, now: Date, want: Parsed<ParsedProject>]>([
  [
    {
      packageJson: { content: '{"overrides":{"a":"1"}}' },
      workspace: {
        filename: "pnpm-workspace.yaml",
        content:
          "overrides:\n  a: 2\nminimumReleaseAge: 60\nminimumReleaseAgeExclude: b\n",
      },
      lockfile: { content: LOCKFILE },
    },
    NOW,
    {
      kind: "parsed",
      value: {
        overrides: [
          { key: "a", spec: "1", source: "package.json:overrides" },
          { key: "a", spec: "2", source: "pnpm-workspace.yaml" },
        ],
        lockfile: {
          version: "9.0",
          importerPaths: ["."],
          importerVersions: new Map([[".", new Map()]]),
          transitiveParents: new Map(),
        },
        releasePolicy: {
          cutoff: new Date("2026-09-22T11:00:00Z"),
          exclude: [{ namePattern: /^b$/, versions: [] }],
        },
      },
    },
  ],
  [
    {
      packageJson: { content: "{}" },
      workspace: null,
      lockfile: { content: LOCKFILE },
    },
    NOW,
    {
      kind: "parsed",
      value: {
        overrides: [],
        lockfile: {
          version: "9.0",
          importerPaths: ["."],
          importerVersions: new Map([[".", new Map()]]),
          transitiveParents: new Map(),
        },
        releasePolicy: {
          cutoff: new Date("2026-09-21T12:00:00Z"),
          exclude: [],
        },
      },
    },
  ],
  // Each file that is wrong is told of, package.json first.
  [
    {
      packageJson: { content: "" },
      workspace: { filename: "pnpm-workspace.yaml", content: "a: 1\na: 2\n" },
      lockfile: { content: "" },
    },
    NOW,
    {
      kind: "malformed",
      message: "malformed manifest: JSON Parse error: Unexpected EOF",
    },
  ],
  [
    {
      packageJson: { content: "{}" },
      workspace: { filename: "pnpm-workspace.yaml", content: "a: 1\na: 2\n" },
      lockfile: { content: "" },
    },
    NOW,
    TWICE,
  ],
  [
    {
      packageJson: { content: "{}" },
      workspace: {
        filename: "pnpm-workspace.yaml",
        content: "minimumReleaseAgeExclude: a@1\n",
      },
      lockfile: { content: "" },
    },
    NOW,
    {
      kind: "malformed",
      message: "malformed lockfile: root must be an object",
    },
  ],
  [
    {
      packageJson: { content: "{}" },
      workspace: {
        filename: "pnpm-workspace.yaml",
        content: "minimumReleaseAgeExclude: a@1\n",
      },
      lockfile: { content: LOCKFILE },
    },
    NOW,
    {
      kind: "malformed",
      message:
        'invalid value in minimumReleaseAgeExclude: use exact versions only: "a@1"',
    },
  ],
  // The keys differ as they are written, and are one number to YAML.
  [
    {
      packageJson: { content: "{}" },
      workspace: { filename: "pnpm-workspace.yaml", content: "1: a\n1.0: b\n" },
      lockfile: { content: LOCKFILE },
    },
    NOW,
    {
      kind: "malformed",
      message:
        "malformed manifest: Map keys must be unique at line 2, column 1:\n\n1: a\n1.0: b\n^\n",
    },
  ],
])("parseProject(%j, %p) is %p", (contents, now, want) => {
  expect(parseProject(contents, now)).toStrictEqual(want);
});
