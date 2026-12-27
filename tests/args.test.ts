import { describe, expect, it } from "bun:test";
import { DEFAULT_PACKAGE_JSON_PATH, parseArgs } from "../src/args.ts";

function* permutations(args: readonly string[]): Generator<string[]> {
  if (args.length === 0) {
    yield [];
    return;
  }
  for (const [index, arg] of args.entries()) {
    const others = args.filter((_, other) => other !== index);
    for (const rest of permutations(others)) {
      yield [arg, ...rest];
    }
  }
}

describe("parseArgs", () => {
  it("preserves command intent across flag aliases, order, and repetition", () => {
    const versions = [
      { flag: null, request: null },
      { flag: "-v", request: { kind: "version" } },
      { flag: "--version", request: { kind: "version" } },
    ] as const;
    const helpRequests = [
      { flag: null, request: null },
      { flag: "-h", request: { kind: "help" } },
      { flag: "--help", request: { kind: "help" } },
    ] as const;
    for (const version of versions) {
      for (const help of helpRequests) {
        for (const fix of [false, true]) {
          for (const path of [
            null,
            "path/to/package.json",
            "日本語 workspace/package.json",
            "",
          ]) {
            // Command priority is version, help, then audit; audit preserves the path verbatim.
            const expected = version.request ??
              help.request ?? {
                kind: "audit" as const,
                path: path ?? DEFAULT_PACKAGE_JSON_PATH,
                fix,
              };
            const flags = [
              version.flag,
              help.flag,
              fix ? "--fix" : null,
            ].filter((flag) => flag !== null);
            const args = path === null ? flags : [...flags, path];
            for (const ordered of permutations(args)) {
              expect(parseArgs(ordered)).toEqual(expected);
              const repeated = ordered.flatMap((arg) =>
                flags.includes(arg) ? [arg, arg] : [arg],
              );
              expect(parseArgs(repeated)).toEqual(expected);
            }
          }
        }
      }
    }
  });

  it("rejects a second path unless version or help is asked for, wherever the flags stand", () => {
    for (const paths of [
      ["a", "b"],
      ["a", "a"],
      ["", ""],
      ["a", "b", "日本語"],
    ]) {
      for (const [flag, kind] of [
        [null, "error"],
        ["--fix", "error"],
        ["-h", "help"],
        ["--version", "version"],
      ] as const) {
        const args = flag === null ? paths : [...paths, flag];
        for (const ordered of permutations(args)) {
          const result = parseArgs(ordered);
          expect(result.kind).toBe(kind);
          if (result.kind === "error") {
            expect(result.message).toBe(
              `expected at most one positional argument, got ${paths.length}`,
            );
          }
        }
      }
    }
  });

  it("rejects an unknown or misused flag whatever else is given, and names it", () => {
    for (const [bad, name] of [
      ["--unknown", "--unknown"],
      ["-x", "-x"],
      ["--fix=yes", "--fix"],
      ["--Help", "--Help"],
    ] as const) {
      for (const others of [
        [],
        ["a"],
        ["--fix"],
        ["-h", "a"],
        ["-v", "--fix"],
      ]) {
        for (const ordered of permutations([bad, ...others])) {
          expect(parseArgs(ordered)).toEqual({
            kind: "error",
            message: expect.stringContaining(name),
          });
        }
      }
    }
  });
});
