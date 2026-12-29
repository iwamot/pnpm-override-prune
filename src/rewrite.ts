import { isMap, parseDocument } from "yaml";
import { isObject } from "./is-object.ts";
import {
  PACKAGE_JSON_CONTAINERS,
  type PackageJsonContainer,
  packageJsonMappingAt,
  workspaceOverridesPath,
} from "./manifest.ts";
import type { AuditEntry } from "./pipeline.ts";

export function detectJsonIndent(content: string): string | number {
  const match = content.match(/^([\t ]+)/m);
  if (match !== null) {
    return match[1] ?? 2;
  }
  return 2;
}

export type PackageJsonRemoval = ReadonlyMap<
  PackageJsonContainer,
  readonly string[]
>;

export function removeFromPackageJson(
  content: string,
  removal: PackageJsonRemoval,
): string {
  if ([...removal.values()].every((keys) => keys.length === 0)) {
    return content;
  }
  const parsed: unknown = JSON.parse(content);
  if (!isObject(parsed)) {
    return content;
  }
  let modified = false;
  for (const [container, keys] of removal) {
    if (keys.length === 0) {
      continue;
    }
    const path = PACKAGE_JSON_CONTAINERS.get(container);
    if (path === undefined) {
      continue;
    }
    const mapping = packageJsonMappingAt(parsed, path);
    if (mapping === null) {
      continue;
    }
    for (const key of keys) {
      delete mapping[key];
    }
    modified = true;
  }
  if (!modified) {
    return content;
  }
  const indent = detectJsonIndent(content);
  const trailingNewline = content.endsWith("\n") ? "\n" : "";
  return JSON.stringify(parsed, null, indent) + trailingNewline;
}

export function removeFromWorkspaceYaml(
  content: string,
  keys: readonly string[],
): string {
  if (keys.length === 0) {
    return content;
  }
  const doc = parseDocument(content);
  const overridesNode = doc.getIn(workspaceOverridesPath(doc.toJS()), true);
  if (!isMap(overridesNode)) {
    return content;
  }
  for (const key of keys) {
    overridesNode.delete(key);
  }
  return doc.toString();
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
