import { parse as parseYaml } from "yaml";
import { isObject, textsOf } from "./is-object_logic.ts";
import { layoutOf, readAsWritten, sharedAnchors } from "./mapping_logic.ts";
import { multiMapOf } from "./multi-map_logic.ts";
import { malformedManifest, type Parsed } from "./parsed_logic.ts";
import {
  DEFAULT_RELEASE_AGE_SETTINGS,
  type ReleaseAgeSettings,
} from "./release-age_logic.ts";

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

export function mappingAt(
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

/**
 * npm's nested object form `{ parent: { child: spec } }` means the same as
 * pnpm's `"parent>child": spec`, so it is flattened onto that key and reported
 * under the same nested-key skip instead of vanishing. A mapping that YAML
 * aliases put inside itself is read once on the way down.
 */
export function collectOverridesFromMap(
  obj: Record<string, unknown>,
  source: OverrideSource,
): readonly Override[] {
  const result: Override[] = [];
  const levelOf = (mapping: Record<string, unknown>, prefix: string) => ({
    mapping,
    prefix,
    rest: Object.entries(mapping).values(),
  });
  const levels = [levelOf(obj, "")];
  const open = new Set<unknown>([obj]);
  for (let level = levels.at(-1); level !== undefined; level = levels.at(-1)) {
    const next = level.rest.next();
    if (next.done) {
      open.delete(level.mapping);
      levels.pop();
      continue;
    }
    const [child, spec] = next.value;
    const key = level.prefix + child;
    if (typeof spec === "string") {
      result.push({ key, spec, source });
    } else if (isObject(spec) && !open.has(spec)) {
      open.add(spec);
      levels.push(levelOf(spec, key === "" ? "" : `${key}>`));
    }
  }
  return result;
}

export function parseManifestJson(content: string): Parsed<unknown> {
  try {
    // JSON.parse refuses the byte order mark that some editors put first.
    const value: unknown = JSON.parse(content.replace(/^\uFEFF/, ""));
    return { kind: "parsed", value };
  } catch (e) {
    return malformedManifest(e);
  }
}

export function parsePackageJsonOverrides(
  content: string,
): Parsed<readonly Override[]> {
  const parsed = parseManifestJson(content);
  if (parsed.kind === "malformed") {
    return parsed;
  }
  const root = isObject(parsed.value) ? parsed.value : {};
  const value = Array.from(PACKAGE_JSON_CONTAINERS).flatMap(
    ([source, path]) => {
      const mapping = mappingAt(root, path);
      return mapping === null ? [] : collectOverridesFromMap(mapping, source);
    },
  );
  return { kind: "parsed", value };
}

/** What one workspace package asks for, by the name of what it asks for. */
export function directDepsIn(
  importerKey: string,
  manifest: unknown,
): readonly (readonly [name: string, dep: DirectDep])[] {
  const fields = isObject(manifest) ? manifest : {};
  return DIRECT_DEP_FIELDS.flatMap((depType) =>
    textsOf(fields[depType]).map(
      ([name, spec]) => [name, { importerKey, depType, spec }] as const,
    ),
  );
}

export function buildWorkspaceDirectDeps(
  importerContents: ReadonlyMap<string, string>,
): Parsed<WorkspaceDirectDeps> {
  const deps: (readonly [name: string, dep: DirectDep])[] = [];
  for (const [importerKey, content] of importerContents) {
    const parsed = parseManifestJson(content);
    if (parsed.kind === "malformed") {
      return parsed;
    }
    for (const dep of directDepsIn(importerKey, parsed.value)) {
      deps.push(dep);
    }
  }
  return { kind: "parsed", value: multiMapOf(deps) };
}

export function parseWorkspaceYaml(content: string): Parsed<unknown> {
  try {
    // At this level the parser throws its errors and prints no warnings.
    const value: unknown = parseYaml(content, { logLevel: "error" });
    return { kind: "parsed", value };
  } catch (e) {
    return malformedManifest(e);
  }
}

/**
 * pnpm reads `minimumReleaseAge` from the workspace file (not `.npmrc`).
 * A missing setting means pnpm's own default. The exclude list may be
 * written as a single scalar, which pnpm also accepts.
 */
export function releaseAgeSettings(workspace: unknown): ReleaseAgeSettings {
  const settings = isObject(workspace) ? workspace : {};
  const age = settings.minimumReleaseAge;
  const exclude = settings.minimumReleaseAgeExclude;
  return {
    minimumReleaseAge:
      typeof age === "number"
        ? age
        : DEFAULT_RELEASE_AGE_SETTINGS.minimumReleaseAge,
    minimumReleaseAgeExclude: (Array.isArray(exclude)
      ? exclude
      : [exclude]
    ).filter((x): x is string => typeof x === "string"),
  };
}

export function parseWorkspaceReleaseAge(
  content: string,
): Parsed<ReleaseAgeSettings> {
  const parsed = parseWorkspaceYaml(content);
  return parsed.kind === "malformed"
    ? parsed
    : { kind: "parsed", value: releaseAgeSettings(parsed.value) };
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
): Parsed<readonly Override[]> {
  // pnpm 12 takes a key or a value as it is written: 1.10 without quotes is
  // the range "1.10", where YAML has the number 1.1.
  const read = readAsWritten(content, "unique");
  if (read.kind === "malformed") {
    return read;
  }
  const { doc, value } = read.value;
  const path = workspaceOverridesPath(value);
  const overrides = mappingAt(isObject(value) ? value : {}, path) ?? {};
  return {
    kind: "parsed",
    value: withAnchors(
      collectOverridesFromMap(overrides, source),
      sharedAnchors(layoutOf(doc, path)),
    ),
  };
}

/** The overrides, each with the anchor given for its key. */
export function withAnchors(
  overrides: readonly Override[],
  anchors: ReadonlyMap<string, string>,
): readonly Override[] {
  return overrides.map((override) => {
    const anchor = anchors.get(override.key);
    return anchor === undefined ? override : { ...override, anchor };
  });
}
