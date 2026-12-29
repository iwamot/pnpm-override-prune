import { describe, expect, it } from "bun:test";
import type { Lockfile, ParentRequirement } from "../src/lockfile.ts";
import type {
  DirectDep,
  Override,
  WorkspaceDirectDeps,
} from "../src/manifest.ts";
import {
  auditEntry,
  collectNeededRegistryPackages,
  collectPackagesForOverride,
  evaluateOverride,
  type FetchOutcome,
  gatherSpecsForTarget,
  leaveShared,
  needsFull,
  packagesForTarget,
  parentSourceOf,
  protocolOf,
  registryDataOf,
  skipReasonToValue,
  targetOf,
  targetsOf,
} from "../src/pipeline.ts";
import type { PackageMetadata, PackageVersionMeta } from "../src/registry.ts";
import {
  createReleasePolicy,
  DEFAULT_RELEASE_AGE_SETTINGS,
} from "../src/release-age.ts";

function makeLockfile(args: {
  transitive?: Record<
    string,
    readonly { parent: string; resolved: string; anyVersionPeer?: boolean }[]
  >;
  installed?: Record<string, Record<string, string>>;
  importers?: readonly string[];
}): Lockfile {
  const transMap = new Map<string, ParentRequirement[]>();
  for (const [target, parents] of Object.entries(args.transitive ?? {})) {
    transMap.set(
      target,
      parents.map((p) => ({
        parentKey: p.parent,
        resolvedVersion: p.resolved,
        isAnyVersionPeer: p.anyVersionPeer ?? false,
      })),
    );
  }
  return {
    version: "9.0",
    importerPaths: args.importers ?? ["."],
    importerVersions: new Map(
      Object.entries(args.installed ?? {}).map(([path, versions]) => [
        path,
        new Map(Object.entries(versions)),
      ]),
    ),
    transitiveParents: transMap,
  };
}

function makeWorkspaceDirectDeps(
  args: Record<string, string>,
): WorkspaceDirectDeps {
  const map = new Map<string, DirectDep[]>();
  for (const [name, spec] of Object.entries(args)) {
    map.set(name, [{ importerKey: ".", depType: "dependencies", spec }]);
  }
  return map;
}

const NO_DIRECT: WorkspaceDirectDeps = new Map();

function makeMetadata(
  name: string,
  versions: Record<string, Record<string, string>>,
  publishedAt: Record<string, string> | null = null,
): PackageMetadata {
  const map = new Map<string, PackageVersionMeta>();
  for (const [version, deps] of Object.entries(versions)) {
    map.set(version, {
      version,
      dependencies: new Map(Object.entries(deps)),
      deprecated: false,
    });
  }
  return {
    name,
    versions: map,
    latest: null,
    modified: null,
    publishedAt:
      publishedAt === null
        ? null
        : new Map(
            Object.entries(publishedAt).map(([v, t]) => [v, new Date(t)]),
          ),
  };
}

const PKG_OVERRIDE = (key: string, spec: string): Override => ({
  key,
  spec,
  source: "package.json:pnpm.overrides",
});

// What pnpm and aube write after a parent's name in a snapshot key when the
// parent is not from the registry.
const SOURCES = [
  "https://codeload.github.com/a/foo/tar.gz/68588c0",
  "https://user@host.example/foo-1.0.0.tgz",
  "git+ssh://git@github.com/a/foo.git#68588c0",
  "git+https://host.example/a/foo.git#68588c0",
  "file:vendor/foo",
  "file:vendor/foo-1.0.0.tgz",
  "file:./vendor/foo",
];
const IMPORTERS = [".", "packages/a", "apps/b"];

describe("parentSourceOf", () => {
  it("reads a version from the registry, a workspace directory from the workspace, and nothing else", () => {
    for (const name of ["foo", "@s/foo"]) {
      for (const paths of [IMPORTERS, IMPORTERS.toReversed()]) {
        for (const version of ["0.0.0", "1.2.3", "2.0.0-rc.1+build.7"]) {
          expect(parentSourceOf({ name, version }, paths)).toBe("registry");
        }
        for (const path of paths) {
          const version = `file:${path}`;
          expect(parentSourceOf({ name, version }, paths)).toBe("workspace");
          expect(parentSourceOf({ name, version }, [])).toBe("unreadable");
        }
        for (const version of [
          ...SOURCES,
          "file:packages",
          "file:packages/a/vendor",
        ]) {
          expect(parentSourceOf({ name, version }, paths)).toBe("unreadable");
        }
      }
    }
  });
});

