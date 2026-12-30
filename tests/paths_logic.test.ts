import { expect, test } from "bun:test";
import {
  importerManifestPath,
  type ProjectPaths,
  projectPaths,
} from "../src/paths_logic.ts";

test.each<[packageJsonPath: string, want: ProjectPaths]>([
  [
    "./package.json",
    {
      dir: ".",
      npmrc: ".npmrc",
      workspaces: [
        { filename: "pnpm-workspace.yaml", path: "pnpm-workspace.yaml" },
        { filename: "aube-workspace.yaml", path: "aube-workspace.yaml" },
      ],
      lockfiles: [
        { filename: "pnpm-lock.yaml", path: "pnpm-lock.yaml" },
        { filename: "aube-lock.yaml", path: "aube-lock.yaml" },
      ],
    },
  ],
  [
    "/日本 a/app/package.json",
    {
      dir: "/日本 a/app",
      npmrc: "/日本 a/app/.npmrc",
      workspaces: [
        {
          filename: "pnpm-workspace.yaml",
          path: "/日本 a/app/pnpm-workspace.yaml",
        },
        {
          filename: "aube-workspace.yaml",
          path: "/日本 a/app/aube-workspace.yaml",
        },
      ],
      lockfiles: [
        { filename: "pnpm-lock.yaml", path: "/日本 a/app/pnpm-lock.yaml" },
        { filename: "aube-lock.yaml", path: "/日本 a/app/aube-lock.yaml" },
      ],
    },
  ],
  [
    "",
    {
      dir: ".",
      npmrc: ".npmrc",
      workspaces: [
        { filename: "pnpm-workspace.yaml", path: "pnpm-workspace.yaml" },
        { filename: "aube-workspace.yaml", path: "aube-workspace.yaml" },
      ],
      lockfiles: [
        { filename: "pnpm-lock.yaml", path: "pnpm-lock.yaml" },
        { filename: "aube-lock.yaml", path: "aube-lock.yaml" },
      ],
    },
  ],
])("projectPaths(%j) is %j", (packageJsonPath, want) => {
  expect(projectPaths(packageJsonPath)).toStrictEqual(want);
});

test.each<[dir: string, importerKey: string, want: string]>([
  // The lockfile names the root package by a dot.
  [".", ".", "package.json"],
  ["app", ".", "app/package.json"],
  ["/app", "packages/a", "/app/packages/a/package.json"],
  // A workspace may take in a package from beside it.
  ["/app", "../lib", "/lib/package.json"],
  ["", "", "package.json"],
])("importerManifestPath(%j, %j) is %j", (dir, importerKey, want) => {
  expect(importerManifestPath(dir, importerKey)).toStrictEqual(want);
});
