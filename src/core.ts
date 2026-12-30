import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";

import { isMissingFile } from "./error-text_logic.ts";
import {
  cannotAccess,
  EXIT_INCOMPLETE,
  entryWidth,
  exitCodeFor,
  fileNotFound,
  formatError,
  formatIgnoredCredentials,
  formatLine,
  formatSectionHeader,
  formatSummary,
  importerNotFound,
  lockfileNotFound,
  NOT_AS_READ,
  SECTION_END,
  type Section,
  sectionsOf,
  summarize,
} from "./format_logic.ts";
import {
  buildWorkspaceDirectDeps,
  type Override,
  type WorkspaceDirectDeps,
  type WorkspaceFilename,
} from "./manifest_logic.ts";
import {
  buildRegistryConfig,
  type RegistryConfig,
  userNpmrcPath,
} from "./npmrc_logic.ts";
import type { Parsed } from "./parsed_logic.ts";
import {
  type Candidate,
  importerManifestPath,
  type ProjectPaths,
  projectPaths,
} from "./paths_logic.ts";
import {
  type AuditEntry,
  auditEntry,
  collectNeededRegistryPackages,
  collectPackagesForOverride,
  type FetchOutcome,
  needsFull,
  targetsOf,
} from "./pipeline_logic.ts";
import { type ParsedProject, parseProject } from "./project_logic.ts";
import {
  createNpmRegistryClient,
  type RegistryClient,
} from "./registry-fetch.ts";
import {
  holdsText,
  type Manifest,
  pruneManifests,
  type Rewrite,
  textOf,
} from "./rewrite_logic.ts";

interface FoundFile<Filename extends string> extends Manifest {
  readonly filename: Filename;
}

interface ProjectFiles {
  readonly packageJson: Manifest;
  readonly workspace: FoundFile<WorkspaceFilename> | null;
  readonly lockfile: Manifest;
}

interface Project extends ParsedProject {
  readonly files: ProjectFiles;
  readonly directDeps: WorkspaceDirectDeps;
  /** The packages whose versions get dated by the release-age policy. */
  readonly targets: ReadonlySet<string>;
  readonly registryConfig: RegistryConfig;
}

function orThrow<T>(parsed: Parsed<T>): T {
  if (parsed.kind === "malformed") {
    throw new Error(parsed.message);
  }
  return parsed.value;
}

async function readBytesIfExists(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch (error) {
    if (isMissingFile(error)) {
      return null;
    }
    throw new Error(cannotAccess("read", path, error), { cause: error });
  }
}

async function readFileIfExists(path: string): Promise<string | null> {
  return textOf(await readBytesIfExists(path));
}

async function checkUnchanged({ path, before }: Rewrite): Promise<void> {
  if (!holdsText(await readBytesIfExists(path), before)) {
    throw new Error(cannotAccess("write", path, NOT_AS_READ));
  }
}

async function writeManifest({ path, content }: Manifest): Promise<void> {
  try {
    await writeFile(path, content);
  } catch (error) {
    throw new Error(cannotAccess("write", path, error), { cause: error });
  }
}

/** No file is written unless each of them is still as it was read. */
async function writeManifests(rewrites: readonly Rewrite[]): Promise<void> {
  for (const rewrite of rewrites) {
    await checkUnchanged(rewrite);
  }
  for (const rewrite of rewrites) {
    await writeManifest(rewrite);
  }
}

async function findFirstExisting<Filename extends string>(
  candidates: readonly Candidate<Filename>[],
): Promise<FoundFile<Filename> | null> {
  for (const { filename, path } of candidates) {
    const content = await readFileIfExists(path);
    if (content !== null) {
      return { filename, path, content };
    }
  }
  return null;
}

async function readImporter(
  lockfileDir: string,
  importerKey: string,
): Promise<readonly [importerKey: string, content: string]> {
  const path = importerManifestPath(lockfileDir, importerKey);
  const content = await readFileIfExists(path);
  // Judged without this package's ranges, an override it needs would look
  // unused, and the lockfile has the override in their place.
  if (content === null) {
    throw new Error(importerNotFound(path, importerKey));
  }
  return [importerKey, content];
}

async function readWorkspaceDirectDeps(
  lockfileDir: string,
  importerPaths: readonly string[],
): Promise<WorkspaceDirectDeps> {
  const importers = await Promise.all(
    importerPaths.map((importerKey) => readImporter(lockfileDir, importerKey)),
  );
  return orThrow(buildWorkspaceDirectDeps(new Map(importers)));
}

