import {
  PACKAGE_JSON_CONTAINERS,
  type PackageJsonContainer,
  parseWorkspaceYaml,
  workspaceOverridesPath,
} from "./manifest_logic.ts";
import { multiMapOf } from "./multi-map_logic.ts";
import type { Parsed } from "./parsed_logic.ts";
import type { AuditEntry } from "./pipeline_logic.ts";
import { removeKeys } from "./splice_logic.ts";

export type PackageJsonRemoval = ReadonlyMap<
  PackageJsonContainer,
  readonly string[]
>;

export function removeFromPackageJson(
  content: string,
  removal: PackageJsonRemoval,
): Parsed<string> {
  let removed: Parsed<string> = { kind: "parsed", value: content };
  for (const [container, keys] of removal) {
    const path = PACKAGE_JSON_CONTAINERS.get(container);
    if (path !== undefined && removed.kind === "parsed") {
      removed = removeKeys(removed.value, path, new Set(keys));
    }
  }
  return removed;
}

export function removeFromWorkspaceYaml(
  content: string,
  keys: readonly string[],
): Parsed<string> {
  const parsed = parseWorkspaceYaml(content);
  return parsed.kind === "malformed"
    ? parsed
    : removeKeys(content, workspaceOverridesPath(parsed.value), new Set(keys));
}

export interface Manifest {
  readonly path: string;
  readonly content: string;
}

/** A file to write, with what was read of it. */
export interface Rewrite extends Manifest {
  readonly before: string;
}

/** The text of a file, or null for one that is not there. */
export function textOf(bytes: Uint8Array | null): string | null {
  return bytes === null ? null : Buffer.from(bytes).toString();
}

/**
 * Whether a file still holds the text that was read of it. It does not when
 * it changed since, or when it was no UTF-8 text: what cannot be read as such
 * would be lost when the text is written back.
 */
export function holdsText(bytes: Uint8Array | null, text: string): boolean {
  return bytes !== null && Buffer.from(text).equals(bytes);
}

export interface PrunableKeys {
  readonly packageJson: PackageJsonRemoval;
  readonly workspace: readonly string[];
}

/** The keys of the entries judged prunable, by the location of each. */
export function prunableKeys(entries: readonly AuditEntry[]): PrunableKeys {
  const fromPackageJson: [PackageJsonContainer, string][] = [];
  const workspace: string[] = [];
  for (const { override, result } of entries) {
    if (result.status !== "prune") {
      continue;
    }
    const { key, source } = override;
    if (source === "pnpm-workspace.yaml" || source === "aube-workspace.yaml") {
      workspace.push(key);
    } else {
      fromPackageJson.push([source, key]);
    }
  }
  return { packageJson: multiMapOf(fromPackageJson), workspace };
}

/**
 * The manifests that entries are pruned from, each with its new content. One
 * that keeps every entry is not among them.
 */
export function pruneManifests(
  packageJson: Manifest,
  workspace: Manifest | null,
  entries: readonly AuditEntry[],
): Parsed<readonly Rewrite[]> {
  const keys = prunableKeys(entries);
  const pruned: Rewrite[] = [];
  if (keys.packageJson.size > 0) {
    const content = removeFromPackageJson(
      packageJson.content,
      keys.packageJson,
    );
    if (content.kind === "malformed") {
      return content;
    }
    pruned.push({
      path: packageJson.path,
      before: packageJson.content,
      content: content.value,
    });
  }
  if (workspace !== null && keys.workspace.length > 0) {
    const content = removeFromWorkspaceYaml(workspace.content, keys.workspace);
    if (content.kind === "malformed") {
      return content;
    }
    pruned.push({
      path: workspace.path,
      before: workspace.content,
      content: content.value,
    });
  }
  return { kind: "parsed", value: pruned };
}
