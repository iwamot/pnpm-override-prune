import { intersects, valid as validVersion } from "semver";
import {
  categorize,
  classify,
  isResolvableSpec,
  type Result,
  type SkipReason,
} from "./analyze.ts";
import {
  type Lockfile,
  type ParentRequirement,
  parseSnapshotKey,
  type SnapshotKey,
} from "./lockfile.ts";
import type { Override, WorkspaceDirectDeps } from "./manifest.ts";
import type { PackageMetadata } from "./registry.ts";
import {
  admittedPool,
  needsPublishTimes,
  publishedPool,
  type ReleasePolicy,
} from "./release-age.ts";
import {
  computeNaturalResolutions,
  LATEST_TAG,
  pickVersion,
  type Requirement,
} from "./resolve.ts";

export interface AuditEntry {
  readonly override: Override;
  readonly result: Result;
}

export function skipReasonToValue(reason: SkipReason): string {
  switch (reason) {
    case "nested-key":
      return "(nested key)";
    case "unsupported-key":
      return "(unsupported key)";
    case "unsupported-selector":
      return "(unsupported selector)";
    case "protocol-spec":
      return "(protocol spec)";
    case "unsupported-spec":
      return "(unsupported spec)";
  }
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
   * elsewhere than the registry, these are the ones whose registry metadata
   * does not list the target: `packageExtensions` or a `.pnpmfile` added it.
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

export function gatherSpecsForTarget(
  target: string,
  lockfile: Lockfile,
  workspaceDirectDeps: WorkspaceDirectDeps,
  registryData: RegistryData,
): GatheredSpecs {
  const all: Requirement[] = [];
  const unreadableParents = new Set<string>();
  const addUnlisted = (name: string, parent: ParentRequirement) => {
    if (parent.isAnyVersionPeer) {
      all.push({ spec: "*", installed: parent.resolvedVersion });
    } else {
      unreadableParents.add(name);
    }
  };
  const direct = workspaceDirectDeps.get(target);
  if (direct !== undefined) {
    for (const dep of direct) {
      const versions = lockfile.importerVersions.get(dep.importerKey);
      all.push({ spec: dep.spec, installed: versions?.get(target) ?? null });
    }
  }
  const parents = lockfile.transitiveParents.get(target);
  if (parents !== undefined) {
    for (const parent of parents) {
      const parsed = parseSnapshotKey(parent.parentKey);
      if (parsed === null) {
        continue;
      }
      const source = parentSourceOf(parsed, lockfile.importerPaths);
      if (source === "unreadable") {
        addUnlisted(parsed.name, parent);
      }
      if (source !== "registry") {
        continue;
      }
      const meta = registryData.get(parsed.name);
      if (meta === undefined || meta === null) {
        continue;
      }
      const versionMeta = meta.versions.get(parsed.version);
      if (versionMeta === undefined) {
        continue;
      }
      const spec = versionMeta.dependencies.get(target);
      if (spec === undefined) {
        addUnlisted(parsed.name, parent);
        continue;
      }
      all.push({ spec, installed: parent.resolvedVersion });
    }
  }
  return {
    requirements: all.filter(({ spec }) => isResolvableSpec(spec)),
    unresolvableSpecs: all.flatMap(({ spec }) =>
      isResolvableSpec(spec) ? [] : [spec],
    ),
    unreadableParents: Array.from(unreadableParents),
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

export function evaluateOverride(
  override: Override,
  lockfile: Lockfile,
  workspaceDirectDeps: WorkspaceDirectDeps,
  registryData: RegistryData,
  releasePolicy?: ReleasePolicy,
): Result {
  const cat = categorize(override.key, override.spec);
  if (cat.kind === "skip") {
    return { status: "skip", value: skipReasonToValue(cat.reason) };
  }
  // A verdict computed without a parent's constraints would describe a
  // different tree, so a fetch failure is an error rather than a guess.
  const failed = packagesForTarget(cat.name, lockfile).filter(
    (name) => registryData.get(name) === null,
  );
  if (failed.length > 0) {
    return { status: "error", value: `(fetch failed: ${failed.join(", ")})` };
  }
  const {
    requirements: all,
    unresolvableSpecs,
    unreadableParents,
  } = gatherSpecsForTarget(
    cat.name,
    lockfile,
    workspaceDirectDeps,
    registryData,
  );
  // Such a spec still constrains the target, but its range is not visible
  // here. Any verdict computed from the remaining specs would describe a
  // different tree, so leave it for human review.
  if (unresolvableSpecs.length > 0) {
    const protocols = Array.from(new Set(unresolvableSpecs.map(protocolOf)));
    return {
      status: "skip",
      value: `(constrained by ${protocols.join(", ")} spec)`,
    };
  }
  if (unreadableParents.length > 0) {
    return {
      status: "skip",
      value: `(constrained by ${unreadableParents.join(", ")}, range unknown)`,
    };
  }
  if (all.length === 0) {
    return { status: "prune", value: "(unused)" };
  }
  // pnpm fires a versioned-key override on parents whose requested spec
  // intersects the selector range (see pnpm/pnpm#6904). Drop parent specs
  // that don't intersect — the override is inert for them, as it is for
  // `latest`, which is no range.
  const selector = cat.selector;
  const requirements =
    selector === null
      ? all
      : all.filter(
          ({ spec }) => spec !== LATEST_TAG && intersects(spec, selector),
        );
  if (requirements.length === 0) {
    return { status: "prune", value: "(selector miss)" };
  }
  const targetMeta = registryData.get(cat.name);
  if (targetMeta === undefined || targetMeta === null) {
    return { status: "error", value: "(registry miss)" };
  }
  const published = publishedPool(targetMeta);
  const candidates =
    releasePolicy === undefined
      ? published
      : admittedPool(targetMeta, releasePolicy, cat.name);
  return classify(
    cat.spec,
    computeNaturalResolutions(requirements, candidates, published),
    pickVersion(LATEST_TAG, candidates) ?? pickVersion(LATEST_TAG, published),
  );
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
  const needed = new Set<string>();
  needed.add(target);
  const parents = lockfile.transitiveParents.get(target);
  if (parents !== undefined) {
    for (const parent of parents) {
      const parsed = parseSnapshotKey(parent.parentKey);
      if (
        parsed !== null &&
        parentSourceOf(parsed, lockfile.importerPaths) === "registry"
      ) {
        needed.add(parsed.name);
      }
    }
  }
  return Array.from(needed);
}

export function collectPackagesForOverride(
  override: Override,
  lockfile: Lockfile,
): readonly string[] {
  const cat = categorize(override.key, override.spec);
  if (cat.kind !== "target") {
    return [];
  }
  return packagesForTarget(cat.name, lockfile);
}

export function collectNeededRegistryPackages(
  overrides: readonly Override[],
  lockfile: Lockfile,
): readonly string[] {
  const needed = new Set<string>();
  for (const override of overrides) {
    for (const name of collectPackagesForOverride(override, lockfile)) {
      needed.add(name);
    }
  }
  return Array.from(needed);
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
