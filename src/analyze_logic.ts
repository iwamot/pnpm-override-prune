import {
  type Comparator,
  Range,
  satisfies,
  subset,
  validRange,
  valid as validVersion,
} from "semver";
import { compareVersions } from "./compare_logic.ts";
import { errorText } from "./error-text_logic.ts";
import type { Parsed } from "./parsed_logic.ts";
import { LATEST_TAG, type Resolution } from "./resolve_logic.ts";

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
 * The upper limit that one part of a range sets, or null. The "-0" that semver
 * puts on an expanded limit is dropped, so that "<3.0.0" written by hand
 * counts as the same limit.
 */
export function upperLimitOf({ operator, value }: Comparator): string | null {
  if (operator === "<") {
    return value.replace(/-0$/, "");
  }
  if (operator === "<=") {
    return value;
  }
  // An empty value is the comparator that matches anything.
  return operator === "" && value !== "" ? `<=${value}` : null;
}

/**
 * The part of a range that limits it from above, as a range of its own, or
 * null when some alternative has no upper limit. "^2.1.0" gives "<3.0.0" and
 * "2.1.0" gives "<=2.1.0". A text that is no range sets no limit.
 */
export function upperBoundOf(spec: string): string | null {
  if (validRange(spec) === null) {
    return null;
  }
  const alternatives = new Range(spec).set.map((comparators) =>
    comparators
      .map(upperLimitOf)
      .filter((limit) => limit !== null)
      .join(" "),
  );
  return alternatives.includes("") ? null : alternatives.join(" || ");
}

export function isNestedKey(key: string): boolean {
  // pnpm's nested form is "parent[@version]>child". A '>' after a space, '|'
  // or '@' starts a comparator of a range; any other '>' separates the two.
  return /[^ |@]>/.test(key);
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

/** The range that a key limits its override to; null for a key without one. */
export function parseSelector(raw: string | null): Parsed<Range | null> {
  try {
    const value = raw === null ? null : new Range(raw, { loose: false });
    return { kind: "parsed", value };
  } catch (e) {
    return { kind: "malformed", message: errorText(e) };
  }
}

/** Why an override's spec cannot be judged, or null when it can. */
export function specSkipReason(spec: string): SkipReason | null {
  if (hasProtocolPrefix(spec)) {
    return "protocol-spec";
  }
  return spec === "" || !isResolvableSpec(spec) ? "unsupported-spec" : null;
}

export function categorize(key: string, spec: string): Categorization {
  if (isNestedKey(key)) {
    return { kind: "skip", reason: "nested-key" };
  }
  const { name, selectorRaw } = parseKey(key);
  if (!isPackageName(name)) {
    return { kind: "skip", reason: "unsupported-key" };
  }
  const selector = parseSelector(selectorRaw);
  if (selector.kind === "malformed") {
    return { kind: "skip", reason: "unsupported-selector" };
  }
  const reason = specSkipReason(spec);
  return reason === null
    ? { kind: "target", name, selector: selector.value, spec }
    : { kind: "skip", reason };
}

/** A text that is no range is within none, and none is within it. */
export function isWithin(spec: string, outer: string): boolean {
  const range = validRange(spec === LATEST_TAG ? "*" : spec);
  return (
    range !== null &&
    validRange(outer) !== null &&
    subset(range, outer, { includePrerelease: true })
  );
}

/** Whether a version is one that an override's spec asks for. */
export function isMetBy(
  spec: string,
  latest: string | null,
  version: string,
): boolean {
  return spec === LATEST_TAG
    ? version === latest
    : satisfies(version, spec, { includePrerelease: true });
}

/**
 * Whether a consumer's spec can't stop meeting an override's spec as versions
 * come out.
 */
export function isKeptBy(
  spec: string,
  latest: string | null,
  consumer: string,
): boolean {
  if (spec === LATEST_TAG) {
    return consumer === LATEST_TAG || isWithin(`>=${latest}`, consumer);
  }
  const upperBound = upperBoundOf(spec);
  return upperBound === null || isWithin(consumer, upperBound);
}

/**
 * Why an override is still needed: the lowest version it would not have
 * allowed, or else the lowest one from a spec that may leave it later. Null
 * when no consumer gives a reason. The consumers come in ascending order.
 */
export function reasonToKeep(
  spec: string,
  ascending: readonly Resolution[],
  latest: string | null,
): string | null {
  const unmet = ascending.find((r) => !isMetBy(spec, latest, r.version));
  if (unmet !== undefined) {
    return unmet.version;
  }
  const loose = ascending.find((r) => !isKeptBy(spec, latest, r.spec));
  return loose === undefined
    ? null
    : `${loose.version} (${loose.spec} may resolve outside the override later)`;
}

/** Whether a consumer gets a lower version than the installed one. */
export function isLowered({ installed, version }: Resolution): boolean {
  return (
    installed !== null &&
    validVersion(installed) !== null &&
    compareVersions(installed, version) > 0
  );
}

/**
 * What is said of an override that can go: the lowest version that is
 * downgraded, or else the lowest version. The consumers come in ascending
 * order.
 */
export function prunedValue(ascending: readonly Resolution[]): string {
  const lowered = ascending.find(isLowered);
  return lowered === undefined
    ? (ascending[0]?.version ?? "(unused)")
    : `${lowered.installed} -> ${lowered.version} (downgrade)`;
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
    compareVersions(a.version, b.version),
  );
  const reason = reasonToKeep(spec, ascending, latest);
  return reason === null
    ? { status: "prune", value: prunedValue(ascending) }
    : { status: "keep", value: reason };
}