describe("parents that are not from the registry", () => {
  // The registry has packages by the same names, which are other packages.
  const registry = new Map<string, PackageMetadata | null>([
    ["target", makeMetadata("target", { "1.0.0": {}, "2.0.0": {} })],
    ["reg", makeMetadata("reg", { "1.0.0": { target: "^2.0.0" } })],
    ["foo", makeMetadata("foo", { "1.0.0": { target: "^1.0.0" } })],
    ["@s/bar", null],
  ]);
  const contexts = [
    { registryParent: false, direct: NO_DIRECT, specs: [] },
    {
      registryParent: true,
      direct: makeWorkspaceDirectDeps({ target: ">=2.0.0" }),
      specs: [">=2.0.0", "^2.0.0"],
    },
  ];

  it("leave the target to its author, each named once, whatever else constrains it", () => {
    for (const first of SOURCES) {
      for (const second of SOURCES) {
        for (const peers of ["", "(peer@1.0.0)"]) {
          for (const { registryParent, direct, specs } of contexts) {
            const lockfile = makeLockfile({
              importers: IMPORTERS,
              transitive: {
                target: [
                  `foo@${first}${peers}`,
                  `@s/bar@${second}${peers}`,
                  `foo@${second}${peers}`,
                  ...(registryParent ? ["reg@1.0.0"] : []),
                ].map((parent) => ({ parent, resolved: "2.0.0" })),
              },
            });
            const gathered = gatherSpecsForTarget(
              "target",
              lockfile,
              direct,
              registry,
            );
            expect(gathered.requirements.map(({ spec }) => spec)).toEqual(
              specs,
            );
            expect(gathered.unreadableParents).toEqual(["foo", "@s/bar"]);
            expect(packagesForTarget("target", lockfile)).toEqual(
              registryParent ? ["target", "reg"] : ["target"],
            );
            for (const key of ["target", "target@<2.0.0"]) {
              expect(
                evaluateOverride(
                  PKG_OVERRIDE(key, ">=2.0.0"),
                  lockfile,
                  direct,
                  registry,
                ),
              ).toEqual({
                status: "skip",
                value: "(constrained by foo, @s/bar, range unknown)",
              });
            }
          }
        }
      }
    }
  });

  it("do not stand in the way when they are workspace packages, whose own specs are read", () => {
    for (const path of IMPORTERS) {
      for (const [spec, status] of [
        [null, "prune"],
        ["^2.0.0", "prune"],
        ["^1.0.0", "keep"],
      ] as const) {
        const lockfile = makeLockfile({
          importers: IMPORTERS,
          transitive: {
            target: [
              { parent: `foo@file:${path}(peer@1.0.0)`, resolved: "2.0.0" },
            ],
          },
        });
        const direct = spec === null ? {} : { target: spec };
        expect(
          evaluateOverride(
            PKG_OVERRIDE("target", ">=2.0.0"),
            lockfile,
            makeWorkspaceDirectDeps(direct),
            registry,
          ).status,
        ).toBe(status);
      }
    }
  });
});

describe("parents whose metadata does not list the target", () => {
  // packageExtensions and .pnpmfile hooks add dependencies that the lockfile
  // has and the registry does not.
  it("leave the target to its author, each named once, whatever else constrains it", () => {
    const listed: Record<string, Record<string, string>> = {
      none: {},
      other: { unrelated: "^1.0.0" },
      "@s/similar": { "@s/target": "^1.0.0", "target-x": "^1.0.0" },
    };
    const registry = new Map<string, PackageMetadata | null>([
      ["target", makeMetadata("target", { "2.0.0": {} })],
      ["lists", makeMetadata("lists", { "1.0.0": { target: "^2.0.0" } })],
      ...Object.entries(listed).map(
        ([name, deps]) =>
          [name, makeMetadata(name, { "1.0.0": deps, "2.0.0": deps })] as const,
      ),
    ]);
    const names = Object.keys(listed);
    for (let mask = 0; mask < 2 ** names.length; mask++) {
      const extended = names.filter((_, index) => (mask & (1 << index)) !== 0);
      for (const others of [[], ["lists@1.0.0"]]) {
        for (const direct of [
          NO_DIRECT,
          makeWorkspaceDirectDeps({ target: "^2.0.0" }),
        ]) {
          const parents = [
            ...extended.map((name) => `${name}@1.0.0`),
            ...others,
            ...extended.map((name) => `${name}@2.0.0(peer@1.0.0)`),
          ];
          const lockfile = makeLockfile({
            transitive: {
              target: parents.map((parent) => ({ parent, resolved: "2.0.0" })),
            },
          });
          const evaluated = evaluateOverride(
            PKG_OVERRIDE("target", ">=2.0.0"),
            lockfile,
            direct,
            registry,
          );
          expect(
            gatherSpecsForTarget("target", lockfile, direct, registry)
              .unreadableParents,
          ).toEqual(extended);
          expect(evaluated.status).toBe(
            extended.length === 0 ? "prune" : "skip",
          );
          if (extended.length > 0) {
            expect(evaluated.value).toBe(
              `(constrained by ${extended.join(", ")}, range unknown)`,
            );
          }
        }
      }
    }
  });
});

describe("parents that the registry does not show", () => {
  // Without access, a registry answers 404 for a private package. One that has
  // the package may lack the version: unpublished since, or not yet mirrored.
  const asking = { target: "^2.0.0" };
  const registry = new Map<string, PackageMetadata | null>([
    ["target", makeMetadata("target", { "1.0.0": {}, "2.0.0": {} })],
    ["foo", makeMetadata("foo", { "1.0.0": asking, "2.0.1": asking })],
    ["@s/foo", makeMetadata("@s/foo", { "1.0.0": asking })],
    ["emptied", makeMetadata("emptied", {})],
  ]);
  const shown = ["foo@1.0.0", "@s/foo@1.0.0(peer@1.0.0)"];
  const hidden = [
    ["private@1.0.0", "private"],
    ["@s/private@1.0.0(peer@1.0.0)", "@s/private"],
    ["foo@2.0.0", "foo"],
    ["foo@1.0.0-rc.1", "foo"],
    ["@s/foo@3.0.0(peer@1.0.0)", "@s/foo"],
    ["emptied@1.0.0", "emptied"],
  ] as const;

  it("leave the target to its author, each named once, whatever else constrains it", () => {
    for (let mask = 0; mask < 2 ** hidden.length; mask++) {
      const selected = hidden.filter((_, index) => (mask & (1 << index)) !== 0);
      const names = Array.from(new Set(selected.map(([, name]) => name)));
      for (const others of [[], shown]) {
        for (const direct of [
          NO_DIRECT,
          makeWorkspaceDirectDeps({ target: "^2.0.0" }),
        ]) {
          const lockfile = makeLockfile({
            transitive: {
              target: [...others, ...selected.map(([parent]) => parent)].map(
                (parent) => ({ parent, resolved: "2.0.0" }),
              ),
            },
          });
          for (const key of ["target", "target@<3.0.0"]) {
            const { status, value } = evaluateOverride(
              PKG_OVERRIDE(key, ">=2.0.0"),
              lockfile,
              direct,
              registry,
            );
            expect(status).toBe(names.length === 0 ? "prune" : "skip");
            if (names.length > 0) {
              expect(value).toBe(
                `(constrained by ${names.join(", ")}, range unknown)`,
              );
            }
          }
        }
      }
    }
  });
});

