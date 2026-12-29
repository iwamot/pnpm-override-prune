import { describe, expect, it } from "bun:test";
import { gt, Range, satisfies } from "semver";
import {
  categorize,
  classify,
  demandOf,
  hasProtocolPrefix,
  isNestedKey,
  isPackageName,
  isResolvableSpec,
  isWithin,
  parseKey,
  upperBoundOf,
} from "../src/analyze.ts";
import type { Resolution } from "../src/resolve.ts";

describe("isResolvableSpec", () => {
  const comparators = [
    ">=1.2.3",
    "^1.2.3",
    "~1.2.3",
    "1.2.3",
    "=1.2.3",
    "v1.2.3",
    "<2.0.0",
    "1.2.3 - 1.5.0",
    "1.x",
    "3.x",
    "*",
  ];
  const others = [
    "next",
    "not-a-version",
    "user/repo",
    "-",
    "$foo",
    "catalog:",
    "workspace:*",
    "npm:foo@^1.0.0",
    "git+https://example.com/foo.git",
  ];

  it("accepts latest and every union of ranges, and nothing that has another part", () => {
    expect(isResolvableSpec("latest")).toBe(true);
    for (const left of comparators) {
      expect(isResolvableSpec(left)).toBe(true);
      for (const right of comparators) {
        expect(isResolvableSpec(`${left} || ${right}`)).toBe(true);
      }
      for (const other of [...others, "latest"]) {
        expect(isResolvableSpec(`${left} || ${other}`)).toBe(false);
        expect(isResolvableSpec(`${other} || ${left}`)).toBe(false);
      }
    }
    for (const other of others) {
      expect(isResolvableSpec(other)).toBe(false);
    }
  });

  it("accepts intersections of simple comparators", () => {
    const simple = comparators.filter((spec) => !spec.includes(" "));
    for (const left of simple) {
      for (const right of simple) {
        expect(isResolvableSpec(`${left} ${right}`)).toBe(true);
      }
    }
  });
});

describe("upperBoundOf", () => {
  const comparators = [
    "^2.1.0",
    "~2.1.0",
    "^0.2.3",
    "^1.0.0",
    "2.x",
    "2.1.0",
    "<3.0.0",
    "<=2.5.0",
    "<=2.5.0-0",
    "<2.4.0",
    ">=2.1.0",
    ">2.1.0",
    ">=3.0.0",
    "*",
  ];
  // Every limit above has a version right below it, on it, and right above it.
  const versions = [
    "0.0.0",
    "0.2.3",
    "0.2.999",
    "0.3.0",
    "1.0.0",
    "1.999.999",
    "2.0.0",
    "2.1.0",
    "2.1.1",
    "2.1.999",
    "2.2.0",
    "2.3.999",
    "2.4.0",
    "2.4.999",
    "2.5.0-0",
    "2.5.0",
    "2.5.1",
    "2.999.999",
    "3.0.0",
    "999.999.999",
  ];
  const admits = (range: string, version: string) =>
    satisfies(version, range, { includePrerelease: true });

  it("admits exactly the versions that do not lie above everything the range allows", () => {
    for (const left of comparators) {
      for (const right of comparators) {
        for (const spec of [left, `${left} ${right}`, `${left} || ${right}`]) {
          const highest = versions.findLastIndex((v) => admits(spec, v));
          if (highest === -1) {
            continue;
          }
          const bound = upperBoundOf(spec);
          if (highest === versions.length - 1) {
            expect(bound).toBeNull();
            continue;
          }
          expect(bound).not.toBeNull();
          expect(versions.filter((v) => admits(bound ?? "", v))).toEqual(
            versions.slice(0, highest + 1),
          );
        }
      }
    }
  });

  it("gives the same text for a limit that semver expands and the limit written by hand", () => {
    const limits = [
      ["^2.1.0", "<3.0.0"],
      ["2.x", "<3.0.0"],
      ["~2.1.0", "<2.2.0"],
      ["^0.2.3", "<0.3.0"],
      ["2.1.0", "<=2.1.0"],
    ] as const;
    for (const [left, leftLimit] of limits) {
      expect(upperBoundOf(left)).toBe(leftLimit);
      expect(upperBoundOf(leftLimit)).toBe(leftLimit);
      for (const [right, rightLimit] of limits) {
        expect(upperBoundOf(`${left} || ${right}`)).toBe(
          `${leftLimit} || ${rightLimit}`,
        );
      }
    }
  });
});

