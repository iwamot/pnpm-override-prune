import {
  isAlias,
  isMap,
  isNode,
  type Node,
  parseDocument,
  parse as parseYaml,
  visit,
} from "yaml";
import { isObject } from "./is-object.ts";
import {
  DEFAULT_RELEASE_AGE_SETTINGS,
  type ReleaseAgeSettings,
} from "./release-age.ts";

export type WorkspaceFilename = "pnpm-workspace.yaml" | "aube-workspace.yaml";
export type PackageJsonContainer =
  | "package.json:overrides"
  | "package.json:pnpm.overrides"
  | "package.json:aube.overrides"
  | "package.json:resolutions";
export type OverrideSource = PackageJsonContainer | WorkspaceFilename;

// Every place a root package.json can hold overrides, as the key path to the
// mapping. pnpm 9/10 read `pnpm.overrides` and Yarn's `resolutions`; aube reads
// all four. Which one wins at install time is not modelled: each entry is
// audited on its own, so a stale duplicate in any location is still reported.
export const PACKAGE_JSON_CONTAINERS: ReadonlyMap<
  PackageJsonContainer,
  readonly string[]
> = new Map([
  ["package.json:overrides", ["overrides"]],
  ["package.json:pnpm.overrides", ["pnpm", "overrides"]],
  ["package.json:aube.overrides", ["aube", "overrides"]],
  ["package.json:resolutions", ["resolutions"]],
]);

export interface Override {
  readonly key: string;
  readonly spec: string;
  readonly source: OverrideSource;
  /** The YAML anchor by which the file uses the entry elsewhere too. */
  readonly anchor?: string;
}

export type DirectDepType =
  | "dependencies"
  | "devDependencies"
  | "peerDependencies"
  | "optionalDependencies";

const DIRECT_DEP_FIELDS: readonly DirectDepType[] = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
];

export interface DirectDep {
  readonly importerKey: string;
  readonly depType: DirectDepType;
  readonly spec: string;
}

export type WorkspaceDirectDeps = ReadonlyMap<string, readonly DirectDep[]>;

export class MalformedManifestError extends Error {
  override readonly name = "MalformedManifestError";
  constructor(message: string, options?: ErrorOptions) {
    super(`malformed manifest: ${message}`, options);
  }
}

export function packageJsonMappingAt(
  root: Record<string, unknown>,
  path: readonly string[],
): Record<string, unknown> | null {
  let node: unknown = root;
  for (const key of path) {
    if (!isObject(node)) {
      return null;
    }
    node = node[key];
  }
  return isObject(node) ? node : null;
}

export function collectOverridesFromMap(
  obj: Record<string, unknown>,
  source: OverrideSource,
  parentKey = "",
): Override[] {
  const result: Override[] = [];
  for (const [child, spec] of Object.entries(obj)) {
    const key = parentKey === "" ? child : `${parentKey}>${child}`;
    if (typeof spec === "string") {
      result.push({ key, spec, source });
    } else if (isObject(spec)) {
      // npm's nested object form `{ parent: { child: spec } }` means the same
      // as pnpm's `"parent>child": spec`, so it is flattened onto that key and
      // reported under the same nested-key skip instead of vanishing.
      result.push(...collectOverridesFromMap(spec, source, key));
    }
  }
  return result;
}

export function parseManifestJson(content: string): unknown {
  try {
    // JSON.parse refuses the byte order mark that some editors put first.
    return JSON.parse(content.replace(/^\uFEFF/, ""));
  } catch (e) {
    throw new MalformedManifestError(
      e instanceof Error ? e.message : "json parse error",
      { cause: e },
    );
  }
}

export function parsePackageJsonOverrides(
  content: string,
): readonly Override[] {
  const parsed = parseManifestJson(content);
  if (!isObject(parsed)) {
    return [];
  }
  const result: Override[] = [];
  for (const [source, path] of PACKAGE_JSON_CONTAINERS) {
    const mapping = packageJsonMappingAt(parsed, path);
    if (mapping !== null) {
      result.push(...collectOverridesFromMap(mapping, source));
    }
  }
  return result;
}

