import { expect, test } from "bun:test";
import {
  type GivenArgs,
  type ParsedArgs,
  parseArgs,
  readArgs,
} from "../src/args_logic.ts";
import type { Parsed } from "../src/parsed_logic.ts";

const UNKNOWN =
  "Unknown option '--unknown'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"--unknown\"";

test.each<[argv: readonly string[], want: Parsed<GivenArgs>]>([
  [
    [],
    {
      kind: "parsed",
      value: { version: false, help: false, fix: false, paths: [] },
    },
  ],
  [
    ["a", "--fix", "b"],
    {
      kind: "parsed",
      value: { version: false, help: false, fix: true, paths: ["a", "b"] },
    },
  ],
  [
    ["-v", "--help", "--help"],
    {
      kind: "parsed",
      value: { version: true, help: true, fix: false, paths: [] },
    },
  ],
  [
    ["-vh"],
    {
      kind: "parsed",
      value: { version: true, help: true, fix: false, paths: [] },
    },
  ],
  [
    ["--", "--fix", ""],
    {
      kind: "parsed",
      value: { version: false, help: false, fix: false, paths: ["--fix", ""] },
    },
  ],
  [["--unknown"], { kind: "malformed", message: UNKNOWN }],
  [
    ["--fix=yes"],
    { kind: "malformed", message: "Option '--fix' does not take an argument" },
  ],
])("readArgs(%j) is %j", (argv, want) => {
  expect(readArgs(argv)).toStrictEqual(want);
});

test.each<[argv: readonly string[], want: ParsedArgs]>([
  // The calls that the README and --help show.
  [[], { kind: "audit", path: "./package.json", fix: false }],
  [
    ["path/to/package.json"],
    { kind: "audit", path: "path/to/package.json", fix: false },
  ],
  [["--fix"], { kind: "audit", path: "./package.json", fix: true }],
  [["-v"], { kind: "version" }],
  [["--version"], { kind: "version" }],
  [["-h"], { kind: "help" }],
  [["--help"], { kind: "help" }],
  // A flag may stand on either side of the path.
  [["a b", "--fix"], { kind: "audit", path: "a b", fix: true }],
  [["--fix", "a b"], { kind: "audit", path: "a b", fix: true }],
  [["--", "--fix"], { kind: "audit", path: "--fix", fix: false }],
  [[""], { kind: "audit", path: "", fix: false }],
  // The version comes before the help, and both before anything to do.
  [["-h", "-v", "--fix", "a"], { kind: "version" }],
  [["--fix", "a", "b", "-h"], { kind: "help" }],
  [
    ["a", "b"],
    {
      kind: "error",
      message: "expected at most one positional argument, got 2",
    },
  ],
  [
    ["a", "--fix", "b", "c"],
    {
      kind: "error",
      message: "expected at most one positional argument, got 3",
    },
  ],
  // A wrong flag counts, whatever else is asked for.
  [["-v", "--unknown"], { kind: "error", message: UNKNOWN }],
])("parseArgs(%j) is %j", (argv, want) => {
  expect(parseArgs(argv)).toStrictEqual(want);
});