describe("parents that take the target as a peer of any version", () => {
  it("are judged by that, whether or not the registry has them", () => {
    const registry = new Map<string, PackageMetadata | null>([
      ["target", makeMetadata("target", { "1.0.0": {}, "2.0.0": {} })],
      ["foo", makeMetadata("foo", { "1.0.0": {} })],
    ]);
    for (const version of ["1.0.0", "9.9.9", ...SOURCES]) {
      for (const [spec, status] of [
        [">=1.0.0", "prune"],
        [">=2.0.0", "prune"],
        [">=3.0.0", "keep"],
        // A later 3.0.0 would satisfy the peer and not the override.
        [">=2.0.0 <3.0.0", "keep"],
      ] as const) {
        const lockfile = makeLockfile({
          transitive: {
            target: [
              {
                parent: `foo@${version}`,
                resolved: "2.0.0",
                anyVersionPeer: true,
              },
            ],
          },
        });
        expect(
          gatherSpecsForTarget("target", lockfile, NO_DIRECT, registry),
        ).toEqual({
          requirements: [{ spec: "*", installed: "2.0.0" }],
          unresolvableSpecs: [],
          unreadableParents: [],
        });
        expect(
          evaluateOverride(
            PKG_OVERRIDE("target", spec),
            lockfile,
            NO_DIRECT,
            registry,
          ).status,
        ).toBe(status);
      }
    }
  });
});

describe("gatherSpecsForTarget", () => {
  it("collects each target's direct and transitive constraints while separating specs it cannot resolve", () => {
    const directCases = [
      { spec: "^1.0.0", protocol: false },
      { spec: "workspace:*", protocol: true },
      { spec: "catalog:", protocol: true },
      { spec: "latest", protocol: false },
    ];
    const parentCases = [
      { name: "@scope/parent", version: "1.0.0", spec: "^1.0.0" },
      { name: "parentB", version: "2.0.0", spec: "<3.0.0" },
      { name: "parentC", version: "3.0.0", spec: "npm:other@^1.0.0" },
    ];
    for (const target of ["foo", "@scope/target"]) {
      for (const decoration of ["", "(peer@4.0.0)"]) {
        const registry = new Map(
          parentCases.map(
            ({ name, version, spec }) =>
              [
                name,
                makeMetadata(name, {
                  [version]: { [target]: spec, unrelated: "^9.0.0" },
                }),
              ] as const,
          ),
        );
        for (
          let directMask = 0;
          directMask < 2 ** directCases.length;
          directMask++
        ) {
          const selectedDirect = directCases.filter(
            (_, index) => (directMask & (1 << index)) !== 0,
          );
          const direct = new Map<string, DirectDep[]>([
            [
              target,
              selectedDirect.map(({ spec }, index) => ({
                importerKey: `packages/${index}`,
                depType: "dependencies",
                spec,
              })),
            ],
          ]);
          for (
            let parentMask = 0;
            parentMask < 2 ** parentCases.length;
            parentMask++
          ) {
            const selectedParents = parentCases.filter(
              (_, index) => (parentMask & (1 << index)) !== 0,
            );
            const lockfile = makeLockfile({
              // The first importer alone has a recorded version.
              installed: { "packages/0": { [target]: "4.0.0" } },
              transitive: {
                [target]: selectedParents.map(({ name, version }) => ({
                  parent: `${name}@${version}${decoration}`,
                  resolved: "5.0.0",
                })),
              },
            });
            const actual = gatherSpecsForTarget(
              target,
              lockfile,
              direct,
              registry,
            );
            const all = [
              ...selectedDirect.map(({ spec, protocol }, index) => ({
                spec,
                installed: index === 0 ? "4.0.0" : null,
                resolvable: !protocol,
              })),
              ...selectedParents.map(({ spec }) => ({
                spec,
                installed: "5.0.0",
                resolvable: !spec.startsWith("npm:"),
              })),
            ];
            expect(actual).toEqual({
              requirements: all
                .filter(({ resolvable }) => resolvable)
                .map(({ spec, installed }) => ({ spec, installed })),
              unresolvableSpecs: all
                .filter(({ resolvable }) => !resolvable)
                .map(({ spec }) => spec),
              unreadableParents: [],
            });
            expect(
              gatherSpecsForTarget("absent", lockfile, direct, registry),
            ).toEqual({
              requirements: [],
              unresolvableSpecs: [],
              unreadableParents: [],
            });
          }
        }
      }
    }
  });

  it("reads no constraint from a parent without its metadata, and still reads the others", () => {
    const unusable = [
      "broken",
      "missing@1.0.0",
      "failed@1.0.0",
      "wrong-version@9.9.9",
    ];
    const registry = new Map<string, PackageMetadata | null>([
      ["valid", makeMetadata("valid", { "1.0.0": { target: "^2.0.0" } })],
      ["broken", makeMetadata("broken", { "1.0.0": { target: ">=99.0.0" } })],
      ["failed", null],
      [
        "wrong-version",
        makeMetadata("wrong-version", { "1.0.0": { target: ">=99.0.0" } }),
      ],
    ]);
    for (let mask = 0; mask < 2 ** unusable.length; mask++) {
      const selected = unusable.filter(
        (_, index) => (mask & (1 << index)) !== 0,
      );
      for (const withUsable of [false, true]) {
        const parents = withUsable ? [...selected, "valid@1.0.0"] : selected;
        const direct: WorkspaceDirectDeps = withUsable
          ? new Map([
              [
                "target",
                [
                  { importerKey: ".", depType: "dependencies", spec: "^3.0.0" },
                  {
                    importerKey: "packages/a",
                    depType: "dependencies",
                    spec: "workspace:*",
                  },
                ],
              ],
            ])
          : NO_DIRECT;
        for (const ordered of [parents, parents.toReversed()]) {
          const lockfile = makeLockfile({
            transitive: {
              target: ordered.map((parent) => ({ parent, resolved: "1.0.0" })),
            },
          });
          const actual = gatherSpecsForTarget(
            "target",
            lockfile,
            direct,
            registry,
          );
          expect(new Set(actual.requirements.map(({ spec }) => spec))).toEqual(
            new Set(withUsable ? ["^3.0.0", "^2.0.0"] : []),
          );
          expect(new Set(actual.unresolvableSpecs)).toEqual(
            new Set(withUsable ? ["workspace:*"] : []),
          );
        }
      }
    }
  });
});

