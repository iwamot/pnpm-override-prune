import { maxSatisfying, parse as parseVersion, satisfies } from "semver";
import { compareVersions } from "./compare_logic.ts";

/** The one dist-tag the tool resolves. */
export const LATEST_TAG = "latest";

/** The versions a spec may resolve to, with what pnpm's picker reads. */
export interface VersionPool {
  readonly versions: readonly string[];
  /** The `latest` dist-tag, or null when it points outside the pool. */
  readonly latest: string | null;
  readonly deprecated: ReadonlySet<string>;
}

export function maxSatisfyingIn(
  versions: readonly string[],
  spec: string,
): string | null {
  return maxSatisfying(versions, spec, { includePrerelease: false });
}

/**
 * The version pnpm resolves a range to, given the versions on offer: the
 * `latest` tag when it satisfies the range, otherwise the highest satisfying
 * version. Either pick gives way to a non-deprecated version the range also
 * allows when it is deprecated itself. Mirrors pnpm's
 * `pickVersionByVersionRange` from 11.28.13 and 12.23.0, which skip a
 * deprecated `latest` as well; earlier pnpm and aube keep it, and land on a
 * version at least as high as this one, so an entry this reads as prunable is
 * prunable for them too. The tag itself as a spec is taken as is, deprecated
 * or not.
 */
export function pickVersion(spec: string, pool: VersionPool): string | null {
  const latest = pool.latest;
  if (spec === LATEST_TAG) {
    return latest;
  }
  if (latest !== null && (spec === "*" || satisfies(latest, spec))) {
    return nonDeprecatedPick(spec, pool, latest) ?? latest;
  }
  const max = maxSatisfyingIn(pool.versions, spec);
  if (max === null) {
    return null;
  }
  return nonDeprecatedPick(spec, pool, max) ?? max;
}

/**
 * The version pnpm takes instead of a deprecated pick: the highest
 * non-deprecated one the range allows. A `latest` that is a prerelease
 * satisfies `*` only because the tag says so, so a sibling build of the same
 * release is tried first. Null when the pick is not deprecated or nothing
 * else qualifies.
 */
export function nonDeprecatedPick(
  spec: string,
  pool: VersionPool,
  picked: string,
): string | null {
  if (!pool.deprecated.has(picked) || pool.versions.length <= 1) {
    return null;
  }
  const fresh = pool.versions.filter(
    (v) => v !== picked && !pool.deprecated.has(v),
  );
  if (spec === "*" && !satisfies(picked, spec)) {
    const sameRelease = fresh
      .filter((v) => sameReleaseAs(v, picked))
      .sort(compareVersions)
      .at(-1);
    if (sameRelease !== undefined) {
      return sameRelease;
    }
  }
  return maxSatisfyingIn(fresh, spec);
}

export function sameReleaseAs(a: string, b: string): boolean {
  const one = parseVersion(a);
  const other = parseVersion(b);
  return (
    one !== null &&
    other !== null &&
    one.major === other.major &&
    one.minor === other.minor &&
    one.patch === other.patch
  );
}

/** A spec some consumer of the package declares. */
export interface Requirement {
  readonly spec: string;
  /** What the lockfile installs for that consumer; null when not recorded. */
  readonly installed: string | null;
}

export interface Resolution extends Requirement {
  readonly version: string;
}

/**
 * For each importer/parent requirement, compute the version its spec would
 * resolve to on its own, i.e. where that consumer would land if the override
 * were removed. pnpm doesn't always hoist to a single version; when specs
 * disagree, multiple versions get installed.
 *
 * `candidates` holds the versions the release-age policy admits; `fallback`
 * holds every published version. A spec no candidate satisfies resolves
 * from the fallback, as pnpm does outside strict mode.
 *
 * Specs that no version satisfies are left out (treated as inert
 * constraints).
 */
export function computeNaturalResolutions(
  requirements: readonly Requirement[],
  candidates: VersionPool,
  fallback: VersionPool,
): readonly Resolution[] {
  return requirements.flatMap((requirement) => {
    const version =
      pickVersion(requirement.spec, candidates) ??
      pickVersion(requirement.spec, fallback);
    return version === null ? [] : [{ ...requirement, version }];
  });
}
