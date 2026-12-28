import { describe, expect, it } from "bun:test";
import {
  computeNaturalResolutions,
  maxSatisfyingIn,
  nonDeprecatedPick,
  pickVersion,
  sameReleaseAs,
  type VersionPool,
} from "../src/resolve.ts";

function pool(
  versions: readonly string[],
  extra: { latest?: string; deprecated?: readonly string[] } = {},
): VersionPool {
  return {
    versions,
    latest: extra.latest ?? null,
    deprecated: new Set(extra.deprecated ?? []),
  };
}

describe("computeNaturalResolutions", () => {
  it("resolves every parent against admitted versions before falling back to published versions", () => {
    const versions = ["1.2.3", "1.5.9", "1.6.0", "2.0.0", "10.0.0"];
    // Membership in this finite version domain is independent of semver parsing.
    const requirements = [
      { spec: ">=1.2.3", members: [0, 1, 2, 3, 4] },
      { spec: "<2.0.0", members: [0, 1, 2] },
      { spec: "^1.2.3", members: [0, 1, 2] },
      { spec: "~1.5.0", members: [1] },
      { spec: "2.0.0", members: [3] },
      { spec: ">=20.0.0", members: [] },
      { spec: "not-a-spec", members: [] },
    ];
    expect(
      computeNaturalResolutions(
        [{ spec: ">=1.0.0", installed: null }],
        pool([]),
      ),
    ).toEqual([]);
    // Neither malformed versions nor prereleases satisfy these stable ranges.
    const irrelevant = ["not-a-version", "100.0.0-beta.1"];
    // Each published stable version is absent, fallback-only, or admitted.
    for (let inventory = 0; inventory < 3 ** versions.length; inventory++) {
      const availability = versions.map(
        (_, index) => Math.floor(inventory / 3 ** index) % 3,
      );
      const admitted = pool([
        ...versions.filter((_, index) => availability[index] === 2),
        ...irrelevant,
      ]);
      const published = pool([
        ...versions.filter((_, index) => availability[index] !== 0),
        ...irrelevant,
      ]);
      for (let mask = 0; mask < 2 ** requirements.length; mask++) {
        const parents = requirements.filter(
          (_, index) => (mask & (1 << index)) !== 0,
        );
        const expected = parents.flatMap(({ spec, members }) => {
          const rank =
            members.findLast((index) => availability[index] === 2) ??
            members.findLast((index) => availability[index] === 1);
          const version = rank === undefined ? undefined : versions[rank];
          return version === undefined
            ? []
            : [{ spec, installed: `${spec}!`, version }];
        });
        expect(
          computeNaturalResolutions(
            parents.map(({ spec }) => ({ spec, installed: `${spec}!` })),
            admitted,
            published,
          ),
        ).toEqual(expected);
      }
    }
  });
});

describe("pickVersion", () => {
  it("selects by latest tag, skipping deprecated picks, and semantic version rank", () => {
    const versions = [
      "1.0.0",
      "1.1.0",
      "2.0.0-beta.1",
      "2.0.0-beta.2",
      "2.0.0",
      "10.0.0",
    ];
    // The ranks that share a major.minor.patch with each rank, ascending.
    const releaseRanks = [[0], [1], [2, 3, 4], [2, 3, 4], [2, 3, 4], [5]];
    // Explicit membership keeps the oracle independent of semver parsing.
    const requirements = [
      { spec: "*", members: [0, 1, 4, 5], tagged: [0, 1, 2, 3, 4, 5] },
      { spec: "^1.0.0", members: [0, 1], tagged: [0, 1] },
      { spec: ">=2.0.0", members: [4, 5], tagged: [4, 5] },
      { spec: "~1.1.0", members: [1], tagged: [1] },
      { spec: ">=2.0.0-beta.1 <2.0.0", members: [2, 3], tagged: [2, 3] },
      { spec: "^20.0.0", members: [], tagged: [] },
    ];
    for (let inventory = 0; inventory < 2 ** versions.length; inventory++) {
      const present = versions.map(
        (_, rank) => (inventory & (1 << rank)) !== 0,
      );
      const offered = versions.filter((_, rank) => present[rank]);
      for (
        let deprecatedMask = 0;
        deprecatedMask < 2 ** versions.length;
        deprecatedMask++
      ) {
        const deprecated = versions.filter(
          (_, rank) => (deprecatedMask & (1 << rank)) !== 0,
        );
        for (let latestRank = -1; latestRank < versions.length; latestRank++) {
          if (latestRank !== -1 && !present[latestRank]) {
            continue;
          }
          const fresh = (rank: number): boolean =>
            present[rank] === true && (deprecatedMask & (1 << rank)) === 0;
          for (const { spec, members, tagged } of requirements) {
            // A tagged match is taken unless it is deprecated; a deprecated
            // pick gives way to the highest fresh match, and under `*` a
            // prerelease tag gives way to a fresh build of its own release
            // first. Descending semantic rank breaks ties.
            const descending = members.toReversed();
            const others = (pick: number): number[] =>
              descending.filter((rank) => rank !== pick && fresh(rank));
            let winner: number | undefined;
            if (tagged.includes(latestRank)) {
              const siblings =
                spec === "*" && !members.includes(latestRank)
                  ? (releaseRanks[latestRank] ?? [])
                      .filter((rank) => rank !== latestRank && fresh(rank))
                      .toReversed()
                  : [];
              winner = fresh(latestRank)
                ? latestRank
                : (siblings[0] ?? others(latestRank)[0] ?? latestRank);
            } else {
              const max = descending.find((rank) => present[rank]);
              winner =
                max === undefined || fresh(max) ? max : (others(max)[0] ?? max);
            }
            const expected =
              winner === undefined ? null : (versions[winner] ?? null);
            for (const order of [offered, offered.toReversed()]) {
              expect(
                pickVersion(spec, {
                  versions: order,
                  latest: versions[latestRank] ?? null,
                  deprecated: new Set(deprecated),
                }),
              ).toBe(expected);
            }
          }
        }
      }
    }
  });

  it("takes the latest tag as is, deprecated or not", () => {
    const versions = ["1.0.0", "2.0.0", "3.0.0"];
    for (const latest of versions) {
      for (const deprecated of [[], [latest], versions]) {
        expect(
          pickVersion("latest", pool(versions, { latest, deprecated })),
        ).toBe(latest);
      }
    }
    expect(pickVersion("latest", pool(versions))).toBeNull();
  });
});