describe("evaluateOverride", () => {
  it("preserves skip reasons before consulting registry outcomes or dependency constraints", () => {
    const cases = [
      ["foo>bar", ">=1.0.0", "(nested key)"],
      ["foo@latest", ">=1.0.0", "(unsupported selector)"],
      ["foo", "catalog:default", "(protocol spec)"],
      ["foo", "next", "(unsupported spec)"],
    ] as const;
    const lockfile = makeLockfile({
      transitive: {
        foo: [{ parent: "parent@1.0.0", resolved: "1.0.0" }],
      },
    });
    const registries = [
      new Map<string, PackageMetadata | null>(),
      new Map<string, PackageMetadata | null>([
        ["foo", makeMetadata("foo", { "1.0.0": {} })],
        ["parent", makeMetadata("parent", { "1.0.0": { foo: "^1.0.0" } })],
      ]),
      new Map<string, PackageMetadata | null>([
        ["foo", null],
        ["parent", null],
      ]),
    ];
    for (const [key, spec, value] of cases) {
      for (const registry of registries) {
        for (const direct of [
          NO_DIRECT,
          makeWorkspaceDirectDeps({ foo: "workspace:*" }),
        ]) {
          expect(
            evaluateOverride(
              PKG_OVERRIDE(key, spec),
              lockfile,
              direct,
              registry,
            ),
          ).toEqual({ status: "skip", value });
        }
      }
    }
  });

  it("reports every relevant fetch failure before issuing a verdict and ignores unrelated failures", () => {
    const parents = ["parentA", "@scope/parentB"];
    const contexts = [
      ["^1.0.0", NO_DIRECT, { status: "prune", value: "1.2.0" }],
      [
        "^1.0.0",
        makeWorkspaceDirectDeps({ foo: "workspace:*" }),
        { status: "skip", value: "(constrained by workspace: spec)" },
      ],
    ] as const;
    for (let mask = 0; mask < 8; mask++) {
      const failedNames = new Set(
        ["foo", ...parents].filter((_, index) => (mask & (1 << index)) !== 0),
      );
      for (const ordered of [parents, parents.toReversed()]) {
        const lockfile = makeLockfile({
          transitive: {
            foo: ordered.map((name) => ({
              parent: `${name}@1.0.0`,
              resolved: "1.0.0",
            })),
          },
        });
        for (const [parentSpec, direct, verdict] of contexts) {
          const registry = new Map<string, PackageMetadata | null>([
            ["foo", makeMetadata("foo", { "1.0.0": {}, "1.2.0": {} })],
            ...parents.map(
              (name) =>
                [
                  name,
                  makeMetadata(name, {
                    "1.0.0": { foo: parentSpec },
                  }),
                ] as const,
            ),
            ["unrelated", null],
          ]);
          for (const name of failedNames) {
            registry.set(name, null);
          }
          const failures = ["foo", ...ordered].filter((name) =>
            failedNames.has(name),
          );
          const expected =
            failures.length === 0
              ? verdict
              : {
                  status: "error" as const,
                  value: `(fetch failed: ${failures.join(", ")})`,
                };
          expect(
            evaluateOverride(
              PKG_OVERRIDE("foo", ">=1.0.0"),
              lockfile,
              direct,
              registry,
            ),
          ).toEqual(expected);
        }
      }
    }
  });

  it("reports a target the registry does not know whenever a constraint applies to it", () => {
    for (const constraint of ["^1.0.0", ">=0.1.0", "latest", "1.0.0"]) {
      for (const key of ["foo", "foo@<2.0.0"]) {
        for (const viaParent of [false, true]) {
          const result = evaluateOverride(
            PKG_OVERRIDE(key, ">=1.0.0"),
            makeLockfile(
              viaParent
                ? {
                    transitive: {
                      foo: [{ parent: "parentA@1.0.0", resolved: "1.0.0" }],
                    },
                  }
                : {},
            ),
            viaParent
              ? NO_DIRECT
              : makeWorkspaceDirectDeps({ foo: constraint }),
            new Map([
              [
                "parentA",
                makeMetadata("parentA", { "1.0.0": { foo: constraint } }),
              ],
            ]),
          );
          // No selector applies to `latest`, so nothing is left to resolve.
          expect(result).toEqual(
            constraint === "latest" && key !== "foo"
              ? { status: "prune", value: "(selector miss)" }
              : { status: "error", value: "(registry miss)" },
          );
        }
      }
    }
  });

  it("leaves overrides with an unresolvable constraint for review and lists each protocol once in encounter order", () => {
    const protocols = [
      ["catalog:default", "catalog:"],
      ["workspace:*", "workspace:"],
      ["file:../a[1]/日本語*?", "file:"],
      ["link:../a:b", "link:"],
      ["portal:../local", "portal:"],
      ["npm:@scope/pkg@^2.0.0", "npm:"],
      ["github:user/repo", "github:"],
      ["git:repo", "git:"],
      ["git+ssh://host/repo.git", "git+ssh:"],
      ["http://host/pkg.tgz", "http:"],
      ["https://host/pkg.tgz", "https:"],
      ["user/repo", "user/repo"],
      ["next", "next"],
    ] as const;
    for (const first of protocols) {
      for (const second of [null, ...protocols]) {
        const pair = second === null ? [first] : [first, second];
        for (const ordered of [pair, pair.toReversed()]) {
          const labels = ordered.map(([, label]) => label);
          const expectedLabels =
            labels[0] === labels[1] ? labels.slice(0, 1) : labels;
          for (const [hasOtherConstraints, key] of [
            [false, "target"],
            [false, "target@<2.0.0"],
            [true, "target"],
            [true, "target@<2.0.0"],
          ] as const) {
            const specs: string[] = [...ordered, ...ordered].map(
              ([spec]) => spec,
            );
            if (hasOtherConstraints) {
              specs.unshift("^2.0.0");
            }
            const direct: WorkspaceDirectDeps = new Map([
              [
                "target",
                specs.map((spec, index) => ({
                  importerKey: `packages/${index}`,
                  depType: "dependencies" as const,
                  spec,
                })),
              ],
            ]);
            const lockfile = makeLockfile(
              hasOtherConstraints
                ? {
                    transitive: {
                      target: [{ parent: "parentA@1.0.0", resolved: "2.0.0" }],
                    },
                  }
                : {},
            );
            const registry = new Map<string, PackageMetadata>(
              hasOtherConstraints
                ? [
                    ["target", makeMetadata("target", { "2.0.0": {} })],
                    [
                      "parentA",
                      makeMetadata("parentA", {
                        "1.0.0": { target: ">=2.0.0" },
                      }),
                    ],
                  ]
                : [],
            );
            const expected = {
              status: "skip",
              value: `(constrained by ${expectedLabels.join(", ")} spec)`,
            } as const;
            const override = PKG_OVERRIDE(key, ">=2.0.0");
            expect(
              evaluateOverride(override, lockfile, direct, registry),
            ).toEqual(expected);
            // The same specs, declared by parent packages instead.
            const byParents = makeLockfile({
              transitive: {
                target: specs.map((_, index) => ({
                  parent: `p${index}@1.0.0`,
                  resolved: "1.0.0",
                })),
              },
            });
            const parents = new Map([
              ["target", makeMetadata("target", { "1.0.0": {} })],
              ...specs.map(
                (spec, index) =>
                  [
                    `p${index}`,
                    makeMetadata(`p${index}`, { "1.0.0": { target: spec } }),
                  ] as const,
              ),
            ]);
            expect(
              evaluateOverride(override, byParents, NO_DIRECT, parents),
            ).toEqual(expected);
          }
        }
      }
    }
  });

  it("compares natural resolution with override floors for flat and selector-qualified keys", () => {
    const versions = ["1.0.0", "1.5.0", "2.0.0", "2.5.0"];
    const requirements = [
      { spec: "^1.0.0", rank: 1 },
      { spec: "^2.0.0", rank: 3 },
      { spec: "1.0.0", rank: 0 },
    ];
    // Range intersections are specified independently of semver.intersects.
    const selectors = [
      [null, [0, 1, 2]],
      ["<1.2.0", [0, 2]],
      [">=1.2.0 <2.0.0", [0]],
      ["^2.0.0", [1]],
      ["<1.0.0", []],
      ["1.0.0 || 2.0.0", [0, 1, 2]],
      [">=0.5.0 <1.2.0", [0, 2]],
      ["<=1.0.0", [0, 2]],
    ] as const;
    const floors = [
      [">=1.0.0", 0],
      [">=1.5.0", 1],
      [">=2.0.0", 2],
      [">=3.0.0", 4],
    ] as const;
    for (let mask = 0; mask < 2 ** requirements.length; mask++) {
      const selected = requirements.flatMap((entry, index) =>
        (mask & (1 << index)) !== 0 ? [{ ...entry, index }] : [],
      );
      // Each requirement comes from a workspace package, from a parent
      // package, or, mixed, from one or the other by turns.
      for (const mode of ["direct", "transitive", "mixed"] as const) {
        const viaParent = (index: number) =>
          mode === "transitive" || (mode === "mixed" && index % 2 === 1);
        const parents = selected.filter(({ index }) => viaParent(index));
        const lockfile = makeLockfile(
          parents.length > 0
            ? {
                transitive: {
                  foo: parents.map(({ index }) => ({
                    parent: `parent${index}@1.0.0`,
                    resolved: "1.0.0",
                  })),
                },
              }
            : {},
        );
        const registry = new Map<string, PackageMetadata>([
          [
            "foo",
            makeMetadata(
              "foo",
              Object.fromEntries(
                versions.map((version) => [version, {}] as const),
              ),
            ),
          ],
          ...selected.map(
            ({ spec, index }) =>
              [
                `parent${index}`,
                makeMetadata(`parent${index}`, { "1.0.0": { foo: spec } }),
              ] as const,
          ),
        ]);
        if (selected.length === 0) registry.delete("foo");
        const direct: WorkspaceDirectDeps =
          mode === "transitive"
            ? NO_DIRECT
            : new Map([
                [
                  "foo",
                  selected
                    .filter(({ index }) => !viaParent(index))
                    .map(({ spec, index }) => ({
                      importerKey: `packages/${index}`,
                      depType: "dependencies" as const,
                      spec,
                    })),
                ],
              ]);
        for (const [selector, matches] of selectors) {
          const matching = selected.filter(({ index }) =>
            matches.some((match) => match === index),
          );
          const rank = Math.min(...matching.map((entry) => entry.rank));
          for (const [spec, floor] of floors) {
            const expected =
              matching.length === 0
                ? {
                    status: "prune" as const,
                    value:
                      selected.length === 0 ? "(unused)" : "(selector miss)",
                  }
                : {
                    status:
                      rank >= floor ? ("prune" as const) : ("keep" as const),
                    value: versions[rank] ?? "",
                  };
            expect(
              evaluateOverride(
                PKG_OVERRIDE(
                  selector === null ? "foo" : `foo@${selector}`,
                  spec,
                ),
                lockfile,
                direct,
                registry,
              ),
            ).toEqual(expected);
          }
        }
      }
    }
  });

  it("prunes exactly when no version published now or later takes a consumer outside the override", () => {
    const versions = [
      "2.0.9",
      "2.1.0",
      "2.1.9",
      "2.1.10",
      "2.5.0",
      "2.6.0",
      "3.0.0",
      "3.1.0",
      "4.0.0",
    ];
    const publishable = [0, 1, 2, 4, 6];
    // First and last member of each spec, independent of semver parsing.
    // `latest` follows the highest published version.
    const specs: readonly (readonly [string, readonly [number, number]])[] = [
      [">=2.1.0", [1, 8]],
      ["^2.1.0", [1, 5]],
      ["^2.3.0", [4, 5]],
      ["~2.1.0", [1, 3]],
      ["~2.0.0", [0, 0]],
      ["2.1.0", [1, 1]],
      ["<3.0.0", [0, 5]],
      ["<=2.5.0", [0, 4]],
      [">=2.0.0 <3.0.0", [0, 5]],
      ["2.x", [0, 5]],
      ["^2.1.0 || ^3.0.0", [1, 7]],
      ["*", [0, 8]],
      ["latest", [0, 8]],
    ];
    for (let mask = 1; mask < 2 ** publishable.length; mask++) {
      const published = publishable.filter((_, i) => (mask & (1 << i)) !== 0);
      const upcoming = versions.flatMap((_, i) =>
        published.includes(i) ? [] : [i],
      );
      const foo: PackageMetadata = {
        ...makeMetadata(
          "foo",
          Object.fromEntries(published.map((i) => [versions[i] ?? "", {}])),
        ),
        latest: versions[Math.max(...published)] ?? null,
      };
      const registry = new Map([["foo", foo]]);
      // "outside" and "inside" say where the consumer lands; "absent" means
      // no version satisfies it, which constrains nothing.
      const landing = (
        [spec, [first, last]]: (typeof specs)[number],
        [from, to]: readonly [number, number],
        available: readonly number[],
      ) => {
        const pick = available
          .filter((i) => i >= from && i <= to)
          .reduce((a, b) => Math.max(a, b), -1);
        if (pick === -1) return "absent";
        const inside =
          spec === "latest"
            ? pick === Math.max(...available)
            : pick >= first && pick <= last;
        return inside ? "inside" : "outside";
      };
      for (const override of specs) {
        const stays = (consumer: (typeof specs)[number]) => {
          const now = landing(override, consumer[1], published);
          return (
            now === "absent" ||
            (now === "inside" &&
              upcoming.every(
                (next) =>
                  landing(override, consumer[1], [...published, next]) ===
                  "inside",
              ))
          );
        };
        for (const a of specs) {
          for (const b of specs) {
            const direct: WorkspaceDirectDeps = new Map([
              [
                "foo",
                [a, b].map(([spec], index) => ({
                  importerKey: `packages/${index}`,
                  depType: "dependencies" as const,
                  spec,
                })),
              ],
            ]);
            const { status } = evaluateOverride(
              PKG_OVERRIDE("foo", override[0]),
              makeLockfile({}),
              direct,
              registry,
            );
            const expected = stays(a) && stays(b) ? "prune" : "keep";
            if (status !== expected) {
              throw new Error(
                `${override[0]} with ${a[0]} and ${b[0]} on ${published.map((i) => versions[i])}: ${status}, expected ${expected}`,
              );
            }
          }
        }
      }
    }
  });

  it("treats latest as outside every selector, and drops it without hiding other consumers", () => {
    const registry = new Map([
      ["foo", { ...makeMetadata("foo", { "1.0.0": {} }), latest: "1.0.0" }],
    ]);
    for (const selector of ["<2.0.0", ">=0.0.0", "*", "1.0.0", "^1.0.0"]) {
      for (const [spec, status] of [
        ["^2.0.0", "keep"],
        [">=1.0.0", "prune"],
        ["latest", "keep"],
      ] as const) {
        const evaluate = (specs: readonly string[]) =>
          evaluateOverride(
            PKG_OVERRIDE(`foo@${selector}`, spec),
            makeLockfile({}),
            new Map([
              [
                "foo",
                specs.map((consumer, index) => ({
                  importerKey: `packages/${index}`,
                  depType: "dependencies" as const,
                  spec: consumer,
                })),
              ],
            ]),
            registry,
          );
        expect(evaluate(["latest"])).toEqual({
          status: "prune",
          value: "(selector miss)",
        });
        expect(evaluate(["latest", "~1.0.0"]).status).toBe(status);
        expect(evaluate(["latest", "~1.0.0"])).toEqual(evaluate(["~1.0.0"]));
      }
    }
  });
});

