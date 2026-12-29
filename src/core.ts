import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import {
  entryWidth,
  exitCodeFor,
  formatIgnoredCredential,
  formatLine,
  formatSectionHeader,
  formatSummary,
  sectionsOf,
  summarize,
} from "./format.ts";
import {
  buildWorkspaceDirectDeps,
  type WorkspaceDirectDeps,
  type WorkspaceFilename,
} from "./manifest.ts";
import {
  buildRegistryConfig,
  type RegistryConfig,
  registryFor,
  userNpmrcPath,
} from "./npmrc.ts";
import {
  type AuditEntry,
  auditEntry,
  collectNeededRegistryPackages,
  collectPackagesForOverride,
  type FetchOutcome,
  needsFull,
  targetsOf,
} from "./pipeline.ts";
import { type ParsedProject, parseProject } from "./project.ts";
import {
  createNpmRegistryClient,
  type RegistryClient,
} from "./registry-fetch.ts";
import type { ReleasePolicy } from "./release-age.ts";
import { pruneManifests } from "./rewrite.ts";

const WORKSPACE_FILENAMES: readonly WorkspaceFilename[] = [
  "pnpm-workspace.yaml",
  "aube-workspace.yaml",
];

const LOCKFILE_FILENAMES: readonly string[] = [
  "pnpm-lock.yaml",
  "aube-lock.yaml",
];

interface FoundFile<Filename extends string> {
  readonly filename: Filename;
  readonly path: string;
  readonly content: string;
}

interface Project extends ParsedProject {
  readonly packageJson: string;
  readonly workspace: FoundFile<WorkspaceFilename> | null;
  readonly directDeps: WorkspaceDirectDeps;
  readonly registryConfig: RegistryConfig;
}

async function readFileIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return null;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`cannot read ${path}: ${detail}`, { cause: error });
  }
}

async function writeManifest(path: string, content: string): Promise<void> {
  try {
    await writeFile(path, content);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`cannot write ${path}: ${detail}`, { cause: error });
  }
}

async function findFirstExisting<Filename extends string>(
  dir: string,
  filenames: readonly Filename[],
): Promise<FoundFile<Filename> | null> {
  for (const filename of filenames) {
    const path = join(dir, filename);
    const content = await readFileIfExists(path);
    if (content !== null) {
      return { filename, path, content };
    }
  }
  return null;
}

async function readWorkspaceDirectDeps(
  lockfileDir: string,
  importerPaths: readonly string[],
): Promise<WorkspaceDirectDeps> {
  const importerContents = new Map<string, string>();
  await Promise.all(
    importerPaths.map(async (importerKey) => {
      const path = join(lockfileDir, importerKey, "package.json");
      const content = await readFileIfExists(path);
      // Judged without this package's ranges, an override it needs would look
      // unused, and the lockfile has the override in their place.
      if (content === null) {
        throw new Error(
          `file not found: ${path} (the lockfile lists ${importerKey})`,
        );
      }
      importerContents.set(importerKey, content);
    }),
  );
  return buildWorkspaceDirectDeps(importerContents);
}

async function readRegistryConfig(dir: string): Promise<RegistryConfig> {
  const env = process.env;
  const [projectNpmrc, userNpmrc] = await Promise.all([
    readFileIfExists(join(dir, ".npmrc")),
    readFileIfExists(userNpmrcPath(env, homedir())),
  ]);
  return buildRegistryConfig({ env, projectNpmrc, userNpmrc });
}

async function readProject(packageJsonPath: string): Promise<Project> {
  const packageJson = await readFileIfExists(packageJsonPath);
  if (packageJson === null) {
    throw new Error(`file not found: ${packageJsonPath}`);
  }
  const dir = dirname(packageJsonPath);
  const workspace = await findFirstExisting(dir, WORKSPACE_FILENAMES);
  const lockfile = await findFirstExisting(dir, LOCKFILE_FILENAMES);
  if (lockfile === null) {
    throw new Error(
      `no lockfile found in ${dir} (looked for ${LOCKFILE_FILENAMES.join(", ")})`,
    );
  }
  const parsed = parseProject(
    { packageJson, workspace, lockfile: lockfile.content },
    new Date(),
  );
  return {
    ...parsed,
    packageJson,
    workspace,
    directDeps: await readWorkspaceDirectDeps(
      dir,
      parsed.lockfile.importerPaths,
    ),
    registryConfig: await readRegistryConfig(dir),
  };
}

function emitError(message: string): void {
  process.stderr.write(`error: ${message}\n`);
}

async function fetchMetadata(
  client: RegistryClient,
  name: string,
  targets: ReadonlySet<string>,
  releasePolicy: ReleasePolicy,
): Promise<FetchOutcome> {
  const outcome = await client.fetchPackage(name);
  return needsFull(outcome, name, targets, releasePolicy)
    ? client.fetchPackage(name, "full")
    : outcome;
}

async function writePruned(
  packageJsonPath: string,
  project: Project,
  entries: readonly AuditEntry[],
): Promise<void> {
  const { workspace } = project;
  const pruned = pruneManifests(
    {
      packageJson: project.packageJson,
      workspace: workspace === null ? null : workspace.content,
    },
    entries,
  );
  if (pruned.packageJson !== null) {
    await writeManifest(packageJsonPath, pruned.packageJson);
  }
  if (workspace !== null && pruned.workspace !== null) {
    await writeManifest(workspace.path, pruned.workspace);
  }
}

export async function runAudit(
  packageJsonPath: string,
  fix: boolean,
): Promise<number> {
  let project: Project;
  try {
    project = await readProject(packageJsonPath);
  } catch (e) {
    emitError(e instanceof Error ? e.message : "parse error");
    return 2;
  }
  const { overrides, lockfile, directDeps, registryConfig, releasePolicy } =
    project;

  for (const key of registryConfig.ignored) {
    process.stderr.write(formatIgnoredCredential(key));
  }

  // Pre-fire all registry fetches in parallel; the client caches each
  // promise, so output can stream in entry order and await only the
  // per-entry subset. A failed fetch is reported once here; the entries
  // that needed it are marked [ERROR] as they stream.
  const client = createNpmRegistryClient((name) =>
    registryFor(name, registryConfig),
  );
  const targets = targetsOf(overrides);
  for (const name of collectNeededRegistryPackages(overrides, lockfile)) {
    void fetchMetadata(client, name, targets, releasePolicy).then((outcome) => {
      if (outcome.kind === "failed") {
        emitError(outcome.message);
      }
    });
  }

  const entries: AuditEntry[] = [];
  for (const section of sectionsOf(overrides)) {
    process.stdout.write(
      formatSectionHeader(section.source, section.overrides.length),
    );
    const width = entryWidth(section.overrides);
    for (const override of section.overrides) {
      const outcomes = await Promise.all(
        collectPackagesForOverride(override, lockfile).map(
          async (name) =>
            [
              name,
              await fetchMetadata(client, name, targets, releasePolicy),
            ] as const,
        ),
      );
      const entry = auditEntry(
        override,
        lockfile,
        directDeps,
        outcomes,
        releasePolicy,
      );
      entries.push(entry);
      process.stdout.write(formatLine(entry, width));
    }
    process.stdout.write("\n");
  }

  const summary = summarize(entries, fix);
  if (summary.fixed) {
    try {
      await writePruned(packageJsonPath, project, entries);
    } catch (e) {
      emitError(e instanceof Error ? e.message : "write error");
      return 2;
    }
  }
  process.stdout.write(formatSummary(summary));
  return exitCodeFor(summary);
}
