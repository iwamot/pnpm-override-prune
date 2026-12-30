import {
  intersects,
  type Range,
  validRange,
  valid as validVersion,
} from "semver";
import {
  categorize,
  classify,
  isResolvableSpec,
  type Result,
  type SkipReason,
} from "./analyze_logic.ts";
import {
  type Lockfile,
  type ParentRequirement,
  parseSnapshotKey,
  type SnapshotKey,
} from "./lockfile_logic.ts";
import type { Override, WorkspaceDirectDeps } from "./manifest_logic.ts";
import type { PackageMetadata } from "./registry_logic.ts";
import {
  admittedPool,
  needsPublishTimes,
  publishedPool,
  type ReleasePolicy,
} from "./release-age_logic.ts";
import {
  computeNaturalResolutions,
  LATEST_TAG,
  pickVersion,
  type Requirement,
} from "./resolve_logic.ts";

export interface AuditEntry {
  readonly override: Override;
  readonly result: Result;
}

const SKIP_VALUES: Readonly<Record<SkipReason, string>> = {
  "nested-key": "(nested key)",
  "unsupported-key": "(unsupported key)",
  "unsupported-selector": "(unsupported selector)",
  "protocol-spec": "(protocol spec)",
  "unsupported-spec": "(unsupported spec)",
};

export function skipReasonToValue(reason: SkipReason): string {
  return SKIP_VALUES[reason];
}

/**
 * Registry metadata keyed by package name. A package the registry doesn't
 * know is absent; a package whose fetch failed for any other reason maps to
 * `null`, so the failure can't pass for "no constraint".
 */
export type RegistryData = ReadonlyMap<string, PackageMetadata | null>;

export type FetchOutcome =
  | { readonly kind: "found"; readonly metadata: PackageMetadata }
  /** The registry has no package by that name (HTTP 404). */
  | { readonly kind: "missing" }
  /** Anything else: network error, non-404 status, malformed metadata. */
  | { readonly kind: "failed"; readonly message: string };

export function registryDataOf(
  outcomes: Iterable<readonly [name: string, outcome: FetchOutcome]>,
): RegistryData {
  const data = new Map<string, PackageMetadata | null>();
  for (const [name, outcome] of outcomes) {
    if (outcome.kind !== "missing") {
      data.set(name, outcome.kind === "found" ? outcome.metadata : null);
    }
  }
  return data;
}

/**
 * Whether a package, fetched in the abbreviated form, has to be fetched in full
 * too. Override targets are the packages whose versions get dated by the
 * release-age policy, so they alone may need it.
 */
export function needsFull(
  outcome: FetchOutcome,
  name: string,
  targets: ReadonlySet<string>,
  releasePolicy: ReleasePolicy,
): boolean {
  return (
    outcome.kind === "found" &&
    targets.has(name) &&
    needsPublishTimes(outcome.metadata, releasePolicy, name)
  );
}

export interface GatheredSpecs {
  /** What constrains the target without the override applied. */
  readonly requirements: readonly Requirement[];
  /**
   * Specs that are neither a semver range nor `latest` (`catalog:`,
   * `workspace:`, a git URL, another dist-tag, ...). They do constrain the
   * target, but the tool cannot tell which version they resolve to, so the
   * natural resolution is unknowable.
   */
  readonly unresolvableSpecs: readonly string[];
  /**
   * Parents that constrain the target by a spec the tool cannot read, as the
   * lockfile records only the version it was resolved to. Besides parents from
   * elsewhere than the registry, these are the ones that the registry does not
   * show, by name or by version (a private package looks so without access),
   * and the ones whose metadata does not list the target:
   * `packageExtensions` or a `.pnpmfile` added it.
   */
  readonly unreadableParents: readonly string[];
}

/**
 * Where a parent's specs can be read: in the registry's metadata, in the
 * `package.json` of a workspace package (pnpm gives an injected one a snapshot
 * of its own), or nowhere, for a parent from git, a tarball or a directory.
 */
export type ParentSource = "registry" | "workspace" | "unreadable";

export function parentSourceOf(
  parent: SnapshotKey,
  importerPaths: readonly string[],
): ParentSource {
  if (validVersion(parent.version) !== null) {
    return "registry";
  }
  return importerPaths.some((path) => parent.version === `file:${path}`)
    ? "workspace"
    : "unreadable";
}