describe("registry package collection", () => {
  it("collects exactly the targets and immediate parents of active overrides without duplicates", () => {
    const targets = ["foo", "@scope/target"];
    const edges = [
      { target: "foo", parent: "shared", version: "1.0.0" },
      { target: "foo", parent: "shared", version: "2.0.0" },
      { target: "foo", parent: "@scope/parent", version: "2.0.0" },
      { target: "@scope/target", parent: "shared", version: "1.0.0" },
      { target: "@scope/target", parent: "foo", version: "3.0.0" },
    ];
    const options = (target: string) => [
      { target, override: null, active: false },
      { target, override: PKG_OVERRIDE(target, ">=1.0.0"), active: true },
      {
        target,
        override: PKG_OVERRIDE(`${target}@<2.0.0`, ">=1.0.0"),
        active: true,
      },
      { target, override: PKG_OVERRIDE(target, "^1.0.0"), active: true },
      { target, override: PKG_OVERRIDE(target, "next"), active: false },
      {
        target,
        override: PKG_OVERRIDE(`${target}>child`, ">=1.0.0"),
        active: false,
      },
      { target, override: PKG_OVERRIDE(target, "workspace:*"), active: false },
      {
        target,
        override: PKG_OVERRIDE(`${target}@latest`, ">=1.0.0"),
        active: false,
      },
    ];
    for (let mask = 0; mask < 2 ** edges.length; mask++) {
      const selected = edges.filter((_, index) => (mask & (1 << index)) !== 0);
      const transitive = Object.fromEntries(
        targets.map(
          (target) =>
            [
              target,
              [
                { parent: "broken-no-at", resolved: "1.0.0" },
                ...selected
                  .filter((edge) => edge.target === target)
                  .map((edge) => ({
                    parent: `${edge.parent}@${edge.version}(peer@4.0.0)`,
                    resolved: "1.0.0",
                  })),
              ],
            ] as const,
        ),
      );
      const lockfile = makeLockfile({ transitive });
      for (const first of options("foo")) {
        for (const second of options("@scope/target")) {
          const expected = new Set<string>();
          const overrides: Override[] = [];
          for (const { target, override, active } of [first, second]) {
            if (override === null) continue;
            overrides.push(override);
            expect(targetOf(override)).toBe(active ? target : null);
            const names = active
              ? [
                  target,
                  ...selected
                    .filter((edge) => edge.target === target)
                    .map((edge) => edge.parent),
                ]
              : [];
            const own = collectPackagesForOverride(override, lockfile);
            expect(new Set(own)).toEqual(new Set(names));
            expect(own).toHaveLength(new Set(names).size);
            for (const name of names) expected.add(name);
          }
          for (const ordered of [
            overrides,
            [...overrides].reverse().concat(overrides),
          ]) {
            const actual = collectNeededRegistryPackages(ordered, lockfile);
            expect(new Set(actual)).toEqual(expected);
            expect(actual).toHaveLength(expected.size);
          }
        }
      }
    }
  });
});

