import {
  PACKAGE_JSON_CONTAINERS,
  type PackageJsonContainer,
  parseWorkspaceYaml,
  workspaceOverridesPath,
} from "./manifest.ts";
import type { AuditEntry } from "./pipeline.ts";
import { removeKeys } from "./splice.ts";

export type PackageJsonRemoval = ReadonlyMap<
  PackageJsonContainer,
  readonly string[]
>;

export function removeFromPackageJson(
  content: string,
  removal: PackageJsonRemoval,
): string {
  let removed = content;
  for (const [container, keys] of removal) {
    const path = PACKAGE_JSON_CONTAINERS.get(container);
    if (path !== undefined) {
      removed = removeKeys(removed, path, new Set(keys));
    }
  }
  return removed;
}

export function removeFromWorkspaceYaml(
  content: string,
  keys: readonly string[],
): string {
  const path = workspaceOverridesPath(parseWorkspaceYaml(content));
  return removeKeys(content, path, new Set(keys));
}

export interface ManifestContents {
  readonly packageJson: string;
  readonly workspace: string | null;
}

export interface PrunedManifests {
  /** The new content, or null when nothing is pruned from the file. */
  readonly packageJson: string | null;
  readonly workspace: string | null;
}

/** Remove each entry judged prunable from the location it is written in. */
export function pruneManifests(
  { packageJson, workspace }: ManifestContents,
  entries: readonly AuditEntry[],
): PrunedManifests {
  const fromPackageJson = new Map<PackageJsonContainer, string[]>();
  const fromWorkspace: string[] = [];
  for (const { override, result } of entries) {
    if (result.status !== "prune") {
      continue;
    }
    const { key, source } = override;
    if (source === "pnpm-workspace.yaml" || source === "aube-workspace.yaml") {
      fromWorkspace.push(key);
    } else {
      const keys = fromPackageJson.get(source) ?? [];
      keys.push(key);
      fromPackageJson.set(source, keys);
    }
  }
  return {
    packageJson:
      fromPackageJson.size > 0
        ? removeFromPackageJson(packageJson, fromPackageJson)
        : null,
    workspace:
      workspace !== null && fromWorkspace.length > 0
        ? removeFromWorkspaceYaml(workspace, fromWorkspace)
        : null,
  };
}
