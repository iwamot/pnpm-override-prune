import { describe, expect, it } from "bun:test";
import type { PackageMetadata } from "../src/registry.ts";
import {
  admittedPool,
  createReleasePolicy,
  DEFAULT_RELEASE_AGE_SETTINGS,
  eligibleVersions,
  exemptVersions,
  InvalidReleaseAgeExcludeError,
  isPrerelease,
  namePatternToRegExp,
  needsPublishTimes,
  parseExcludeRule,
  publishedPool,
  type ReleasePolicy,
  repointLatest,
} from "../src/release-age.ts";

const NOW = new Date("2026-09-22T12:00:00Z");

function policy(
  minimumReleaseAge: number,
  minimumReleaseAgeExclude: readonly string[] = [],
): ReleasePolicy {
  return createReleasePolicy(
    { minimumReleaseAge, minimumReleaseAgeExclude },
    NOW,
  );
}

function meta(args: {
  versions: readonly string[];
  latest?: string;
  deprecated?: readonly string[];
  modified?: string;
  publishedAt?: Record<string, string>;
}): PackageMetadata {
  return {
    name: "pkg",
    versions: new Map(
      args.versions.map((v) => [
        v,
        {
          version: v,
          dependencies: new Map(),
          deprecated: (args.deprecated ?? []).includes(v),
        },
      ]),
    ),
    latest: args.latest ?? null,
    modified: args.modified === undefined ? null : new Date(args.modified),
    publishedAt:
      args.publishedAt === undefined
        ? null
        : new Map(
            Object.entries(args.publishedAt).map(([v, t]) => [v, new Date(t)]),
          ),
  };
}

describe("createReleasePolicy", () => {
  it("puts the cutoff the given number of minutes before now, a day by default, and none at zero", () => {
    for (const [minimumReleaseAge, cutoff] of [
      [DEFAULT_RELEASE_AGE_SETTINGS.minimumReleaseAge, "2026-09-21T12:00:00Z"],
      [1, "2026-09-22T11:59:00Z"],
      [0.5, "2026-09-22T11:59:30Z"],
      [60, "2026-09-22T11:00:00Z"],
      [10080, "2026-09-15T12:00:00Z"],
      [0, null],
    ] as const) {
      expect(policy(minimumReleaseAge).cutoff).toEqual(
        cutoff === null ? null : new Date(cutoff),
      );
    }
  });

  it("rejects a union with anything but exact versions, and one on a name pattern", () => {
    const unions = [
      ["1.0.0", true],
      [" 1.0.0 ", true],
      ["1.0.0 || 2.0.0-rc.1", true],
      ["^5", false],
      ["1.0.0 || ^5", false],
      ["^5 || 1.0.0", false],
      ["1.x", false],
      ["latest", false],
      ["", false],
      ["1.0.0 ||", false],
    ] as const;
    for (const name of ["webpack", "@myorg/pkg", "@myorg/*", "web*", "*"]) {
      for (const [union, exact] of unions) {
        const pattern = `${name}@${union}`;
        for (const patterns of [[pattern], ["other", pattern]]) {
          for (const minimumReleaseAge of [0, 1440]) {
            const create = () => policy(minimumReleaseAge, patterns);
            if (name.includes("*")) {
              expect(create).toThrow(
                new InvalidReleaseAgeExcludeError(
                  `name patterns are not allowed with version unions: "${pattern}"`,
                ),
              );
            } else if (exact) {
              expect(create).not.toThrow();
            } else {
              expect(create).toThrow(
                new InvalidReleaseAgeExcludeError(
                  `use exact versions only: "${pattern}"`,
                ),
              );
            }
          }
        }
      }
    }
  });
});