const ORDERED = ["1.0.0", "1.1.0-rc.1", "1.1.0-rc.2", "1.1.0", "2.0.0"];

describe("maxSatisfyingIn", () => {
  it("is the last of those in order that the range allows, and no prerelease unasked", () => {
    const allowed: Record<string, readonly string[]> = {
      "*": ["1.0.0", "1.1.0", "2.0.0"],
      "^1.0.0": ["1.0.0", "1.1.0"],
      ">=1.1.0-rc.1 <1.1.0": ["1.1.0-rc.1", "1.1.0-rc.2"],
      "1.0.0 || 2.x": ["1.0.0", "2.0.0"],
      "3.x": [],
    };
    for (let picked = 0; picked < 2 ** ORDERED.length; picked++) {
      const versions = ORDERED.filter((_, nth) => (picked >> nth) & 1);
      for (const [spec, inside] of Object.entries(allowed)) {
        const best = versions.filter((v) => inside.includes(v)).at(-1) ?? null;
        expect(maxSatisfyingIn(versions, spec)).toBe(best);
        expect(maxSatisfyingIn(versions.toReversed(), spec)).toBe(best);
      }
    }
  });
});

describe("nonDeprecatedPick", () => {
  it("takes nothing in place of a sound pick, and only a sound version the range allows", () => {
    for (let picked = 0; picked < 2 ** ORDERED.length; picked++) {
      const deprecated = ORDERED.filter((_, nth) => (picked >> nth) & 1);
      const sound = ORDERED.filter((v) => !deprecated.includes(v));
      for (const spec of ["*", "^1.0.0", "2.x"]) {
        for (const pick of ORDERED) {
          const given = pool(ORDERED, { deprecated });
          const instead = nonDeprecatedPick(spec, given, pick);
          if (sound.includes(pick)) {
            expect(instead).toBeNull();
            continue;
          }
          // A prerelease gives way to one of the same release under `*`.
          const siblings = sound.filter(
            (v) => pick.includes("-") && v.startsWith("1.1.0"),
          );
          expect(instead).toBe(
            (spec === "*" ? siblings.at(-1) : undefined) ??
              maxSatisfyingIn(sound, spec),
          );
          expect(
            nonDeprecatedPick(spec, pool([pick], { deprecated }), pick),
          ).toBe(null);
        }
      }
    }
  });
});

describe("sameReleaseAs", () => {
  it("compares the three numbers and nothing after them", () => {
    const releases = ["1.0.0", "1.0.1", "1.1.0", "2.0.0", "10.0.0"];
    const ends = ["", "-rc.1", "-0", "+build"];
    for (const one of releases) {
      for (const other of releases) {
        for (const end of ends) {
          for (const otherEnd of ends) {
            expect(sameReleaseAs(`${one}${end}`, `${other}${otherEnd}`)).toBe(
              one === other,
            );
          }
        }
      }
    }
  });
});
