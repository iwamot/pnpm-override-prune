/**
 * pnpm's `minimumReleaseAge` policy, applied the way pnpm applies it when it
 * resolves a range: versions published after the cutoff are not candidates,
 * unless `minimumReleaseAgeExclude` names the package or the exact version.
 */

import { prerelease, valid as validVersion } from "semver";
import { compareVersions } from "./compare_logic.ts";
import type { Parsed } from "./parsed_logic.ts";
import type { PackageMetadata } from "./registry_logic.ts";
import type { VersionPool } from "./resolve_logic.ts";

export interface ReleaseAgeSettings {
  /** Minutes a version must have been published for. 0 disables the check. */
  readonly minimumReleaseAge: number;
  readonly minimumReleaseAgeExclude: readonly string[];
}

/** pnpm 11's built-in default: one day. */
export const DEFAULT_RELEASE_AGE_SETTINGS: ReleaseAgeSettings = {
  minimumReleaseAge: 1440,
  minimumReleaseAgeExclude: [],
};

export function invalidExclude(reason: string, pattern: string): Parsed<never> {
  return {
    kind: "malformed",
    message: `invalid value in minimumReleaseAgeExclude: ${reason}: "${pattern}"`,
  };
}

export interface ExcludeRule {
  readonly namePattern: RegExp;
  /** Empty means every version of the matched package. */
  readonly versions: readonly string[];
}

export interface ReleasePolicy {
  /** Versions published after this instant are not candidates. */
  readonly cutoff: Date | null;
  readonly exclude: readonly ExcludeRule[];
}

export function namePatternToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${escaped}$`);
}

/** The versions of a union such as "1.2.3 || 1.2.4"; null if one is none. */
export function exactVersionsOf(union: string): readonly string[] | null {
  const versions = union.split("||").map((raw) => validVersion(raw.trim()));
  const exact = versions.filter((version) => version !== null);
  return exact.length === versions.length ? exact : null;
}

/**
 * One `minimumReleaseAgeExclude` entry: a package name (with `*` wildcards),
 * or `name@1.2.3 || 1.2.4` naming exact versions of one package.
 */
export function parseExcludeRule(pattern: string): Parsed<ExcludeRule> {
  const at = pattern.indexOf("@", pattern.startsWith("@") ? 1 : 0);
  const name = at === -1 ? pattern : pattern.slice(0, at);
  if (at !== -1 && name.includes("*")) {
    return invalidExclude(
      "name patterns are not allowed with version unions",
      pattern,
    );
  }
  const versions = at === -1 ? [] : exactVersionsOf(pattern.slice(at + 1));
  return versions === null
    ? invalidExclude("use exact versions only", pattern)
    : {
        kind: "parsed",
        value: { namePattern: namePatternToRegExp(name), versions },
      };
}

/** The earliest moment a Date can hold. */
const EARLIEST_TIME = -8.64e15;

/** The moment that many minutes before now; null when the check is off. */
export function cutoffOf(minutes: number, now: Date): Date | null {
  return minutes > 0
    ? new Date(Math.max(now.getTime() - minutes * 60_000, EARLIEST_TIME))
    : null;
}

export function createReleasePolicy(
  settings: ReleaseAgeSettings,
  now: Date,
): Parsed<ReleasePolicy> {
  const exclude: ExcludeRule[] = [];
  for (const pattern of settings.minimumReleaseAgeExclude) {
    const rule = parseExcludeRule(pattern);
    if (rule.kind === "malformed") {
      return rule;
    }
    exclude.push(rule.value);
  }
  return {
    kind: "parsed",
    value: { cutoff: cutoffOf(settings.minimumReleaseAge, now), exclude },
  };
}

/** `true` when every version is exempt; otherwise the exempt versions. */
export function exemptVersions(
  policy: ReleasePolicy,
  name: string,
): true | readonly string[] {
  const rules = policy.exclude.filter((rule) => rule.namePattern.test(name));
  return rules.some((rule) => rule.versions.length === 0)
    ? true
    : rules.flatMap((rule) => rule.versions);
}

/**
 * Whether applying the policy to this package needs per-version publish
 * times that the abbreviated packument doesn't carry. `modified` is an upper
 * bound on every version's publish time, so a package untouched since the
 * cutoff has nothing to filter. Mirrors pnpm's own refetch rule.
 */
export function needsPublishTimes(
  meta: PackageMetadata,
  policy: ReleasePolicy,
  name: string,
): boolean {
  if (policy.cutoff === null || meta.publishedAt !== null) {
    return false;
  }
  if (exemptVersions(policy, name) === true) {
    return false;
  }
  return meta.modified === null || meta.modified > policy.cutoff;
}

/** Everything the registry publishes, as pnpm sees it without a policy. */
export function publishedPool(meta: PackageMetadata): VersionPool {
  const versions = Array.from(meta.versions.values());
  return {
    versions: Array.from(meta.versions.keys()),
    latest: meta.latest,
    deprecated: new Set(
      versions.filter((v) => v.deprecated).map((v) => v.version),
    ),
  };
}

export function isPrerelease(version: string): boolean {
  return prerelease(version) !== null;
}

/**
 * Where the `latest` tag lands once the policy hides its version: the highest
 * admitted version at or below it with the same prerelease-ness, preferring
 * a non-deprecated one. Mirrors how pnpm repoints dist-tags when filtering
 * a packument by publish date.
 */
export function repointLatest(
  pool: VersionPool,
  admitted: readonly string[],
): string | null {
  const latest = pool.latest;
  if (latest === null || admitted.includes(latest)) {
    return latest;
  }
  const eligible = admitted.filter(
    (v) =>
      compareVersions(v, latest) <= 0 &&
      isPrerelease(v) === isPrerelease(latest),
  );
  const preferred = eligible.filter((v) => !pool.deprecated.has(v));
  const choices = preferred.length > 0 ? preferred : eligible;
  return choices.toSorted((a, b) => compareVersions(b, a))[0] ?? null;
}

/** The versions the policy admits, as pnpm sees them after filtering. */
export function admittedPool(
  meta: PackageMetadata,
  policy: ReleasePolicy,
  name: string,
): VersionPool {
  const published = publishedPool(meta);
  const versions = eligibleVersions(meta, policy, name);
  if (versions.length === published.versions.length) {
    return published;
  }
  return {
    versions,
    latest: repointLatest(published, versions),
    deprecated: published.deprecated,
  };
}

/**
 * Versions the policy admits as resolution candidates. Without publish times
 * the check is skipped, as pnpm does by default for registries that omit the
 * `time` field.
 */
export function eligibleVersions(
  meta: PackageMetadata,
  policy: ReleasePolicy,
  name: string,
): readonly string[] {
  const all = Array.from(meta.versions.keys());
  const cutoff = policy.cutoff;
  const publishedAt = meta.publishedAt;
  if (cutoff === null || publishedAt === null) {
    return all;
  }
  const exempt = exemptVersions(policy, name);
  if (exempt === true) {
    return all;
  }
  return all.filter((version) => {
    if (exempt.includes(version)) {
      return true;
    }
    const time = publishedAt.get(version);
    return time !== undefined && time <= cutoff;
  });
}