/** What the workspace packages ask for themselves. */
export function directRequirements(
  target: string,
  lockfile: Lockfile,
  workspaceDirectDeps: WorkspaceDirectDeps,
): readonly Requirement[] {
  return (workspaceDirectDeps.get(target) ?? []).map(
    ({ spec, importerKey }) => ({
      spec,
      installed:
        lockfile.importerVersions.get(importerKey)?.get(target) ?? null,
    }),
  );
}

export type ParentConstraint =
  | { readonly kind: "spec"; readonly requirement: Requirement }
  | { readonly kind: "unreadable"; readonly name: string };

/**
 * How one parent constrains the target. Null for a workspace package, whose
 * own `package.json` is read, and for a key that names no package.
 */
export function parentConstraint(
  target: string,
  parent: ParentRequirement,
  importerPaths: readonly string[],
  registryData: RegistryData,
): ParentConstraint | null {
  const parsed = parseSnapshotKey(parent.parentKey);
  const source = parsed && parentSourceOf(parsed, importerPaths);
  if (parsed === null || source === "workspace") {
    return null;
  }
  const listed =
    source === "registry"
      ? registryData
          .get(parsed.name)
          ?.versions.get(parsed.version)
          ?.dependencies.get(target)
      : undefined;
  const spec = listed ?? (parent.isAnyVersionPeer ? "*" : undefined);
  return spec === undefined
    ? { kind: "unreadable", name: parsed.name }
    : {
        kind: "spec",
        requirement: { spec, installed: parent.resolvedVersion },
      };
}

export function gatherSpecsForTarget(
  target: string,
  lockfile: Lockfile,
  workspaceDirectDeps: WorkspaceDirectDeps,
  registryData: RegistryData,
): GatheredSpecs {
  const constraints = (lockfile.transitiveParents.get(target) ?? [])
    .map((parent) =>
      parentConstraint(target, parent, lockfile.importerPaths, registryData),
    )
    .filter((constraint) => constraint !== null);
  const all = [
    ...directRequirements(target, lockfile, workspaceDirectDeps),
    ...constraints.flatMap((c) => (c.kind === "spec" ? [c.requirement] : [])),
  ];
  const unreadable = constraints.flatMap((c) =>
    c.kind === "unreadable" ? [c.name] : [],
  );
  return {
    requirements: all.filter(({ spec }) => isResolvableSpec(spec)),
    unresolvableSpecs: all
      .map(({ spec }) => spec)
      .filter((spec) => !isResolvableSpec(spec)),
    unreadableParents: Array.from(new Set(unreadable)),
  };
}

export function protocolOf(spec: string): string {
  const colon = spec.indexOf(":");
  return colon === -1 ? spec : spec.slice(0, colon + 1);
}

/** The package an override pins, or null when the entry is skipped. */
export function targetOf(override: Override): string | null {
  const cat = categorize(override.key, override.spec);
  return cat.kind === "target" ? cat.name : null;
}

/** The packages that the entries which are not skipped pin. */
export function targetsOf(overrides: readonly Override[]): ReadonlySet<string> {
  return new Set(overrides.map(targetOf).filter((target) => target !== null));
}

/**
 * Why no verdict can be given for want of a range. Such a spec still
 * constrains the target, but its range is not visible here. Any verdict
 * computed from the remaining specs would describe a different tree, so it is
 * left for human review.
 */
export function unknownRange({
  unresolvableSpecs,
  unreadableParents,
}: GatheredSpecs): string | null {
  if (unresolvableSpecs.length > 0) {
    const protocols = Array.from(new Set(unresolvableSpecs.map(protocolOf)));
    return `(constrained by ${protocols.join(", ")} spec)`;
  }
  return unreadableParents.length > 0
    ? `(constrained by ${unreadableParents.join(", ")}, range unknown)`
    : null;
}

/**
 * The requirements that an override applies to. pnpm fires a versioned-key
 * override on parents whose requested spec intersects the selector range (see
 * pnpm/pnpm#6904). For the others the override is inert, as it is for
 * `latest`, which is no range.
 */