describe("eligibleVersions", () => {
  it("keeps exactly the dated versions old enough at any policy duration and time origin", () => {
    const versions = ["1.0.0", "1.1.0", "1.2.0", "1.3.0"];
    for (const now of [new Date(0), NOW]) {
      for (const minimumReleaseAge of [1, 60, 1440, 10080]) {
        const cutoff = now.getTime() - minimumReleaseAge * 60_000;
        const publishedAt = Object.fromEntries(
          [-1, 0, 1].map(
            (offset, index) =>
              [
                `1.${index}.0`,
                new Date(cutoff + offset).toISOString(),
              ] as const,
          ),
        );
        const dated = meta({ versions, publishedAt });
        const settings = { minimumReleaseAge, minimumReleaseAgeExclude: [] };
        const active = createReleasePolicy(settings, now);
        expect(eligibleVersions(dated, active, "pkg")).toEqual(
          versions.slice(0, 2),
        );
        expect(eligibleVersions(meta({ versions }), active, "pkg")).toEqual(
          versions,
        );
        const disabled = createReleasePolicy(
          { ...settings, minimumReleaseAge: 0 },
          now,
        );
        expect(eligibleVersions(dated, disabled, "pkg")).toEqual(versions);
      }
    }
  });

  it("admits the union of matching exclusions regardless of rule order or repetition", () => {
    const versions = ["1.0.0", "1.1.0", "1.2.0"];
    const rules = [
      { pattern: "pkg", names: ["pkg"], versions },
      { pattern: "p*", names: ["pkg", "pkg-extra", "p.g"], versions },
      { pattern: "@myorg/*", names: ["@myorg/pkg"], versions },
      { pattern: "p.g", names: ["p.g"], versions },
      {
        pattern: "pkg@1.2.0 || 1.1.0 || 0.9.0",
        names: ["pkg"],
        versions: ["1.2.0", "1.1.0", "0.9.0"],
      },
      { pattern: "pkg@1.0.0", names: ["pkg"], versions: ["1.0.0"] },
      {
        pattern: "@myorg/pkg@1.1.0",
        names: ["@myorg/pkg"],
        versions: ["1.1.0"],
      },
    ];
    const names = [
      "pkg",
      "pkg-extra",
      "p.g",
      "@myorg/pkg",
      "@other/pkg",
      "other",
      "x-pkg",
    ];
    for (let mask = 0; mask < 2 ** rules.length; mask++) {
      const selected = rules.filter((_, index) => (mask & (1 << index)) !== 0);
      for (const mature of [[], ["1.0.0"]]) {
        const metadata = meta({
          versions,
          publishedAt: Object.fromEntries(
            versions.map(
              (version) =>
                [
                  version,
                  mature.includes(version)
                    ? "2026-09-01T00:00:00Z"
                    : "2026-09-22T11:00:00Z",
                ] as const,
            ),
          ),
        });
        for (const ordered of [
          selected,
          selected.toReversed().concat(selected),
        ]) {
          const active = policy(
            1440,
            ordered.map(({ pattern }) => pattern),
          );
          for (const name of names) {
            // The finite membership table defines exemptions without regex or semver calls.
            const admitted = new Set([
              ...mature,
              ...selected
                .filter((rule) => rule.names.includes(name))
                .flatMap((rule) => rule.versions),
            ]);
            expect(eligibleVersions(metadata, active, name)).toEqual(
              versions.filter((version) => admitted.has(version)),
            );
          }
        }
      }
    }
  });
});

describe("needsPublishTimes", () => {
  it("fetches dates only when the policy needs information that local metadata cannot provide", () => {
    const exemptions = [
      { exclude: [], wholePackage: false },
      { exclude: ["pkg"], wholePackage: true },
      { exclude: ["p*"], wholePackage: true },
      { exclude: ["other"], wholePackage: false },
      { exclude: ["pkg@1.0.0"], wholePackage: false },
    ];
    for (const now of [new Date(0), NOW]) {
      for (const minimumReleaseAge of [0, 1, 60, 1440]) {
        const cutoff = now.getTime() - minimumReleaseAge * 60_000;
        for (const offset of [null, -1, 0, 1]) {
          for (const dated of [false, true]) {
            const metadata = meta({
              versions: ["1.0.0"],
              ...(offset === null
                ? {}
                : { modified: new Date(cutoff + offset).toISOString() }),
              ...(dated ? { publishedAt: {} } : {}),
            });
            for (const { exclude, wholePackage } of exemptions) {
              const active = createReleasePolicy(
                { minimumReleaseAge, minimumReleaseAgeExclude: exclude },
                now,
              );
              const recentOrUnknown = offset === null || offset === 1;
              expect(needsPublishTimes(metadata, active, "pkg")).toBe(
                minimumReleaseAge !== 0 &&
                  !dated &&
                  !wholePackage &&
                  recentOrUnknown,
              );
            }
          }
        }
      }
    }
  });
});

