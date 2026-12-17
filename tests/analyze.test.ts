import { describe, expect, it } from "bun:test";
import {
  categorize,
  classify,
  hasProtocolPrefix,
  isNestedKey,
  isResolvableSpec,
  parseKey,
  upperBoundOf,
} from "../src/analyze.ts";
import type { Resolution } from "../src/resolve.ts";

describe("isResolvableSpec", () => {
  it("accepts semver ranges, exact versions, and latest, and nothing else", () => {
    for (const spec of [
      ">=1.2.3",
      "^1.2.3",
      "~1.2.3",
      "1.2.3",
      "=1.2.3",
      "v1.2.3",
      "<2.0.0",
      ">=1.2.3 <2.0.0",
      "1.2.3 - 1.5.0",
      "1.x || 3.x",
      "*",
      "latest",
    ]) {
      expect(isResolvableSpec(spec)).toBe(true);
    }
    for (const spec of [
      "next",
      "not-a-version",
      "user/repo",
      "-",
      "$foo",
      "catalog:",
      "workspace:*",
      "npm:foo@^1.0.0",
      "git+https://example.com/foo.git",
    ]) {
      expect(isResolvableSpec(spec)).toBe(false);
    }
  });
});

describe("upperBoundOf", () => {
  it("keeps what limits a range from above and reports null when an alternative has no limit", () => {
    const bounds = [
      ["^2.1.0", "<3.0.0"],
      ["~2.1.0", "<2.2.0"],
      ["^0.2.3", "<0.3.0"],
      ["2.x", "<3.0.0"],
      ["2.1.0", "<=2.1.0"],
      ["<3.0.0", "<3.0.0"],
      ["<=2.5.0", "<=2.5.0"],
      ["<=2.5.0-0", "<=2.5.0-0"],
      [">=2.1.0 <3.0.0", "<3.0.0"],
      ["^2.1.0 <2.4.0", "<3.0.0 <2.4.0"],
      ["^1.0.0 || 2.1.0", "<2.0.0 || <=2.1.0"],
      [">=2.1.0", null],
      [">2.1.0", null],
      ["^1.0.0 || >=3.0.0", null],
      ["*", null],
    ] as const;
    for (const [spec, bound] of bounds) {
      expect(upperBoundOf(spec)).toBe(bound);
    }
  });
});

describe("override key structure", () => {
  it("round-trips flat keys and distinguishes nested keys from range comparators", () => {
    const names = ["foo", "with-dash", "@scope/pkg"];
    const selectors = [
      null,
      "^1.0.0",
      ">=4.0.0 <=4.17.22",
      "> 4.0.0",
      "1.0.0",
      ">=1.0.0 || > 2.0.0",
      ...Array.from({ length: 10 }, (_, major) => `>${major}.0.0`),
    ];
    for (const name of names) {
      for (const selectorRaw of selectors) {
        const key = selectorRaw === null ? name : `${name}@${selectorRaw}`;
        expect(parseKey(key)).toEqual({ name, selectorRaw });
        expect(isNestedKey(key)).toBe(false);
        for (const child of names) {
          expect(isNestedKey(`${key}>${child}`)).toBe(true);
        }
      }
    }
  });

  it("treats an empty key as flat with no selector", () => {
    expect(parseKey("")).toEqual({ name: "", selectorRaw: null });
    expect(isNestedKey("")).toBe(false);
  });

  it("treats trailing '>' as nested (malformed)", () => {
    expect(isNestedKey("foo>")).toBe(true);
  });
});

