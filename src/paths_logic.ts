/**
 * Where the files of a project are. The first one of its kind that exists is
 * the one read.
 */

import { dirname, join } from "node:path";
import type { WorkspaceFilename } from "./manifest_logic.ts";

export interface Candidate<Filename extends string> {
  readonly filename: Filename;
  readonly path: string;
}

export interface ProjectPaths {
  readonly dir: string;
  readonly npmrc: string;
  readonly workspaces: readonly Candidate<WorkspaceFilename>[];
  readonly lockfiles: readonly Candidate<string>[];
}

const WORKSPACE_FILENAMES: readonly WorkspaceFilename[] = [
  "pnpm-workspace.yaml",
  "aube-workspace.yaml",
];

const LOCKFILE_FILENAMES: readonly string[] = [
  "pnpm-lock.yaml",
  "aube-lock.yaml",
];

export function projectPaths(packageJsonPath: string): ProjectPaths {
  const dir = dirname(packageJsonPath);
  return {
    dir,
    npmrc: join(dir, ".npmrc"),
    workspaces: WORKSPACE_FILENAMES.map((filename) => ({
      filename,
      path: join(dir, filename),
    })),
    lockfiles: LOCKFILE_FILENAMES.map((filename) => ({
      filename,
      path: join(dir, filename),
    })),
  };
}

/** The manifest of a workspace package, which the lockfile names by its path. */
export function importerManifestPath(dir: string, importerKey: string): string {
  return join(dir, importerKey, "package.json");
}
