import { type Lockfile, parseLockfile } from "./lockfile.ts";
import {
  type Override,
  parsePackageJsonOverrides,
  parseWorkspaceOverrides,
  parseWorkspaceReleaseAge,
  type WorkspaceFilename,
} from "./manifest.ts";
import {
  createReleasePolicy,
  DEFAULT_RELEASE_AGE_SETTINGS,
  type ReleasePolicy,
} from "./release-age.ts";

export interface ProjectContents {
  readonly packageJson: string;
  readonly workspace: {
    readonly filename: WorkspaceFilename;
    readonly content: string;
  } | null;
  readonly lockfile: string;
}

export interface ParsedProject {
  readonly overrides: readonly Override[];
  readonly lockfile: Lockfile;
  readonly releasePolicy: ReleasePolicy;
}

/** What the root manifests and the lockfile say, for an audit run at `now`. */
export function parseProject(
  { packageJson, workspace, lockfile }: ProjectContents,
  now: Date,
): ParsedProject {
  return {
    overrides: [
      ...parsePackageJsonOverrides(packageJson),
      ...(workspace === null
        ? []
        : parseWorkspaceOverrides(workspace.content, workspace.filename)),
    ],
    lockfile: parseLockfile(lockfile),
    releasePolicy: createReleasePolicy(
      workspace === null
        ? DEFAULT_RELEASE_AGE_SETTINGS
        : parseWorkspaceReleaseAge(workspace.content),
      now,
    ),
  };
}