describe("override key structure", () => {
  it("round-trips flat keys and distinguishes nested keys from range comparators", () => {
    expect(parseKey("")).toEqual({ name: "", selectorRaw: null });
    expect(isNestedKey("")).toBe(false);
    const names = ["foo", "with-dash", "@scope/pkg", "7zip-bin", "@7/2"];
    const selectors = [
      null,
      "*",
      "^1.0.0",
      ">=4.0.0 <=4.17.22",
      "> 4.0.0",
      "1.0.0",
      ">=1.0.0 || > 2.0.0",
      "<1.0.0||>2.0.0",
      ">v2.0.0",
      ...Array.from({ length: 10 }, (_, major) => `>${major}.0.0`),
    ];
    for (const name of names) {
      for (const selectorRaw of selectors) {
        const key = selectorRaw === null ? name : `${name}@${selectorRaw}`;
        expect(parseKey(key)).toEqual({ name, selectorRaw });
        expect(isNestedKey(key)).toBe(false);
        const children = names.flatMap((child) => [
          child,
          ` ${child}`,
          `${child}@>=5.0.0`,
          `${child}@<1.0.0||>5.0.0`,
        ]);
        // Nothing after the last ">" is a malformed nested key, not a flat one.
        for (const child of [...children, ""]) {
          expect(isNestedKey(`${key}>${child}`)).toBe(true);
        }
      }
    }
  });
});