export function selectedBy(
  selector: Range | null,
  requirements: readonly Requirement[],
): readonly Requirement[] {
  return selector === null
    ? requirements
    : requirements.filter(
        ({ spec }) => validRange(spec) !== null && intersects(spec, selector),
      );
}

/** Judge a spec by the versions that the requirements resolve to without it. */
export function judgeSpec(
  spec: string,
  requirements: readonly Requirement[],
  metadata: PackageMetadata,
  releasePolicy: ReleasePolicy,
): Result {
  const published = publishedPool(metadata);
  const admitted = admittedPool(metadata, releasePolicy, metadata.name);
  return classify(
    spec,
    computeNaturalResolutions(requirements, admitted, published),
    pickVersion(LATEST_TAG, admitted) ?? pickVersion(LATEST_TAG, published),
  );
}

export function evaluateOverride(
  override: Override,
  lockfile: Lockfile,
  workspaceDirectDeps: WorkspaceDirectDeps,
  registryData: RegistryData,
  releasePolicy: ReleasePolicy,
): Result {
  const cat = categorize(override.key, override.spec);
  if (cat.kind === "skip") {
    return { status: "skip", value: skipReasonToValue(cat.reason) };
  }
  const { name, selector, spec } = cat;
  // A verdict computed without a parent's constraints would describe a
  // different tree, so a fetch failure is an error rather than a guess.
  const failed = packagesForTarget(name, lockfile).filter(
    (needed) => registryData.get(needed) === null,
  );
  if (failed.length > 0) {
    return { status: "error", value: `(fetch failed: ${failed.join(", ")})` };
  }
  const gathered = gatherSpecsForTarget(
    name,
    lockfile,
    workspaceDirectDeps,
    registryData,
  );
  const unknown = unknownRange(gathered);
  if (unknown !== null) {
    return { status: "skip", value: unknown };
  }
  if (gathered.requirements.length === 0) {
    return { status: "prune", value: "(unused)" };
  }
  const requirements = selectedBy(selector, gathered.requirements);
  if (requirements.length === 0) {
    return { status: "prune", value: "(selector miss)" };
  }
  const metadata = registryData.get(name) ?? null;
  return metadata === null
    ? { status: "error", value: "(registry miss)" }
    : judgeSpec(spec, requirements, metadata, releasePolicy);
}

/**
 * An entry that the file uses elsewhere through a YAML anchor is left to its
 * author: to remove it would change or break the other place.
 */
export function leaveShared(override: Override, result: Result): Result {
  return result.status === "prune" && override.anchor !== undefined
    ? {
        status: "skip",
        value: `${result.value}, but shared through the YAML anchor &${override.anchor}`,
      }
    : result;
}

/** The target and its parents whose metadata the registry serves. */
export function packagesForTarget(
  target: string,
  lockfile: Lockfile,
): readonly string[] {
  const parents = (lockfile.transitiveParents.get(target) ?? [])
    .map(({ parentKey }) => parseSnapshotKey(parentKey))
    .filter((parent) => parent !== null)
    .filter(
      (parent) => parentSourceOf(parent, lockfile.importerPaths) === "registry",
    );
  return Array.from(new Set([target, ...parents.map(({ name }) => name)]));
}

export function collectPackagesForOverride(
  override: Override,
  lockfile: Lockfile,
): readonly string[] {
  const target = targetOf(override);
  return target === null ? [] : packagesForTarget(target, lockfile);
}

export function collectNeededRegistryPackages(
  overrides: readonly Override[],
  lockfile: Lockfile,
): readonly string[] {
  return Array.from(
    new Set(
      overrides.flatMap((override) =>
        collectPackagesForOverride(override, lockfile),
      ),
    ),
  );
}

/** `outcomes` holds one for each package collectPackagesForOverride names. */
export function auditEntry(
  override: Override,
  lockfile: Lockfile,
  workspaceDirectDeps: WorkspaceDirectDeps,
  outcomes: Iterable<readonly [name: string, outcome: FetchOutcome]>,
  releasePolicy: ReleasePolicy,
): AuditEntry {
  const result = evaluateOverride(
    override,
    lockfile,
    workspaceDirectDeps,
    registryDataOf(outcomes),
    releasePolicy,
  );
  return { override, result: leaveShared(override, result) };
}
