import { expect, test } from "bun:test";
import { decideRun, type RunDecision } from "../src/run_logic.ts";

test.each<[argv: readonly string[], version: string, want: RunDecision]>([
  [
    ["--version"],
    "1.2.3",
    {
      kind: "sync",
      exitCode: 0,
      stdout: "pnpm-override-prune 1.2.3\n",
      stderr: "",
    },
  ],
  [
    ["-h"],
    "1.2.3",
    {
      kind: "sync",
      exitCode: 0,
      stdout: `Usage: pnpm-override-prune [path] [options]

Detect prunable pnpm.overrides entries by checking the npm registry
against the local pnpm-lock.yaml / aube-lock.yaml.

Arguments:
  path           Path to package.json (default: ./package.json)

Options:
  --fix          Remove prunable entries in place
  -v, --version  Print the version and exit
  -h, --help     Print this help and exit
`,
      stderr: "",
    },
  ],
  [
    ["a", "b"],
    "1.2.3",
    {
      kind: "sync",
      exitCode: 2,
      stdout: "",
      stderr: "error: expected at most one positional argument, got 2\n",
    },
  ],
  [[], "1.2.3", { kind: "audit", path: "./package.json", fix: false }],
  [["--fix", "a"], "1.2.3", { kind: "audit", path: "a", fix: true }],
])("decideRun(%j, %j) is %j", (argv, version, want) => {
  expect(decideRun(argv, version)).toStrictEqual(want);
});
