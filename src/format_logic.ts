import type { Status } from "./analyze_logic.ts";
import { errorText } from "./error-text_logic.ts";
import type { Override, OverrideSource } from "./manifest_logic.ts";
import type { ProjectPaths } from "./paths_logic.ts";
import type { AuditEntry } from "./pipeline_logic.ts";

export const LABELS = {
  prune: "[PRUNE]",
  keep: "[KEEP] ",
  skip: "[SKIP] ",
  error: "[ERROR]",
} as const;

export const SOURCE_ORDER: readonly OverrideSource[] = [
  "package.json:overrides",
  "package.json:pnpm.overrides",
  "package.json:aube.overrides",
  "package.json:resolutions",
  "pnpm-workspace.yaml",
  "aube-workspace.yaml",
];

export interface Section {
  readonly source: OverrideSource;
  readonly overrides: readonly Override[];
}

/** The overrides under the location each is written in, in output order. */
export function sectionsOf(overrides: readonly Override[]): readonly Section[] {
  return SOURCE_ORDER.map((source) => ({
    source,
    overrides: overrides.filter((o) => o.source === source),
  })).filter((section) => section.overrides.length > 0);
}

export function entryDisplay(override: Override): string {
  return `${override.key} ${override.spec}`;
}

export function entryWidth(overrides: readonly Override[]): number {
  return overrides.reduce(
    (width, override) => Math.max(width, entryDisplay(override).length),
    0,
  );
}

// The package managers that read each location, as of pnpm 10 to 12 and aube
// 2. An entry in a location a manager skips is audited the same way, but it
// has no effect under that manager, which the verdict alone does not show.
const SOURCE_NOTES: Readonly<Record<OverrideSource, string | null>> = {
  "package.json:overrides": "Only aube reads this location.",
  "package.json:pnpm.overrides": "pnpm 11 and later do not read this location.",
  "package.json:aube.overrides": "Only aube reads this location.",
  "package.json:resolutions": "pnpm 11 and later do not read this location.",
  "pnpm-workspace.yaml": null,
  "aube-workspace.yaml": "Only aube reads this location.",
};

export function formatSectionHeader(
  source: OverrideSource,
  count: number,
): string {
  const note = SOURCE_NOTES[source];
  const header = `=== ${source} (${count} ${entryWord(count)}) ===\n`;
  return note === null ? header : `${header}Note: ${note}\n`;
}

/** A line of warning for each credential, by its key. */
export function formatIgnoredCredentials(keys: readonly string[]): string {
  return keys
    .map(
      (key) =>
        `warning: ignored ${key} in the project's .npmrc, where environment variables are not expanded; set it in the user's .npmrc\n`,
    )
    .join("");
}

export function formatError(thrown: unknown): string {
  return `error: ${errorText(thrown)}\n`;
}

export function fileNotFound(path: string): string {
  return `file not found: ${path}`;
}

export function importerNotFound(path: string, importerKey: string): string {
  return `${fileNotFound(path)} (the lockfile lists ${importerKey})`;
}

export function lockfileNotFound({ dir, lockfiles }: ProjectPaths): string {
  const names = lockfiles.map(({ filename }) => filename).join(", ");
  return `no lockfile found in ${dir} (looked for ${names})`;
}

export function cannotAccess(
  action: "read" | "write",
  path: string,
  thrown: unknown,
): string {
  return `cannot ${action} ${path}: ${errorText(thrown)}`;
}

/** Why a file that was read is not written. */
export const NOT_AS_READ =
  "it has changed since it was read, or is not UTF-8 text";

/** Verdicts are lined up as far as this column, which no screen goes past. */
const WIDEST_COLUMN = 1000;

export function formatLine(entry: AuditEntry, width: number): string {
  const label = LABELS[entry.result.status];
  const display = entryDisplay(entry.override).padEnd(
    Math.min(width, WIDEST_COLUMN),
  );
  return `${label} ${display}  ${entry.result.value}\n`;
}

/** What follows the last entry of a section. */
export const SECTION_END = "\n";

export interface SummaryOptions {
  readonly prunableCount: number;
  readonly errorCount: number;
  /** Whether entries were pruned; false when none was prunable. */
  readonly fixed: boolean;
}

export function summarize(
  entries: readonly AuditEntry[],
  fix: boolean,
): SummaryOptions {
  const countOf = (status: Status) =>
    entries.filter(({ result }) => result.status === status).length;
  const prunableCount = countOf("prune");
  return {
    prunableCount,
    errorCount: countOf("error"),
    fixed: fix && prunableCount > 0,
  };
}

export function entryWord(count: number): string {
  return count === 1 ? "entry" : "entries";
}

export function formatSummary(opts: SummaryOptions): string {
  const lines: string[] = [];
  if (opts.fixed) {
    lines.push(
      `Pruned ${opts.prunableCount} ${entryWord(opts.prunableCount)}.`,
    );
  } else if (opts.prunableCount > 0) {
    lines.push("Run with --fix to prune entries marked [PRUNE].");
  } else {
    lines.push("No prunable entries found.");
  }
  if (opts.errorCount > 0) {
    lines.push(
      `${opts.errorCount} ${entryWord(opts.errorCount)} could not be evaluated.`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/** The exit code when the audit, or a part of it, could not be done. */
export const EXIT_INCOMPLETE = 2;

// An entry that could not be evaluated means the audit is incomplete, which
// outranks everything else: a clean-looking run that skipped its checks must
// not pass CI.
export function exitCodeFor(opts: SummaryOptions): number {
  if (opts.errorCount > 0) {
    return EXIT_INCOMPLETE;
  }
  if (opts.prunableCount > 0 && !opts.fixed) {
    return 1;
  }
  return 0;
}

export function formatVersion(version: string): string {
  return `pnpm-override-prune ${version}\n`;
}

export function formatHelp(): string {
  return [
    "Usage: pnpm-override-prune [path] [options]",
    "",
    "Detect prunable pnpm.overrides entries by checking the npm registry",
    "against the local pnpm-lock.yaml / aube-lock.yaml.",
    "",
    "Arguments:",
    "  path           Path to package.json (default: ./package.json)",
    "",
    "Options:",
    "  --fix          Remove prunable entries in place",
    "  -v, --version  Print the version and exit",
    "  -h, --help     Print this help and exit",
    "",
  ].join("\n");
}