export function buildWorkspaceDirectDeps(
  importerContents: ReadonlyMap<string, string>,
): WorkspaceDirectDeps {
  const map = new Map<string, DirectDep[]>();
  for (const [importerKey, content] of importerContents) {
    const parsed = parseManifestJson(content);
    if (!isObject(parsed)) {
      continue;
    }
    for (const depType of DIRECT_DEP_FIELDS) {
      const deps = parsed[depType];
      if (!isObject(deps)) {
        continue;
      }
      for (const [name, spec] of Object.entries(deps)) {
        if (typeof spec !== "string") {
          continue;
        }
        const entry: DirectDep = { importerKey, depType, spec };
        const existing = map.get(name);
        if (existing === undefined) {
          map.set(name, [entry]);
        } else {
          existing.push(entry);
        }
      }
    }
  }
  return map;
}

/** The "failsafe" schema of YAML reads every plain value as a text. */
export function parseWorkspaceYaml(
  content: string,
  schema: "core" | "failsafe" = "core",
): unknown {
  try {
    return parseYaml(content, { schema });
  } catch (e) {
    throw new MalformedManifestError(
      e instanceof Error ? e.message : "yaml parse error",
      { cause: e },
    );
  }
}

/**
 * pnpm reads `minimumReleaseAge` from the workspace file (not `.npmrc`).
 * A missing setting means pnpm's own default. The exclude list may be
 * written as a single scalar, which pnpm also accepts.
 */
export function parseWorkspaceReleaseAge(content: string): ReleaseAgeSettings {
  const parsed = parseWorkspaceYaml(content);
  if (!isObject(parsed)) {
    return DEFAULT_RELEASE_AGE_SETTINGS;
  }
  const age = parsed.minimumReleaseAge;
  const excludeRaw = parsed.minimumReleaseAgeExclude;
  const exclude =
    typeof excludeRaw === "string"
      ? [excludeRaw]
      : Array.isArray(excludeRaw)
        ? excludeRaw.filter((x): x is string => typeof x === "string")
        : [];
  return {
    minimumReleaseAge:
      typeof age === "number"
        ? age
        : DEFAULT_RELEASE_AGE_SETTINGS.minimumReleaseAge,
    minimumReleaseAgeExclude: exclude,
  };
}

/**
 * The keys that lead to the overrides of a workspace file. pnpm 12.24 and
 * later also take them grouped, under `rules` and next to a setting named
 * `unused`; without `rules`, `unused` is a package name.
 */
export function workspaceOverridesPath(parsed: unknown): readonly string[] {
  const isGrouped =
    isObject(parsed) &&
    isObject(parsed.overrides) &&
    isObject(parsed.overrides.rules);
  return isGrouped ? ["overrides", "rules"] : ["overrides"];
}

export function parseWorkspaceOverrides(
  content: string,
  source: WorkspaceFilename,
): readonly Override[] {
  // pnpm 12 takes a key or a value as it is written: 1.10 without quotes is
  // the range "1.10", where YAML has the number 1.1.
  const parsed = parseWorkspaceYaml(content, "failsafe");
  let overrides: unknown = parsed;
  for (const key of workspaceOverridesPath(parsed)) {
    overrides = isObject(overrides) ? overrides[key] : undefined;
  }
  if (!isObject(overrides)) {
    return [];
  }
  const anchors = sharedAnchors(content, workspaceOverridesPath(parsed));
  return collectOverridesFromMap(overrides, source).map((override) => {
    const anchor = anchors.get(override.key);
    return anchor === undefined ? override : { ...override, anchor };
  });
}

/**
 * The keys of the mapping at a path that cannot go without changing another
 * part of the file, each with the anchor that ties them.
 */
export function sharedAnchors(
  content: string,
  path: readonly string[],
): ReadonlyMap<string, string> {
  const doc = parseDocument(content, { schema: "failsafe" });
  const shared = new Map<string, string>();
  let map: unknown = doc.contents;
  let through: string | null = null;
  for (const key of path) {
    map = isMap(map) ? map.get(key, true) : undefined;
    if (isAlias(map)) {
      through = map.source;
      map = map.resolve(doc);
    }
  }
  if (!isMap(map)) {
    return shared;
  }
  for (const pair of map.items) {
    const own = new Set<Node>();
    for (const part of [pair.key, pair.value]) {
      if (isNode(part)) {
        visit(part, (_, node) => {
          if (isNode(node)) {
            own.add(node);
          }
        });
      }
    }
    let anchor = through;
    visit(doc, {
      Alias(_, alias) {
        const target = alias.resolve(doc);
        if (!own.has(alias) && target !== undefined && own.has(target)) {
          anchor = alias.source;
        }
      },
    });
    if (anchor !== null) {
      shared.set(String(pair.key), anchor);
    }
  }
  return shared;
}