describe("hasProtocolPrefix", () => {
  it("recognizes complete protocol prefixes independently of payload and rejects misplaced or incomplete prefixes", () => {
    const protocols = [
      "catalog:",
      "workspace:",
      "file:",
      "link:",
      "portal:",
      "npm:",
      "github:",
      "git:",
      "git+",
      "http:",
      "https:",
    ];
    for (const prefix of protocols) {
      for (const payload of [
        "",
        "*",
        "default",
        "./local",
        "@scope/pkg@^1.0.0",
        "https://example.com/pkg.tgz",
      ]) {
        expect(hasProtocolPrefix(prefix + payload)).toBe(true);
        expect(hasProtocolPrefix(`x-${prefix}${payload}`)).toBe(false);
        expect(hasProtocolPrefix(prefix.slice(0, -1) + payload)).toBe(false);
      }
    }
    for (const spec of ["", "1.0.0", ">=1.0.0", "^1.0.0"]) {
      expect(hasProtocolPrefix(spec)).toBe(false);
    }
  });
});

describe("categorize", () => {
  it("preserves package names, selectors, and specs in every target combination", () => {
    const selectors = [
      [null, null],
      ["<4.17.21", "<4.17.21"],
      ["^1.0.0", ">=1.0.0 <2.0.0-0"],
      [">=4.0.0 <=4.17.22", ">=4.0.0 <=4.17.22"],
      ["> 2.0.0", ">2.0.0"],
      ["1.0.0 || >=3.0.0", "1.0.0||>=3.0.0"],
    ] as const;
    for (const name of ["foo", "lodash", "@azure/core-rest-pipeline"]) {
      for (const [raw, range] of selectors) {
        const key = raw === null ? name : `${name}@${raw}`;
        for (const spec of [
          ">=1.0.0",
          ">1.14.0",
          ">=4.17.23",
          ">=1.0.0 || >2.0.0",
          "^1.0.0",
          "1.0.0",
          "latest",
        ]) {
          const result = categorize(key, spec);
          expect(result.kind).toBe("target");
          if (result.kind === "target") {
            expect({
              ...result,
              selector: result.selector?.range ?? null,
            }).toEqual({
              kind: "target",
              name,
              selector: range,
              spec,
            });
          }
        }
      }
    }
  });

  it("prioritizes key restrictions over spec restrictions for every combination", () => {
    const keys = [
      ["foo", null],
      ["@scope/pkg", null],
      ["lodash@<4.17.21", null],
      ["foo>bar", "nested-key"],
      ["foo>bar@1.0.0", "nested-key"],
      ["foo>bar@latest", "nested-key"],
      ["foo@latest", "unsupported-selector"],
      ["foo@my-fork", "unsupported-selector"],
    ] as const;
    const specs = [
      [">=1.0.0", null],
      [">2.0.0", null],
      ["catalog:default", "protocol-spec"],
      ["workspace:*", "protocol-spec"],
      ["npm:@scope/pkg@^1.0.0", "protocol-spec"],
      ["1.0.0", null],
      ["^1.0.0", null],
      ["~2.0.0", null],
      [">=1.0.0 <2.0.0", null],
      ["latest", null],
      ["", "unsupported-spec"],
      ["next", "unsupported-spec"],
      ["not-a-version", "unsupported-spec"],
    ] as const;
    for (const [key, keyReason] of keys) {
      for (const [spec, specReason] of specs) {
        const reason = keyReason ?? specReason;
        const result = categorize(key, spec);
        if (reason === null) {
          expect(result.kind).toBe("target");
        } else {
          expect(result).toEqual({ kind: "skip", reason });
        }
      }
    }
  });
});

