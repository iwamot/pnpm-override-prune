import {
  compare,
  gt,
  Range,
  satisfies,
  subset,
  validRange,
  valid as validVersion,
} from "semver";
import { LATEST_TAG, type Resolution } from "./resolve.ts";

export type Status = "prune" | "keep" | "skip" | "error";

export interface Result {
  readonly status: Status;
  readonly value: string;
}

const PROTOCOL_PREFIXES: readonly string[] = [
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

/** Whether the tool can tell which versions a spec allows. */
export function isResolvableSpec(spec: string): boolean {
  return spec === LATEST_TAG || validRange(spec) !== null;
}

/**
 * The part of a range that limits it from above, as a range of its own, or
 * null when some alternative has no upper limit. "^2.1.0" gives "<3.0.0" and
 * "2.1.0" gives "<=2.1.0". The "-0" that semver puts on an expanded limit is
 * dropped, so that "<3.0.0" written by hand counts as the same limit.
 */
export function upperBoundOf(spec: string): string | null {
  const alternatives = new Range(spec).set.map((comparators) =>
    comparators.flatMap((c) => {
      if (c.operator === "<") {
        return [c.value.replace(/-0$/, "")];
      }
      if (c.operator === "<=") {
        return [c.value];
      }
      // An empty value is the comparator that matches anything.
      return c.operator === "" && c.value !== "" ? [`<=${c.value}`] : [];
    }),
  );
  return alternatives.some((limits) => limits.length === 0)
    ? null
    : alternatives.map((limits) => limits.join(" ")).join(" || ");
}

export function isNestedKey(key: string): boolean {
  // pnpm's nested form is "parent[@version]>child". The separator '>' is
  // followed by a package-name token, never by '=' (that's the '>='
  // comparator) or a digit/space (that's a '>X' comparator inside a range).
  let i = 0;
  while (i < key.length) {
    const idx = key.indexOf(">", i);
    if (idx === -1) {
      return false;
    }
    const next = key[idx + 1];
    if (
      next !== undefined &&
      (next === "=" || next === " " || (next >= "0" && next <= "9"))
    ) {
      i = idx + 1;
      continue;
    }
    return true;
  }
  return false;
}

export interface ParsedKey {
  readonly name: string;
  readonly selectorRaw: string | null;
}

/**
 * Split an override key into a bare package name and an optional selector
 * suffix. For "lodash@<4.17.21" returns { name: "lodash", selectorRaw: "<4.17.21" }.
 * For "@scope/pkg@^1.0.0" returns { name: "@scope/pkg", selectorRaw: "^1.0.0" }.
 * For "lodash" returns { name: "lodash", selectorRaw: null }.
 *
 * Scoped names start with "@", so we use lastIndexOf to find the selector
 * separator.
 */
export function parseKey(key: string): ParsedKey {
  const lastAt = key.lastIndexOf("@");
  if (lastAt <= 0) {
    return { name: key, selectorRaw: null };
  }
  return { name: key.slice(0, lastAt), selectorRaw: key.slice(lastAt + 1) };
}

export function hasProtocolPrefix(spec: string): boolean {
  return PROTOCOL_PREFIXES.some((prefix) => spec.startsWith(prefix));
}

/**
 * Whether a key names one package. pnpm also takes keys that stand for a kind
 * of dependency ("ms:prod") or for many packages ("minimat*", "**\/ms"), which
 * no package is named by.
 */
export function isPackageName(name: string): boolean {
  return /^(@[^@/:*\s]+\/)?[^@/:*\s]+$/.test(name);
}

export type SkipReason =
  | "nested-key"
  | "unsupported-key"
  | "unsupported-selector"
  | "protocol-spec"
  | "unsupported-spec";

export type Categorization =
  | {
      readonly kind: "target";
      readonly name: string;
      readonly selector: Range | null;
      readonly spec: string;
    }
  | { readonly kind: "skip"; readonly reason: SkipReason };

export function categorize(key: string, spec: string): Categorization {
  if (isNestedKey(key)) {
    return { kind: "skip", reason: "nested-key" };
  }
  const { name, selectorRaw } = parseKey(key);
  if (!isPackageName(name)) {
    return { kind: "skip", reason: "unsupported-key" };
  }
  let selector: Range | null = null;
  if (selectorRaw !== null) {
    try {
      selector = new Range(selectorRaw, { loose: false });
    } catch {
      return { kind: "skip", reason: "unsupported-selector" };
    }
  }
  if (hasProtocolPrefix(spec)) {
    return { kind: "skip", reason: "protocol-spec" };
  }
  if (spec === "" || !isResolvableSpec(spec)) {
    return { kind: "skip", reason: "unsupported-spec" };
  }
  return { kind: "target", name, selector, spec };
}

export function isWithin(spec: string, outer: string): boolean {
  const range = new Range(spec === LATEST_TAG ? "*" : spec).range;
  return subset(range, outer, { includePrerelease: true });
}

interface Demand {
  readonly isMetBy: (version: string) => boolean;
  /** Whether a consumer's spec can't stop meeting it as versions come out. */
  readonly isKeptBy: (spec: string) => boolean;
}

export function demandOf(spec: string, latest: string | null): Demand {
  if (spec === LATEST_TAG) {
    return {
      isMetBy: (version) => version === latest,
      isKeptBy: (consumer) =>
        consumer === LATEST_TAG || isWithin(`>=${latest}`, consumer),
    };
  }
  const upperBound = upperBoundOf(spec);
  return {
    isMetBy: (version) => satisfies(version, spec, { includePrerelease: true }),
    isKeptBy: (consumer) =>
      upperBound === null || isWithin(consumer, upperBound),
  };
}

/**
 * Judge an override by where each consumer lands without it. It is prunable
 * when every one of those versions meets the override's own spec and no
 * consumer's spec reaches past the override's upper bound: a bound nothing
 * else enforces is still doing its job, even if no published version crosses
 * it yet.
 */
export function classify(
  spec: string,
  resolutions: readonly Resolution[],
  latest: string | null,
): Result {
  const ascending = resolutions.toSorted((a, b) =>
    compare(a.version, b.version),
  );
  const lowest = ascending[0];
  if (lowest === undefined) {
    return { status: "prune", value: "(unused)" };
  }
  const demand = demandOf(spec, latest);
  const unmet = ascending.find((r) => !demand.isMetBy(r.version));
  if (unmet !== undefined) {
    return { status: "keep", value: unmet.version };
  }
  const loose = ascending.find((r) => !demand.isKeptBy(r.spec));
  if (loose !== undefined) {
    return {
      status: "keep",
      value: `${loose.version} (${loose.spec} may resolve outside the override later)`,
    };
  }
  const lowered = ascending.find(
    (r) =>
      r.installed !== null &&
      validVersion(r.installed) !== null &&
      gt(r.installed, r.version),
  );
  return {
    status: "prune",
    value:
      lowered === undefined
        ? lowest.version
        : `${lowered.installed} -> ${lowered.version} (downgrade)`,
  };
}