describe("evaluateOverride with a release-age policy", () => {
  const now = new Date("2026-09-22T12:00:00Z");
  const registry = new Map<string, PackageMetadata>([
    [
      "foo",
      makeMetadata(
        "foo",
        { "1.0.0": {}, "1.1.0": {} },
        {
          "1.0.0": "2026-09-01T00:00:00Z",
          "1.1.0": "2026-09-22T11:00:00Z",
        },
      ),
    ],
  ]);

  it("applies release policy to both direct and transitive verdicts across override floors", () => {
    const policies = [
      [1440, [], "1.0.0", "keep"],
      [0, [], "1.1.0", "prune"],
      [60, [], "1.1.0", "prune"],
      [61, [], "1.0.0", "keep"],
      [1440, ["foo"], "1.1.0", "prune"],
      [1440, ["foo@1.1.0"], "1.1.0", "prune"],
      [1440, ["f*"], "1.1.0", "prune"],
      [1440, ["bar"], "1.0.0", "keep"],
    ] as const;
    const contexts = [
      [makeLockfile({}), makeWorkspaceDirectDeps({ foo: "^1.0.0" })],
      [
        makeLockfile({
          transitive: {
            foo: [{ parent: "parent@1.0.0", resolved: "1.0.0" }],
          },
        }),
        NO_DIRECT,
      ],
    ] as const;
    const metadata = new Map(registry);
    metadata.set(
      "parent",
      makeMetadata("parent", { "1.0.0": { foo: "^1.0.0" } }),
    );
    for (const [
      minimumReleaseAge,
      minimumReleaseAgeExclude,
      value,
      upperStatus,
    ] of policies) {
      const policy = createReleasePolicy(
        { minimumReleaseAge, minimumReleaseAgeExclude },
        now,
      );
      for (const [lockfile, direct] of contexts) {
        for (const [spec, status] of [
          [">=1.0.0", "prune"],
          [">=1.1.0", upperStatus],
        ] as const) {
          expect(
            evaluateOverride(
              PKG_OVERRIDE("foo", spec),
              lockfile,
              direct,
              metadata,
              policy,
            ),
          ).toEqual({ status, value });
        }
      }
    }
  });
});