describe("version pools", () => {
  it("preserves published metadata and repoints admitted latest within its release stage and ceiling", () => {
    // This order and release-stage membership define the model without semver calls.
    const versions = [
      "1.0.0",
      "1.1.0-beta.1",
      "1.1.0-beta.2",
      "2.0.0",
      "10.0.0",
      "20.0.0",
    ];
    const prereleases = new Set(["1.1.0-beta.1", "1.1.0-beta.2"]);
    const active = policy(1440);
    for (let matureMask = 0; matureMask < 2 ** versions.length; matureMask++) {
      const mature = versions.filter(
        (_, index) => (matureMask & (1 << index)) !== 0,
      );
      const publishedAt = Object.fromEntries(
        versions.map(
          (version) =>
            [
              version,
              mature.includes(version)
                ? "2026-09-21T12:00:00Z"
                : "2026-09-22T11:00:00Z",
            ] as const,
        ),
      );
      for (
        let deprecatedMask = 0;
        deprecatedMask < 2 ** versions.length;
        deprecatedMask++
      ) {
        const deprecated = versions.filter(
          (_, index) => (deprecatedMask & (1 << index)) !== 0,
        );
        for (const latest of [null, ...versions]) {
          const predecessors =
            latest === null
              ? []
              : versions
                  .slice(0, versions.indexOf(latest) + 1)
                  .filter(
                    (version) =>
                      mature.includes(version) &&
                      prereleases.has(version) === prereleases.has(latest),
                  );
          const preferred = predecessors.filter(
            (version) => !deprecated.includes(version),
          );
          const expectedLatest =
            latest !== null && mature.includes(latest)
              ? latest
              : (preferred.at(-1) ?? predecessors.at(-1) ?? null);
          for (const ordered of [versions, [...versions].reverse()]) {
            const metadata = meta({
              versions: ordered,
              ...(latest === null ? {} : { latest }),
              deprecated,
              publishedAt,
            });
            expect(publishedPool(metadata)).toEqual({
              versions: ordered,
              latest,
              deprecated: new Set(deprecated),
            });
            expect(admittedPool(metadata, active, "pkg")).toEqual({
              versions: ordered.filter((version) => mature.includes(version)),
              latest: expectedLatest,
              deprecated: new Set(deprecated),
            });
          }
        }
      }
    }
  });
});

/** Whether a pattern matches, tried one character at a time. */
function matches(pattern: string, name: string): boolean {
  if (pattern === "") {
    return name === "";
  }
  if (pattern.startsWith("*")) {
    return (
      matches(pattern.slice(1), name) ||
      (name !== "" && matches(pattern, name.slice(1)))
    );
  }
  return pattern[0] === name[0] && matches(pattern.slice(1), name.slice(1));
}

const NAMES = ["a", "ab", "a.b", "axb", "@s/a", "@s/ab", "b", "a+", "aa", ""];
const PATTERNS = ["*", "a", "a*", "*b", "a.b", "@s/*", "a+", "*a*", "@*/a", ""];

describe("InvalidReleaseAgeExcludeError", () => {
  it("names the setting and tells what is wrong with it", () => {
    for (const message of ["", 'use exact versions only: "a@^1"']) {
      const error = new InvalidReleaseAgeExcludeError(message);
      expect(error.message).toBe(
        `invalid value in minimumReleaseAgeExclude: ${message}`,
      );
      expect(error.name).toBe("InvalidReleaseAgeExcludeError");
    }
  });
});

describe("namePatternToRegExp", () => {
  it("lets a star stand for anything and every other character for itself", () => {
    for (const pattern of PATTERNS) {
      const regExp = namePatternToRegExp(pattern);
      for (const name of NAMES) {
        expect([pattern, name, regExp.test(name)]).toEqual([
          pattern,
          name,
          matches(pattern, name),
        ]);
      }
    }
  });
});

