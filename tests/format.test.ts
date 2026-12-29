import { describe, expect, it } from "bun:test";
import type { Status } from "../src/analyze.ts";
import { parseArgs } from "../src/args.ts";
import {
  entryDisplay,
  entryWidth,
  entryWord,
  exitCodeFor,
  formatHelp,
  formatIgnoredCredential,
  formatLine,
  formatSectionHeader,
  formatSummary,
  formatVersion,
  SOURCE_ORDER,
  sectionsOf,
  summarize,
} from "../src/format.ts";
import type { Override, OverrideSource } from "../src/manifest.ts";
import type { AuditEntry } from "../src/pipeline.ts";

const PKG: (key: string, spec: string) => Override = (key, spec) => ({
  key,
  spec,
  source: "package.json:pnpm.overrides",
});

describe("entry display and width", () => {
  it("preserves each display and selects the widest entry independently of order and repetition", () => {
    // Explicit widths are ordered independently of the display implementation.
    const entries = [
      [PKG("a", ">=1.0.0"), "a >=1.0.0", 9],
      [PKG("b", ">=100.200.300"), "b >=100.200.300", 15],
      [PKG("longer-name", ">=1.0.0"), "longer-name >=1.0.0", 19],
      [PKG("@xmldom/xmldom", ">=0.9.10"), "@xmldom/xmldom >=0.9.10", 23],
    ] as const;
    for (const [entry, display] of entries) {
      expect(entryDisplay(entry)).toBe(display);
    }
    for (let mask = 0; mask < 2 ** entries.length; mask++) {
      const selected = entries.filter(
        (_, index) => (mask & (1 << index)) !== 0,
      );
      const expected = selected.at(-1)?.[2] ?? 0;
      const overrides = selected.map(([entry]) => entry);
      for (const ordered of [overrides, overrides.toReversed()]) {
        expect(entryWidth(ordered)).toBe(expected);
        expect(entryWidth([...ordered, ...ordered])).toBe(expected);
      }
    }
  });
});

describe("formatSectionHeader", () => {
  // pnpm 10 reads pnpm-workspace.yaml, pnpm.overrides and resolutions; pnpm 11
  // and 12 read pnpm-workspace.yaml only; aube reads all six locations.
  const notes = new Map<OverrideSource, string>([
    ["package.json:overrides", "Note: Only aube reads this location.\n"],
    [
      "package.json:pnpm.overrides",
      "Note: pnpm 11 and later do not read this location.\n",
    ],
    ["package.json:aube.overrides", "Note: Only aube reads this location.\n"],
    [
      "package.json:resolutions",
      "Note: pnpm 11 and later do not read this location.\n",
    ],
    ["pnpm-workspace.yaml", ""],
    ["aube-workspace.yaml", "Note: Only aube reads this location.\n"],
  ]);

  it("notes every source, and uses the count's singular or plural wording", () => {
    expect([...notes.keys()].sort()).toEqual([...SOURCE_ORDER].sort());
    const counts = [
      [0, "entries"],
      [1, "entry"],
      [2, "entries"],
      [3, "entries"],
    ] as const;
    for (const [source, note] of notes) {
      for (const [count, word] of counts) {
        expect(formatSectionHeader(source, count)).toBe(
          `=== ${source} (${count} ${word}) ===\n${note}`,
        );
      }
    }
  });
});

describe("formatIgnoredCredential", () => {
  it("names the ignored setting and the file to put it in, on one line", () => {
    for (const host of ["//npm.example.com/", "//r.example:8080/a/b/"]) {
      for (const setting of ["_authToken", "_auth"]) {
        const warning = formatIgnoredCredential(`${host}:${setting}`);
        expect(warning).toStartWith("warning: ");
        expect(warning).toContain(` ${host}:${setting} `);
        expect(warning).toContain("the user's .npmrc");
        expect(warning.indexOf("\n")).toBe(warning.length - 1);
      }
    }
  });
});