describe("isPackageName", () => {
  it("takes the name of one package, scoped or not, and nothing else", () => {
    const parts = ["ms", "with-dash", "a.b", "a_b", "3d", "UPPER"];
    for (const part of parts) {
      for (const name of [part, ...parts.map((scope) => `@${scope}/${part}`)]) {
        expect(isPackageName(name)).toBe(true);
        for (const other of [
          `${name}:prod`,
          `${name}:peer`,
          `${name}*`,
          `**/${name}`,
          `${name}/${part}`,
          `${name}@`,
          ` ${name}`,
        ]) {
          expect(isPackageName(other)).toBe(false);
        }
      }
    }
    for (const name of ["", "*", "@", "@/ms", "@scope/", "@scope"]) {
      expect(isPackageName(name)).toBe(false);
    }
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
      ["foo:prod", "unsupported-key"],
      ["foo:prod@1.0.0", "unsupported-key"],
      ["foo*", "unsupported-key"],
      ["@scope/*@^1.0.0", "unsupported-key"],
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

  it("prunes when nothing depends on the package, whatever the override asks", () => {
    for (const spec of ["^1.0.0", ">=2.0.0", "1.0.0", "<1.0.0", "latest"]) {
      for (const latest of [null, "1.0.0", "3.0.0"]) {
        expect(classify(spec, [], latest)).toEqual({
          status: "prune",
          value: "(unused)",
        });
      }
    }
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

  it("names the lowest offending version, or the lowest downgrade when every consumer stays inside", () => {
    // Consumers by ascending version.
    const consumers = [
      ["~2.0.0", "2.0.9"],
      ["2.1.0", "2.1.0"],
      ["~2.1.0", "2.1.9"],
      ["^2.0.0", "2.5.0"],
      [">=2.0.0 <3.0.0", "2.5.1"],
      [">=2.0.0", "2.5.2"],
      [">=2.1.0", "3.0.0"],
      ["latest", "3.0.0"],
      ["^3.0.0", "3.0.0"],
    ] as const;
    // For each override with `latest` at 3.0.0: the consumers whose version it
    // rejects, then those it accepts now but whose spec reaches past it.
    const overrides = [
      ["^2.1.0", ["~2.0.0", ">=2.1.0", "latest", "^3.0.0"], [">=2.0.0"]],
      [">=2.1.0", ["~2.0.0"], []],
      ["<3.0.0", [">=2.1.0", "latest", "^3.0.0"], [">=2.0.0"]],
      [
        "2.1.0",
        consumers.map(([spec]) => spec).filter((spec) => spec !== "2.1.0"),
        [],
      ],
      [
        "^3.0.0",
        ["~2.0.0", "2.1.0", "~2.1.0", "^2.0.0", ">=2.0.0 <3.0.0", ">=2.0.0"],
        [">=2.1.0", "latest"],
      ],
      [
        "latest",
        ["~2.0.0", "2.1.0", "~2.1.0", "^2.0.0", ">=2.0.0 <3.0.0", ">=2.0.0"],
        ["^3.0.0"],
      ],
    ] as const;
    // What the lockfile installs, and whether it is above every version here.
    const installations = [
      [null, false],
      ["1.0.0", false],
      ["2.0.9", false],
      ["link:../foo", false],
      ["9.0.0", true],
    ] as const;
    for (const [override, rejected, loose] of overrides) {
      const isIn = (specs: readonly string[], r: Resolution) =>
        specs.includes(r.spec);
      for (const [i, first] of consumers.entries()) {
        for (const second of consumers.slice(i)) {
          for (const [installedFirst, lowersFirst] of installations) {
            for (const [installedSecond, lowersSecond] of installations) {
              const low = at(first[0], first[1], installedFirst);
              const high = at(second[0], second[1], installedSecond);
              if (low.version === high.version && first !== second) {
                continue;
              }
              const pair = [low, high];
              const unmet = pair.find((r) => isIn(rejected, r));
              const reaching = pair.find((r) => isIn(loose, r));
              const lowered = lowersFirst ? low : lowersSecond ? high : null;
              const expected =
                unmet !== undefined
                  ? { status: "keep" as const, value: unmet.version }
                  : reaching !== undefined
                    ? {
                        status: "keep" as const,
                        value: `${reaching.version} (${reaching.spec} may resolve outside the override later)`,
                      }
                    : {
                        status: "prune" as const,
                        value:
                          lowered === null
                            ? low.version
                            : `9.0.0 -> ${lowered.version} (downgrade)`,
                      };
              for (const ordered of [pair, pair.toReversed()]) {
                const given = structuredClone(ordered);
                expect(classify(override, given, "3.0.0")).toEqual(expected);
                expect(given).toEqual(ordered);
              }
            }
          }
        }
      }
    }
  });

  it("keeps an override whose version is taken but whose consumer may move on", () => {
    // Exact overrides, and consumers that resolve to that same version today.
    for (const version of ["2.1.0", "0.2.3", "10.0.0"]) {
      for (const spec of [`^${version}`, `~${version}`, `>=${version}`, "*"]) {
        expect(classify(version, [at(spec, version)], null)).toEqual({
          status: "keep",
          value: `${version} (${spec} may resolve outside the override later)`,
        });
      }
      expect(classify(version, [at(version, version)], null)).toEqual({
        status: "prune",
        value: version,
      });
    }
  });
});

// Every limit the ranges below have lies inside these versions.
const MAJORS = [0, 1, 2, 3, 4];
const RELEASES = MAJORS.flatMap((major) =>
  [0, 1, 2, 3].flatMap((minor) =>
    [0, 1, 2].map((patch) => `${major}.${minor}.${patch}`),
  ),
);
const RANGES = [
  "*",
  "1.x",
  "^1.2.0",
  "~1.2.0",
  "1.2.0",
  ">=1.0.0",
  ">1.2.0",
  "<2.0.0",
  "<=2.0.0",
  ">=1.0.0 <3.0.0",
];
const allows = (range: string, version: string) =>
  satisfies(version, range, { includePrerelease: true });

describe("isWithin", () => {
  it("holds exactly when the outer range allows all that the spec does", () => {
    const versions = MAJORS.flatMap((major) => [
      `${major}.0.0-beta.1`,
      ...RELEASES.filter((v) => v.startsWith(`${major}.`)),
    ]);
    for (const outer of RANGES) {
      for (const spec of [...RANGES, "~1.2.0 || 3.x", "1.x || 2.x"]) {
        // As semver writes a range out, "1.x" starts at 1.0.0 itself.
        const inside = versions
          .filter((v) => allows(new Range(spec).range, v))
          .every((v) => allows(outer, v));
        expect([spec, outer, isWithin(spec, outer)]).toEqual([
          spec,
          outer,
          inside,
        ]);
      }
      // The tag can move to any version.
      expect(isWithin("latest", outer)).toBe(outer === "*");
    }
  });
});

describe("demandOf", () => {
  it("asks for the versions of a range and for consumers that never pass all of them", () => {
    for (const spec of RANGES) {
      const demand = demandOf(spec, "1.2.0");
      const allowed = RELEASES.filter((v) => allows(spec, v));
      for (const version of RELEASES) {
        expect(demand.isMetBy(version)).toBe(allowed.includes(version));
      }
      for (const consumer of [...RANGES, "0.x || 3.x"]) {
        const passes = RELEASES.some(
          (v) => allows(consumer, v) && allowed.every((a) => gt(v, a)),
        );
        expect([spec, consumer, demand.isKeptBy(consumer)]).toEqual([
          spec,
          consumer,
          !passes,
        ]);
      }
      expect(demand.isKeptBy("latest")).toBe(demand.isKeptBy("*"));
    }
  });

  it("asks for the tagged version alone, and for consumers that follow the tag up", () => {
    for (const latest of RELEASES.slice(0, -1)) {
      const demand = demandOf("latest", latest);
      expect(RELEASES.filter(demand.isMetBy)).toEqual([latest]);
      expect(demand.isKeptBy("latest")).toBe(true);
      for (const consumer of RANGES) {
        const follows = RELEASES.filter((v) => !gt(latest, v)).every((v) =>
          allows(consumer, v),
        );
        expect(demand.isKeptBy(consumer)).toBe(follows);
      }
    }
    expect(RELEASES.filter(demandOf("latest", null).isMetBy)).toEqual([]);
  });
});
