import { describe, expect, it } from "bun:test";
import type { Override } from "../src/manifest.ts";
import { parseProject } from "../src/project.ts";

const NOW = new Date("2026-01-10T00:00:00Z");
const LOCKFILE = "lockfileVersion: '9.0'\nimporters:\n  packages/app: {}\n";

describe("parseProject", () => {
  it("gathers the overrides of both manifests under the location each is written in", () => {
    for (const inPackageJson of [false, true]) {
      const packageJson = JSON.stringify(
        inPackageJson ? { overrides: { foo: "1.0.0" } } : {},
      );
      const fromPackageJson: readonly Override[] = inPackageJson
        ? [{ key: "foo", spec: "1.0.0", source: "package.json:overrides" }]
        : [];
      const withoutWorkspace = parseProject(
        { packageJson, workspace: null, lockfile: LOCKFILE },
        NOW,
      );
      expect(withoutWorkspace.overrides).toEqual(fromPackageJson);
      expect(withoutWorkspace.lockfile.importerPaths).toEqual(["packages/app"]);
      for (const filename of [
        "pnpm-workspace.yaml",
        "aube-workspace.yaml",
      ] as const) {
        const { overrides, lockfile } = parseProject(
          {
            packageJson,
            workspace: { filename, content: "overrides:\n  foo: 2.0.0\n" },
            lockfile: LOCKFILE,
          },
          NOW,
        );
        expect(overrides).toEqual([
          ...fromPackageJson,
          { key: "foo", spec: "2.0.0", source: filename },
        ]);
        expect(lockfile.importerPaths).toEqual(["packages/app"]);
      }
    }
  });

  it("dates the release-age cutoff from now, by the workspace's setting or pnpm's default of one day", () => {
    const cases = [
      [null, "2026-01-09T00:00:00Z"],
      ["packages: []\n", "2026-01-09T00:00:00Z"],
      ["minimumReleaseAge: 60\n", "2026-01-09T23:00:00Z"],
      ["minimumReleaseAge: 0\n", null],
    ] as const;
    for (const [content, cutoff] of cases) {
      const { releasePolicy } = parseProject(
        {
          packageJson: "{}",
          workspace:
            content === null
              ? null
              : { filename: "pnpm-workspace.yaml", content },
          lockfile: LOCKFILE,
        },
        NOW,
      );
      expect(releasePolicy.cutoff).toEqual(
        cutoff === null ? null : new Date(cutoff),
      );
    }
  });

  it("rejects the project when any one of its files is malformed", () => {
    const sound = {
      packageJson: "{}",
      workspace: { filename: "pnpm-workspace.yaml", content: "{}" },
      lockfile: LOCKFILE,
    } as const;
    expect(() => parseProject(sound, NOW)).not.toThrow();
    for (const broken of [
      { packageJson: "{" },
      { workspace: { ...sound.workspace, content: "{" } },
      { lockfile: "{" },
    ]) {
      expect(() => parseProject({ ...sound, ...broken }, NOW)).toThrow();
    }
  });
});