describe("formatLine", () => {
  it("preserves result text and aligns every status at each display width", () => {
    const labels = [
      ["prune", "[PRUNE]"],
      ["keep", "[KEEP] "],
      ["skip", "[SKIP] "],
      ["error", "[ERROR]"],
    ] as const;
    const columns = [
      [11, ""],
      [20, "         "],
    ] as const;
    for (const [status, label] of labels) {
      for (const [width, padding] of columns) {
        for (const value of ["1.5.0", "(unused)", "registry: 日本語"]) {
          const entry: AuditEntry = {
            override: PKG("foo", ">=1.0.0"),
            result: { status, value },
          };
          expect(formatLine(entry, width)).toBe(
            `${label} foo >=1.0.0${padding}  ${value}\n`,
          );
        }
      }
    }
  });
});

describe("audit outcome", () => {
  it("combines pruning and failure notices while giving errors exit-code priority", () => {
    const pruning = [
      [0, false, "No prunable entries found.\n", 0],
      [2, false, "Run with --fix to prune entries marked [PRUNE].\n", 1],
      [1, true, "Pruned 1 entry.\n", 0],
      [2, true, "Pruned 2 entries.\n", 0],
      [5, true, "Pruned 5 entries.\n", 0],
    ] as const;
    const failures = [
      [0, "", null],
      [1, "1 entry could not be evaluated.\n", 2],
      [2, "2 entries could not be evaluated.\n", 2],
      [3, "3 entries could not be evaluated.\n", 2],
    ] as const;
    for (const [prunableCount, fixed, notice, pruningExit] of pruning) {
      for (const [errorCount, failureNotice, errorExit] of failures) {
        const options = { prunableCount, fixed, errorCount };
        expect(formatSummary(options)).toBe(notice + failureNotice);
        expect(exitCodeFor(options)).toBe(errorExit ?? pruningExit);
      }
    }
  });
});

describe("sectionsOf", () => {
  it("puts every override in the one section of its source, in output order, and makes no empty section", () => {
    for (let mask = 0; mask < 2 ** SOURCE_ORDER.length; mask++) {
      const present = SOURCE_ORDER.filter(
        (_, index) => (mask & (1 << index)) !== 0,
      );
      // Interleaved, so that a section has to gather what is apart.
      const overrides = ["a", "b"].flatMap((key) =>
        present
          .toReversed()
          .map((source): Override => ({ key, spec: "1.0.0", source })),
      );
      const sections = sectionsOf(overrides);
      expect(sections.map(({ source }) => source)).toEqual(present);
      for (const { source, overrides: inSection } of sections) {
        expect(inSection).toEqual([
          { key: "a", spec: "1.0.0", source },
          { key: "b", spec: "1.0.0", source },
        ]);
      }
    }
  });
});

describe("summarize", () => {
  it("counts prunable and failed entries in any order, and is fixed only when asked to and something is prunable", () => {
    const entry = (status: Status): AuditEntry => ({
      override: PKG("foo", ">=1.0.0"),
      result: { status, value: "" },
    });
    for (const prunableCount of [0, 1, 3]) {
      for (const errorCount of [0, 1, 2]) {
        for (const others of [[], ["keep", "skip"]] as const) {
          const entries = [
            ...Array.from({ length: prunableCount }, () => entry("prune")),
            ...others.map(entry),
            ...Array.from({ length: errorCount }, () => entry("error")),
          ];
          for (const ordered of [entries, entries.toReversed()]) {
            expect(summarize(ordered, false)).toEqual({
              prunableCount,
              errorCount,
              fixed: false,
            });
            expect(summarize(ordered, true)).toEqual({
              prunableCount,
              errorCount,
              fixed: prunableCount !== 0,
            });
          }
        }
      }
    }
  });
});

describe("entryWord", () => {
  it("is singular for one alone", () => {
    for (let count = 0; count < 120; count++) {
      expect(entryWord(count)).toBe(count === 1 ? "entry" : "entries");
    }
  });
});

describe("formatVersion", () => {
  it("gives the version as the last word of its one line", () => {
    for (const version of ["0.0.0", "1.2.3", "10.0.0-beta.1"]) {
      const words = formatVersion(version).split(" ");
      expect(words).toEqual(["pnpm-override-prune", `${version}\n`]);
    }
  });
});

describe("formatHelp", () => {
  it("lists the options there are, and none that is refused", () => {
    const options = formatHelp().match(/(?<=\s)--?[a-z]+/g) ?? [];
    expect(options.toSorted()).toEqual(
      ["--fix", "--help", "--version", "-h", "-v"].toSorted(),
    );
    for (const option of options) {
      expect(parseArgs([option]).kind).not.toBe("error");
    }
  });
});