async function readRegistryConfig({
  npmrc,
}: ProjectPaths): Promise<RegistryConfig> {
  const env = process.env;
  const [projectNpmrc, userNpmrc] = await Promise.all([
    readFileIfExists(npmrc),
    readFileIfExists(userNpmrcPath(env, homedir())),
  ]);
  return orThrow(buildRegistryConfig({ env, projectNpmrc, userNpmrc }));
}

async function readProjectFiles(
  packageJsonPath: string,
  paths: ProjectPaths,
): Promise<ProjectFiles> {
  const packageJson = await readFileIfExists(packageJsonPath);
  if (packageJson === null) {
    throw new Error(fileNotFound(packageJsonPath));
  }
  const workspace = await findFirstExisting(paths.workspaces);
  const lockfile = await findFirstExisting(paths.lockfiles);
  if (lockfile === null) {
    throw new Error(lockfileNotFound(paths));
  }
  return {
    packageJson: { path: packageJsonPath, content: packageJson },
    workspace,
    lockfile,
  };
}

async function readProject(packageJsonPath: string): Promise<Project> {
  const paths = projectPaths(packageJsonPath);
  const files = await readProjectFiles(packageJsonPath, paths);
  const parsed = orThrow(parseProject(files, new Date()));
  const { importerPaths } = parsed.lockfile;
  return {
    ...parsed,
    files,
    directDeps: await readWorkspaceDirectDeps(paths.dir, importerPaths),
    targets: targetsOf(parsed.overrides),
    registryConfig: await readRegistryConfig(paths),
  };
}

async function fetchMetadata(
  client: RegistryClient,
  name: string,
  { targets, releasePolicy }: Project,
): Promise<FetchOutcome> {
  const outcome = await client.fetchPackage(name, "abbreviated");
  return needsFull(outcome, name, targets, releasePolicy)
    ? client.fetchPackage(name, "full")
    : outcome;
}

async function reportFailedFetch(
  client: RegistryClient,
  name: string,
  project: Project,
): Promise<void> {
  const outcome = await fetchMetadata(client, name, project);
  if (outcome.kind === "failed") {
    process.stderr.write(formatError(outcome.message));
  }
}

async function auditOverride(
  client: RegistryClient,
  override: Override,
  project: Project,
): Promise<AuditEntry> {
  const { lockfile, directDeps, releasePolicy } = project;
  const outcomes = await Promise.all(
    collectPackagesForOverride(override, lockfile).map(
      async (name) =>
        [name, await fetchMetadata(client, name, project)] as const,
    ),
  );
  return auditEntry(override, lockfile, directDeps, outcomes, releasePolicy);
}

async function auditSection(
  client: RegistryClient,
  { source, overrides }: Section,
  project: Project,
): Promise<readonly AuditEntry[]> {
  process.stdout.write(formatSectionHeader(source, overrides.length));
  const width = entryWidth(overrides);
  const entries: AuditEntry[] = [];
  for (const override of overrides) {
    const entry = await auditOverride(client, override, project);
    process.stdout.write(formatLine(entry, width));
    entries.push(entry);
  }
  process.stdout.write(SECTION_END);
  return entries;
}

async function auditProject(project: Project): Promise<readonly AuditEntry[]> {
  const { overrides, lockfile, registryConfig } = project;
  const client = createNpmRegistryClient(registryConfig);
  // Start every fetch at once; the client asks for each package only once, so
  // output can stream in entry order and wait only for what each entry needs.
  // A failed fetch is reported once here; the entries that needed it are
  // marked [ERROR] as they stream.
  for (const name of collectNeededRegistryPackages(overrides, lockfile)) {
    void reportFailedFetch(client, name, project);
  }
  const audited: (readonly AuditEntry[])[] = [];
  for (const section of sectionsOf(overrides)) {
    audited.push(await auditSection(client, section, project));
  }
  return audited.flat();
}

async function audit(packageJsonPath: string, fix: boolean): Promise<number> {
  const project = await readProject(packageJsonPath);
  process.stderr.write(
    formatIgnoredCredentials(project.registryConfig.ignored),
  );
  const entries = await auditProject(project);
  const summary = summarize(entries, fix);
  if (summary.fixed) {
    const { packageJson, workspace } = project.files;
    await writeManifests(
      orThrow(pruneManifests(packageJson, workspace, entries)),
    );
  }
  process.stdout.write(formatSummary(summary));
  return exitCodeFor(summary);
}

export async function runAudit(
  packageJsonPath: string,
  fix: boolean,
): Promise<number> {
  try {
    return await audit(packageJsonPath, fix);
  } catch (error) {
    process.stderr.write(formatError(error));
    return EXIT_INCOMPLETE;
  }
}
