import { parse as parseYaml } from "yaml";
import { isObject } from "./is-object.ts";

export const SUPPORTED_LOCKFILE_VERSION = "9.0";

export class UnsupportedLockfileVersionError extends Error {
  override readonly name = "UnsupportedLockfileVersionError";
  readonly found: string | null;
  constructor(found: string | null) {
    super(
      found === null
        ? "lockfile is missing 'lockfileVersion' field"
        : `lockfile version '${found}' is not supported (expected '${SUPPORTED_LOCKFILE_VERSION}')`,
    );
    this.found = found;
  }
}

export class MalformedLockfileError extends Error {
  override readonly name = "MalformedLockfileError";
  constructor(message: string, options?: ErrorOptions) {
    super(`malformed lockfile: ${message}`, options);
  }
}

export interface ParentRequirement {
  /** The parent's snapshot key, under its own name even if installed by alias. */
  readonly parentKey: string;
  readonly resolvedVersion: string;
  /**
   * Whether the lockfile has the dependency as a peer of any version ("*").
   * pnpm writes so for an optional peer that the package names in
   * `peerDependenciesMeta` alone. Other peer ranges there tell nothing, as pnpm
   * replaces them by the override.
   */
  readonly isAnyVersionPeer: boolean;
}

export interface Lockfile {
  readonly version: string;
  readonly importerPaths: readonly string[];
  /** Resolved version per dependency name, for each importer. */
  readonly importerVersions: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly transitiveParents: ReadonlyMap<string, readonly ParentRequirement[]>;
}

export interface SnapshotKey {
  readonly name: string;
  /**
   * A semver version for a package from the registry; for any other, where it
   * comes from (`https://...`, `git+ssh://...`, `file:...`).
   */
  readonly version: string;
}

export function parseSnapshotKey(key: string): SnapshotKey | null {
  // Strip pnpm peer-dependency decorations: "pkg@1.0.0(peer@2.0.0)" → "pkg@1.0.0"
  const peerStart = key.indexOf("(");
  const base = peerStart === -1 ? key : key.slice(0, peerStart);

  // The first "@" after the one that starts a scope; a git URL has more.
  const separator = base.indexOf("@", 1);
  if (separator === -1) {
    return null;
  }
  const name = base.slice(0, separator);
  const version = base.slice(separator + 1);
  if (version.length === 0) {
    return null;
  }
  // aube's "alias@npm:pkg@1.0.0", for an alias that another package is named by.
  return version.startsWith("npm:")
    ? parseSnapshotKey(version.slice("npm:".length))
    : { name, version };
}

/**
 * The snapshot key under the package's own name. pnpm always writes that one;
 * aube names an `npm:` alias's key by the alias and notes the package in the
 * `aliasOf` of its `packages` entry, given here.
 */
export function unaliasedKey(key: string, entry: unknown): string {
  const parsed = parseSnapshotKey(key);
  return parsed !== null && isObject(entry) && typeof entry.aliasOf === "string"
    ? `${entry.aliasOf}@${parsed.version}`
    : key;
}

export function parseResolvedVersion(value: string): string {
  // Strip pnpm peer-dependency decorations: "1.0.0(peer@2.0.0)" → "1.0.0"
  const peerStart = value.indexOf("(");
  return peerStart === -1 ? value : value.slice(0, peerStart);
}

export function appendToMultiMap<K, V>(
  map: Map<K, V[]>,
  key: K,
  value: V,
): void {
  const existing = map.get(key);
  if (existing === undefined) {
    map.set(key, [value]);
  } else {
    existing.push(value);
  }
}

export function extractImporterPaths(
  raw: Record<string, unknown>,
): readonly string[] {
  const importers = raw.importers;
  if (!isObject(importers)) {
    return [];
  }
  return Object.keys(importers);
}

export function extractImporterVersions(
  raw: Record<string, unknown>,
): ReadonlyMap<string, ReadonlyMap<string, string>> {
  const importers = isObject(raw.importers) ? raw.importers : {};
  return new Map(
    Object.entries(importers).map(([path, importer]) => {
      const versions = new Map<string, string>();
      for (const depField of [
        "dependencies",
        "devDependencies",
        "optionalDependencies",
      ]) {
        const deps = isObject(importer) ? importer[depField] : undefined;
        for (const [name, dep] of Object.entries(isObject(deps) ? deps : {})) {
          if (isObject(dep) && typeof dep.version === "string") {
            versions.set(name, parseResolvedVersion(dep.version));
          }
        }
      }
      return [path, versions] as const;
    }),
  );
}

export function extractTransitiveParents(
  raw: Record<string, unknown>,
): ReadonlyMap<string, readonly ParentRequirement[]> {
  const map = new Map<string, ParentRequirement[]>();
  const packages = isObject(raw.packages) ? raw.packages : {};
  const snapshots = raw.snapshots;
  if (!isObject(snapshots)) {
    return map;
  }
  for (const [snapshotKey, snapshotValue] of Object.entries(snapshots)) {
    if (!isObject(snapshotValue)) {
      continue;
    }
    // The `packages` entry is shared by the snapshots with different peers.
    const entry = packages[parseResolvedVersion(snapshotKey)];
    const parentKey = unaliasedKey(snapshotKey, entry);
    const peers = isObject(entry) ? entry.peerDependencies : undefined;
    for (const depField of ["dependencies", "optionalDependencies"] as const) {
      const deps = snapshotValue[depField];
      if (!isObject(deps)) {
        continue;
      }
      for (const [target, resolvedRaw] of Object.entries(deps)) {
        if (typeof resolvedRaw !== "string") {
          continue;
        }
        appendToMultiMap(map, target, {
          parentKey,
          resolvedVersion: parseResolvedVersion(resolvedRaw),
          isAnyVersionPeer: isObject(peers) && peers[target] === "*",
        });
      }
    }
  }
  return map;
}

const YAML_DOCUMENT_START = "---\n";
const YAML_DOCUMENT_SEPARATOR = "\n---\n";

// When the project pins its package manager or uses configDependencies, pnpm
// prepends an env lockfile document to pnpm-lock.yaml. The file then starts
// with "---\n" and the dependency lockfile is the document after the next
// separator. This mirrors pnpm's extractMainDocument.
export function extractMainDocument(content: string): string {
  const normalized = content.replace(/\r\n/g, "\n");
  if (!normalized.startsWith(YAML_DOCUMENT_START)) {
    return normalized;
  }
  const sep = normalized.indexOf(
    YAML_DOCUMENT_SEPARATOR,
    YAML_DOCUMENT_START.length,
  );
  if (sep === -1) {
    return "";
  }
  return normalized.slice(sep + YAML_DOCUMENT_SEPARATOR.length);
}

export function parseLockfile(content: string): Lockfile {
  let parsed: unknown;
  try {
    parsed = parseYaml(extractMainDocument(content));
  } catch (e) {
    throw new MalformedLockfileError(
      e instanceof Error ? e.message : "yaml parse error",
      { cause: e },
    );
  }
  if (!isObject(parsed)) {
    throw new MalformedLockfileError("root must be an object");
  }
  const versionRaw = parsed.lockfileVersion;
  const version = typeof versionRaw === "string" ? versionRaw : null;
  if (version !== SUPPORTED_LOCKFILE_VERSION) {
    throw new UnsupportedLockfileVersionError(version);
  }
  return {
    version,
    importerPaths: extractImporterPaths(parsed),
    importerVersions: extractImporterVersions(parsed),
    transitiveParents: extractTransitiveParents(parsed),
  };
}
