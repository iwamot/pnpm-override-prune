import { type Lockfile, parseLockfile } from "./lockfile_logic.ts";
import {
  type Override,
  parsePackageJsonOverrides,
  parseWorkspaceOverrides,
  parseWorkspaceReleaseAge,
  type WorkspaceFilename,
} from "./manifest_logic.ts";
import type { Parsed } from "./parsed_logic.ts";
import {
  createReleasePolicy,
  DEFAULT_RELEASE_AGE_SETTINGS,
  type ReleaseAgeSettings,
  type ReleasePolicy,
} from "./release-age_logic.ts";

export interface ProjectContents {
  readonly packageJson: { readonly content: string };
  readonly workspace: {
    readonly filename: WorkspaceFilename;
    readonly content: string;
  } | null;
  readonly lockfile: { readonly content: string };
}

export interface ParsedProject {
  readonly overrides: readonly Override[];
  readonly lockfile: Lockfile;
  readonly releasePolicy: ReleasePolicy;
}

export interface ParsedWorkspace {
  readonly overrides: Parsed<readonly Override[]>;
  readonly releaseAge: Parsed<ReleaseAgeSettings>;
}

/** Without a workspace file there are no overrides and pnpm's own settings. */
export function parseWorkspace(
  workspace: ProjectContents["workspace"],
): ParsedWorkspace {
  return workspace === null
    ? {
        overrides: { kind: "parsed", value: [] },
        releaseAge: { kind: "parsed", value: DEFAULT_RELEASE_AGE_SETTINGS },
      }
    : {
        overrides: parseWorkspaceOverrides(
          workspace.content,
          workspace.filename,
        ),
        releaseAge: parseWorkspaceReleaseAge(workspace.content),
      };
}

/** What the root manifests and the lockfile say, for an audit run at `now`. */
export function parseProject(
  { packageJson, workspace, lockfile }: ProjectContents,
  now: Date,
): Parsed<ParsedProject> {
  const fromPackageJson = parsePackageJsonOverrides(packageJson.content);
  if (fromPackageJson.kind === "malformed") {
    return fromPackageJson;
  }
  const { overrides: fromWorkspace, releaseAge } = parseWorkspace(workspace);
  if (fromWorkspace.kind === "malformed") {
    return fromWorkspace;
  }
  const parsedLockfile = parseLockfile(lockfile.content);
  if (parsedLockfile.kind === "malformed") {
    return parsedLockfile;
  }
  if (releaseAge.kind === "malformed") {
    return releaseAge;
  }
  const releasePolicy = createReleasePolicy(releaseAge.value, now);
  if (releasePolicy.kind === "malformed") {
    return releasePolicy;
  }
  return {
    kind: "parsed",
    value: {
      overrides: [...fromPackageJson.value, ...fromWorkspace.value],
      lockfile: parsedLockfile.value,
      releasePolicy: releasePolicy.value,
    },
  };
}