describe("classify", () => {
  const at = (
    spec: string,
    version: string,
    installed: string | null = null,
  ): Resolution => ({ spec, version, installed });

  it("prunes when nothing depends on the package", () => {
    expect(classify("^1.0.0", [], "1.0.0")).toEqual({
      status: "prune",
      value: "(unused)",
    });
  });

  it("prunes exactly the versions above a floor, including equality for >=", () => {
    const orderedVersions = [
      "0.0.0",
      "1.0.0-alpha.2",
      "1.0.0-alpha.10",
      "1.0.0-beta.1",
      "1.0.0",
      "1.0.2",
      "1.0.10",
      "1.2.0",
      "1.10.0",
      "2.0.0",
      "10.0.0",
    ];
    for (const [floorIndex, floor] of orderedVersions.entries()) {
      for (const [resolvedIndex, resolved] of orderedVersions.entries()) {
        for (const inclusive of [false, true]) {
          const spec = `${inclusive ? ">=" : ">"}${floor}`;
          const prunable = inclusive
            ? resolvedIndex >= floorIndex
            : resolvedIndex > floorIndex;
          expect(classify(spec, [at("*", resolved)], null)).toEqual({
            status: prunable ? "prune" : "keep",
            value: resolved,
          });
        }
      }
    }
  });

  it("judges each consumer's version and the reach of its spec", () => {
    const later = (spec: string) =>
      `(${spec} may resolve outside the override later)`;
    const cases = [
      // Every consumer stays inside the override.
      ["^2.1.0", [at("^2.0.0", "2.5.0")], "prune", "2.5.0"],
      ["^2.3.0", [at("^2.1.0", "2.5.0")], "prune", "2.5.0"],
      ["2.1.0", [at("2.1.0", "2.1.0")], "prune", "2.1.0"],
      ["<3.0.0", [at(">=2.0.0 <3.0.0", "2.5.0")], "prune", "2.5.0"],
      ["latest", [at("latest", "3.0.0")], "prune", "3.0.0"],
      ["latest", [at(">=2.0.0", "3.0.0")], "prune", "3.0.0"],
      // A version is outside already.
      ["^2.1.0", [at("~2.0.0", "2.0.9")], "keep", "2.0.9"],
      ["^2.1.0", [at(">=2.0.0", "3.0.0")], "keep", "3.0.0"],
      [
        "^2.1.0",
        [at("^2.0.0", "2.5.0"), at("^3.0.0", "3.0.0")],
        "keep",
        "3.0.0",
      ],
      ["latest", [at("^2.0.0", "2.5.0")], "keep", "2.5.0"],
      // Only a later version would be outside.
      ["^2.1.0", [at(">=2.0.0", "2.5.0")], "keep", `2.5.0 ${later(">=2.0.0")}`],
      ["2.1.0", [at("^2.0.0", "2.1.0")], "keep", `2.1.0 ${later("^2.0.0")}`],
      ["^3.0.0", [at("latest", "3.0.0")], "keep", `3.0.0 ${later("latest")}`],
      ["latest", [at("^3.0.0", "3.0.0")], "keep", `3.0.0 ${later("^3.0.0")}`],
    ] as const;
    for (const [spec, resolutions, status, value] of cases) {
      for (const ordered of [resolutions, resolutions.toReversed()]) {
        expect(classify(spec, ordered, "3.0.0")).toEqual({ status, value });
      }
    }
  });

  it("reports a downgrade only when a pruned entry lowers a consumer's installed version", () => {
    const cases = [
      [
        "^2.1.0",
        [at("~2.1.0", "2.1.9", "2.5.0")],
        "2.5.0 -> 2.1.9 (downgrade)",
      ],
      [
        ">=2.1.0",
        [at("^2.1.0", "2.5.0", "3.0.0")],
        "3.0.0 -> 2.5.0 (downgrade)",
      ],
      [
        ">=2.1.0",
        [at("~2.1.0", "2.1.9", "2.1.9"), at("^2.1.0", "2.5.0", "3.0.0")],
        "3.0.0 -> 2.5.0 (downgrade)",
      ],
      ["^2.1.0", [at("^2.1.0", "2.5.0", "2.5.0")], "2.5.0"],
      ["^2.1.0", [at("^2.1.0", "2.5.0", "2.4.0")], "2.5.0"],
      ["^2.1.0", [at("^2.1.0", "2.5.0", null)], "2.5.0"],
      ["^2.1.0", [at("^2.1.0", "2.5.0", "link:../foo")], "2.5.0"],
    ] as const;
    for (const [spec, resolutions, value] of cases) {
      expect(classify(spec, resolutions, null)).toEqual({
        status: "prune",
        value,
      });
    }
    expect(classify("^2.1.0", [at("~2.0.0", "2.0.9", "2.5.0")], null)).toEqual({
      status: "keep",
      value: "2.0.9",
    });
  });
});