describe("parseExcludeRule", () => {
  it("splits a name from its exact versions, and takes one alone as a pattern", () => {
    const unions: readonly (readonly [string, readonly string[]])[] = [
      ["1.2.3", ["1.2.3"]],
      ["1.2.3||2.0.0-rc.1", ["1.2.3", "2.0.0-rc.1"]],
      [" 1.2.3 || v2.0.0 ", ["1.2.3", "2.0.0"]],
    ];
    for (const name of ["a", "a.b", "@s/a"]) {
      for (const [union, versions] of unions) {
        const rule = parseExcludeRule(`${name}@${union}`);
        expect(rule.versions).toEqual(versions);
        expect(NAMES.filter((n) => rule.namePattern.test(n))).toEqual([name]);
      }
      for (const wrong of ["", "^1.0.0", "1.x", "1.2.3 ||", "latest"]) {
        expect(() => parseExcludeRule(`${name}@${wrong}`)).toThrow(
          InvalidReleaseAgeExcludeError,
        );
      }
      expect(() => parseExcludeRule(`${name}*@1.2.3`)).toThrow(
        InvalidReleaseAgeExcludeError,
      );
    }
    for (const pattern of PATTERNS) {
      const rule = parseExcludeRule(pattern);
      expect(rule.versions).toEqual([]);
      for (const name of NAMES) {
        expect(rule.namePattern.test(name)).toBe(matches(pattern, name));
      }
    }
  });
});

describe("exemptVersions", () => {
  it("gathers what every matching rule exempts, all versions at once if one does", () => {
    const rules = ["a", "a*", "a@1.0.0", "a@2.0.0 || 3.0.0", "b", "b@4.0.0"];
    for (let picked = 0; picked < 2 ** rules.length; picked++) {
      const kept = rules.filter((_, nth) => (picked >> nth) & 1);
      const exempt = exemptVersions(policy(60, kept), "a");
      if (kept.includes("a") || kept.includes("a*")) {
        expect(exempt).toBe(true);
        continue;
      }
      expect(exempt).toEqual([
        ...(kept.includes("a@1.0.0") ? ["1.0.0"] : []),
        ...(kept.includes("a@2.0.0 || 3.0.0") ? ["2.0.0", "3.0.0"] : []),
      ]);
    }
  });
});

describe("isPrerelease", () => {
  it("is told by what follows a hyphen before any build", () => {
    for (const release of ["0.0.1", "1.0.0", "10.20.30"]) {
      for (const build of ["", "+build", "+a-b"]) {
        expect(isPrerelease(`${release}${build}`)).toBe(false);
        for (const stage of ["0", "beta", "rc.1", "a-b"]) {
          expect(isPrerelease(`${release}-${stage}${build}`)).toBe(true);
        }
      }
    }
  });
});

describe("repointLatest", () => {
  it("moves to the highest admitted version below it of its own stage, a sound one first", () => {
    const versions = ["1.0.0", "1.1.0-rc.1", "1.1.0", "2.0.0-rc.1", "2.0.0"];
    for (let picked = 0; picked < 2 ** versions.length; picked++) {
      const admitted = versions.filter((_, nth) => (picked >> nth) & 1);
      for (const latest of versions) {
        for (const deprecated of [[], ["1.0.0"], ["1.1.0"], versions]) {
          const pool = { versions, latest, deprecated: new Set(deprecated) };
          const landed = repointLatest(pool, admitted);

          expect(repointLatest(pool, admitted.toReversed())).toBe(landed);
          if (admitted.includes(latest)) {
            expect(landed).toBe(latest);
            continue;
          }
          const below = versions
            .slice(0, versions.indexOf(latest))
            .filter(
              (v) =>
                admitted.includes(v) &&
                v.includes("-") === latest.includes("-"),
            );
          const sound = below.filter((v) => !deprecated.includes(v));
          expect(landed).toBe(sound.at(-1) ?? below.at(-1) ?? null);
        }
      }
      const untagged = {
        versions,
        latest: null,
        deprecated: new Set<string>(),
      };
      expect(repointLatest(untagged, admitted)).toBeNull();
    }
  });
});