describe("needsFull", () => {
  // The README: publish dates come from the full packument, fetched only for
  // override targets the registry changed since the cutoff.
  it("holds for an override target alone, found, changed since the cutoff, and under the policy", () => {
    const now = new Date("2026-09-22T12:00:00Z");
    const recent = new Date("2026-09-22T11:00:00Z");
    const old = new Date("2026-09-01T00:00:00Z");
    for (const name of ["foo", "@s/foo"]) {
      for (const targets of [[], ["other"], [name], ["other", name]]) {
        for (const minimumReleaseAge of [0, 1440]) {
          for (const excluded of [[], [name], ["other"]]) {
            const policy = createReleasePolicy(
              { minimumReleaseAge, minimumReleaseAgeExclude: excluded },
              now,
            );
            const asks = (outcome: FetchOutcome) =>
              needsFull(outcome, name, new Set(targets), policy);
            const found = (modified: Date | null): FetchOutcome => ({
              kind: "found",
              metadata: { ...makeMetadata(name, { "1.0.0": {} }), modified },
            });
            const applies =
              targets.includes(name) &&
              minimumReleaseAge > 0 &&
              !excluded.includes(name);
            expect(asks(found(recent))).toBe(applies);
            // A registry that does not say when may have changed it since.
            expect(asks(found(null))).toBe(applies);
            expect(asks(found(old))).toBe(false);
            expect(asks({ kind: "missing" })).toBe(false);
            expect(asks({ kind: "failed", message: "HTTP 500" })).toBe(false);
          }
        }
      }
    }
  });
});

