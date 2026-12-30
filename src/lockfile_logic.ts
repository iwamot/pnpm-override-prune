import { parse as parseYaml } from "yaml";
import { errorText } from "./error-text_logic.ts";
import { isObject, textsOf } from "./is-object_logic.ts";
import { multiMapOf } from "./multi-map_logic.ts";
import type { Parsed } from "./parsed_logic.ts";

export const SUPPORTED_LOCKFILE_VERSION = "9.0";

export function unsupportedVersion(found: string | null): Parsed<never> {
  return {
    kind: "malformed",
    message:
      found === null
        ? "lockfile is missing 'lockfileVersion' field"
        : `lockfile version '${found}' is not supported (expected '${SUPPORTED_LOCKFILE_VERSION}')`,
  };
}

export function malformedLockfile(thrown: unknown): Parsed<never> {
  return {
    kind: "malformed",
    message: `malformed lockfile: ${errorText(thrown)}`,
  };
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
  let base = parseResolvedVersion(key);
  for (;;) {
    // The first "@" after the one that starts a scope; a git URL has more.
    const separator = base.indexOf("@", 1);
    const version = separator === -1 ? "" : base.slice(separator + 1);
    if (version === "") {
      return null;
    }
    if (!version.startsWith("npm:")) {
      return { name: base.slice(0, separator), version };
    }
    // aube's "alias@npm:pkg@1.0.0", for an alias that another package is named by.
    base = version.slice("npm:".length);
  }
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

/** Strips pnpm's peer decorations: "1.0.0(peer@2.0.0)" gives "1.0.0". */
export function parseResolvedVersion(value: string): string {
  const peerStart = value.indexOf("(");
  return peerStart === -1 ? value : value.slice(0, peerStart);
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

/** What one importer installs, by the name it is asked for. */
export function installedBy(importer: unknown): ReadonlyMap<string, string> {
  const fields = isObject(importer) ? importer : {};
  return new Map(
    ["dependencies", "devDependencies", "optionalDependencies"].flatMap(
      (field) => {
        const deps = fields[field];
        return Object.entries(isObject(deps) ? deps : {}).flatMap(
          ([name, dep]) =>
            isObject(dep) && typeof dep.version === "string"
              ? [[name, parseResolvedVersion(dep.version)] as const]
              : [],
        );
      },
    ),
  );
}

export function extractImporterVersions(
  raw: Record<string, unknown>,
): ReadonlyMap<string, ReadonlyMap<string, string>> {
  const importers = isObject(raw.importers) ? raw.importers : {};
  return new Map(
    Object.entries(importers).map(([path, importer]) => [
      path,
      installedBy(importer),
    ]),
  );
}

/** What one snapshot depends on, each with the snapshot as its parent. */
export function requirementsOf(
  snapshotKey: string,
  snapshot: unknown,
  entry: unknown,
): readonly (readonly [target: string, parent: ParentRequirement])[] {
  const parentKey = unaliasedKey(snapshotKey, entry);
  const peers =
    isObject(entry) && isObject(entry.peerDependencies)
      ? entry.peerDependencies
      : {};
  const fields = isObject(snapshot) ? snapshot : {};
  return ["dependencies", "optionalDependencies"].flatMap((field) =>
    textsOf(fields[field]).map(
      ([target, resolved]) =>
        [
          target,
          {
            parentKey,
            resolvedVersion: parseResolvedVersion(resolved),
            isAnyVersionPeer: peers[target] === "*",
          },
        ] as const,
    ),
  );
}

export function extractTransitiveParents(
  raw: Record<string, unknown>,
): ReadonlyMap<string, readonly ParentRequirement[]> {
  const packages = isObject(raw.packages) ? raw.packages : {};
  const snapshots = isObject(raw.snapshots) ? raw.snapshots : {};
  return multiMapOf(
    Object.entries(snapshots).flatMap(([key, snapshot]) =>
      // The `packages` entry is shared by the snapshots with different peers.
      requirementsOf(key, snapshot, packages[parseResolvedVersion(key)]),
    ),
  );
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

export function parseLockfileYaml(
  content: string,
): Parsed<Record<string, unknown>> {
  let value: unknown;
  try {
    // At this level the parser throws its errors and prints no warnings.
    value = parseYaml(extractMainDocument(content), { logLevel: "error" });
  } catch (e) {
    return malformedLockfile(e);
  }
  return isObject(value)
    ? { kind: "parsed", value }
    : malformedLockfile("root must be an object");
}

export function parseLockfile(content: string): Parsed<Lockfile> {
  const parsed = parseLockfileYaml(content);
  if (parsed.kind === "malformed") {
    return parsed;
  }
  const raw = parsed.value;
  const version =
    typeof raw.lockfileVersion === "string" ? raw.lockfileVersion : null;
  if (version !== SUPPORTED_LOCKFILE_VERSION) {
    return unsupportedVersion(version);
  }
  return {
    kind: "parsed",
    value: {
      version,
      importerPaths: extractImporterPaths(raw),
      importerVersions: extractImporterVersions(raw),
      transitiveParents: extractTransitiveParents(raw),
    },
  };
}