describe("auditEntry", () => {
  it("gives the entry its verdict: an error for a failed fetch, and no pruning of what is shared", () => {
    const policy = createReleasePolicy(
      DEFAULT_RELEASE_AGE_SETTINGS,
      new Date(),
    );
    const lockfile = makeLockfile({
      transitive: { foo: [{ parent: "parent@1.0.0", resolved: "2.0.0" }] },
    });
    const foo: FetchOutcome = {
      kind: "found",
      metadata: makeMetadata("foo", { "1.0.0": {}, "2.0.0": {} }),
    };
    const parentAsking = (spec: string): FetchOutcome => ({
      kind: "found",
      metadata: makeMetadata("parent", { "1.0.0": { foo: spec } }),
    });
    const failure: FetchOutcome = { kind: "failed", message: "HTTP 500" };
    const cases = [
      [foo, parentAsking("^2.0.0"), "prune"],
      [foo, parentAsking("^1.0.0"), "keep"],
      [foo, parentAsking("next"), "skip"],
      [foo, { kind: "missing" }, "skip"],
      [foo, failure, "error"],
      [failure, parentAsking("^2.0.0"), "error"],
      [{ kind: "missing" }, parentAsking("^2.0.0"), "error"],
    ] as const;
    for (const anchor of [undefined, "v"]) {
      const pinned = PKG_OVERRIDE("foo", ">=2.0.0");
      const override = anchor === undefined ? pinned : { ...pinned, anchor };
      for (const [target, parent, status] of cases) {
        const outcomes = [
          ["foo", target],
          ["parent", parent],
        ] as const;
        for (const ordered of [outcomes, outcomes.toReversed()]) {
          const entry = auditEntry(
            override,
            lockfile,
            NO_DIRECT,
            ordered,
            policy,
          );
          expect(entry.override).toBe(override);
          expect(entry.result.status).toBe(
            status === "prune" && anchor !== undefined ? "skip" : status,
          );
        }
      }
    }
  });
});

describe("registryDataOf", () => {
  it("keeps found metadata, marks a failed fetch, and leaves out a package the registry does not know", () => {
    const metadata = makeMetadata("any", { "1.0.0": {} });
    const kinds: readonly (readonly [
      FetchOutcome,
      PackageMetadata | null | undefined,
    ])[] = [
      [{ kind: "found", metadata }, metadata],
      [{ kind: "failed", message: "HTTP 500" }, null],
      [{ kind: "missing" }, undefined],
    ];
    for (const [a, expectedA] of kinds) {
      for (const [b, expectedB] of kinds) {
        const data = registryDataOf([
          ["a", a],
          ["@scope/b", b],
        ]);
        expect(data.get("a")).toBe(expectedA);
        expect(data.get("@scope/b")).toBe(expectedB);
        expect(data.size).toBe(
          [expectedA, expectedB].filter((e) => e !== undefined).length,
        );
      }
    }
  });
});

describe("targetsOf", () => {
  it("names each pinned package once, whatever its selector, and nothing for skipped entries", () => {
    const cases = [
      [PKG_OVERRIDE("foo", "1.0.0"), "foo"],
      [PKG_OVERRIDE("foo@^1.0.0", "1.2.0"), "foo"],
      [PKG_OVERRIDE("@scope/pkg@<2", ">=2.0.0"), "@scope/pkg"],
      [PKG_OVERRIDE("parent>child", "1.0.0"), null],
      [PKG_OVERRIDE("bar", "catalog:"), null],
    ] as const;
    for (let mask = 0; mask < 2 ** cases.length; mask++) {
      const selected = cases.filter((_, index) => (mask & (1 << index)) !== 0);
      const expected = new Set(
        selected.flatMap(([, name]) => (name === null ? [] : [name])),
      );
      expect(targetsOf(selected.map(([override]) => override))).toEqual(
        expected,
      );
    }
  });
});

describe("skipReasonToValue", () => {
  it("says each reason in words of its own", () => {
    const reasons = [
      "nested-key",
      "unsupported-key",
      "unsupported-selector",
      "protocol-spec",
      "unsupported-spec",
    ] as const;
    expect(reasons.map(skipReasonToValue)).toEqual(
      reasons.map((reason) => `(${reason.replace("-", " ")})`),
    );
  });
});

describe("protocolOf", () => {
  it("keeps the protocol and nothing of what it points at", () => {
    for (const protocol of ["catalog:", "workspace:", "git+ssh:", "npm:"]) {
      for (const rest of ["", "*", "//user:secret@host/a", "a@1:2"]) {
        expect(protocolOf(`${protocol}${rest}`)).toBe(protocol);
      }
    }
    for (const spec of ["", "next", "user/repo"]) {
      expect(protocolOf(spec)).toBe(spec);
    }
  });
});

describe("packagesForTarget", () => {
  it("names the target and each package that depends on it, once", () => {
    const parents = [
      "a@1.0.0",
      "a@2.0.0(p@1.0.0)",
      "@s/b@1.0.0",
      "t@1.0.0",
      "bad",
    ];
    for (let picked = 0; picked < 2 ** parents.length; picked++) {
      const kept = parents.filter((_, nth) => (picked >> nth) & 1);
      const lockfile = makeLockfile({
        transitive: {
          t: kept.map((parent) => ({ parent, resolved: "1.0.0" })),
          other: [{ parent: "c@1.0.0", resolved: "1.0.0" }],
        },
      });
      const names = packagesForTarget("t", lockfile);
      expect(names[0]).toBe("t");
      expect(names.toSorted()).toEqual(
        ["a", "@s/b", "t"]
          .filter((n) => n === "t" || kept.some((k) => k.startsWith(`${n}@`)))
          .toSorted(),
      );
      expect(packagesForTarget("missing", lockfile)).toEqual(["missing"]);
    }
  });
});

describe("leaveShared", () => {
  it("skips an entry that would be pruned while the file uses it elsewhere, and only that", () => {
    const override = PKG_OVERRIDE("foo", ">=1.0.0");
    for (const status of ["prune", "keep", "skip", "error"] as const) {
      const result = { status, value: "(unused)" };
      expect(leaveShared(override, result)).toEqual(result);
      expect(leaveShared({ ...override, anchor: "v" }, result)).toEqual(
        status === "prune"
          ? {
              status: "skip",
              value: "(unused), but shared through the YAML anchor &v",
            }
          : result,
      );
    }
  });
});
