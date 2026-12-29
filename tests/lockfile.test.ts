import { describe, expect, it } from "bun:test";
import { stringify } from "yaml";
import {
  appendToMultiMap,
  extractImporterPaths,
  extractImporterVersions,
  extractMainDocument,
  extractTransitiveParents,
  MalformedLockfileError,
  parseLockfile,
  parseResolvedVersion,
  parseSnapshotKey,
  UnsupportedLockfileVersionError,
  unaliasedKey,
} from "../src/lockfile.ts";

describe("lockfile package identities", () => {
  it("recovers package identities regardless of peer decorations", () => {
    const names = ["pkg", "speech-rule-engine", "@scope/pkg"];
    // What pnpm and aube write after the name: a version for a package from
    // the registry, else where the package comes from.
    const versions = [
      "0.0.0",
      "1.2.3",
      "2.0.0-rc.1+build.7",
      "https://codeload.github.com/a/foo/tar.gz/68588c0",
      "https://user@host.example/@s/foo/-/foo-1.0.0.tgz",
      "git+ssh://git@github.com/a/foo.git#68588c0",
      "git+https://host.example/a/foo.git#68588c0",
      "file:packages/foo",
      "file:../foo@1/foo-1.0.0.tgz",
      "file:./foo",
      "runtime:24.11.1",
      "work:1.0.0",
    ];
    const peerGroups = [
      [],
      ["peer@3.0.0"],
      ["@scope/peer@4.0.0"],
      ["peer@3.0.0", "@scope/peer@4.0.0"],
      ["@scope/peer@4.0.0", "peer@3.0.0"],
    ];
    for (const name of names) {
      for (const version of versions) {
        for (const peers of peerGroups) {
          const decorated = version + peers.map((peer) => `(${peer})`).join("");
          expect(parseSnapshotKey(`${name}@${decorated}`)).toEqual({
            name,
            version,
          });
          expect(parseResolvedVersion(decorated)).toBe(version);
        }
      }
    }
  });

  it("rejects incomplete package identities even when peer suffixes contain separators", () => {
    for (const base of ["", "foo", "@scope", "foo@", "@scope/pkg@"]) {
      for (const suffix of ["", "(peer@1.0.0)", "(@scope/peer@2.0.0)"]) {
        expect(parseSnapshotKey(base + suffix)).toBeNull();
      }
    }
  });
});

const VALID_LOCKFILE = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true

importers:
  .:
    dependencies:
      semver:
        specifier: ^7.0.0
        version: 7.7.4
      yaml:
        specifier: 2.8.3
        version: 2.8.3
    devDependencies:
      typescript:
        specifier: 6.0.3
        version: 6.0.3

packages:
  '@xmldom/xmldom@0.9.10':
    resolution: {integrity: sha512-foo}

snapshots:
  '@xmldom/xmldom@0.9.10': {}

  speech-rule-engine@4.1.4:
    dependencies:
      '@xmldom/xmldom': 0.9.10
      commander: 13.1.0
    optionalDependencies:
      optionaldep: 1.2.3

  another-parent@2.0.0:
    dependencies:
      '@xmldom/xmldom': 0.9.10
`;

const ENV_DOCUMENT = `---
lockfileVersion: '9.0'

importers:

  .:
    configDependencies: {}
    packageManagerDependencies:
      pnpm:
        specifier: 12.0.0
        version: 12.0.0

packages:

  pnpm@12.0.0:
    resolution: {integrity: sha512-bar}

snapshots:

  pnpm@12.0.0: {}
`;

describe("parseLockfile", () => {
  it("recovers importer paths and every dependency edge despite malformed snapshot data", () => {
    const edges = [
      {
        parent: "parent@1.0.0",
        target: "foo",
        version: "1.0.0",
        optional: false,
      },
      {
        parent: "@scope/parent@2.0.0",
        target: "foo",
        version: "2.0.0",
        optional: true,
      },
      {
        parent: "parent@1.0.0",
        target: "@scope/bar",
        version: "3.0.0",
        optional: true,
      },
      {
        parent: "other@3.0.0",
        target: "@scope/bar",
        version: "4.0.0-rc.1",
        optional: false,
      },
    ];
    for (let mask = 0; mask < 2 ** edges.length; mask++) {
      const selected = edges.filter((_, index) => (mask & (1 << index)) !== 0);
      for (const paths of [[], ["."], ["packages/b", ".", "packages/a"]]) {
        for (const decoration of ["", "(peer@5.0.0)(@scope/peer@6.0.0)"]) {
          const snapshots: Record<
            string,
            Record<string, Record<string, string>>
          > = {};
          for (const edge of selected) {
            const parentKey = edge.parent + decoration;
            snapshots[parentKey] ??= {};
            const snapshot = snapshots[parentKey];
            const field = edge.optional
              ? "optionalDependencies"
              : "dependencies";
            snapshot[field] ??= {};
            snapshot[field][edge.target] = edge.version + decoration;
          }
          const importers = Object.fromEntries(
            paths.map(
              (path, index) =>
                [
                  path,
                  index === 0
                    ? {}
                    : {
                        dependencies: {
                          "importer-only": {
                            specifier: "^1.0.0",
                            version: "1.0.0",
                          },
                        },
                      },
                ] as const,
            ),
          );
          const lf = parseLockfile(
            stringify({
              lockfileVersion: "9.0",
              importers,
              packages: {
                "metadata-only@1.0.0": {
                  resolution: { integrity: "sha512-foo" },
                },
              },
              snapshots: {
                "invalid-snapshot@1.0.0": "not-a-map",
                "invalid-fields@1.0.0": {
                  dependencies: "not-a-map",
                  optionalDependencies: [],
                },
                "invalid-values@1.0.0": {
                  dependencies: { "bad-required": { nested: "object" } },
                  optionalDependencies: { "bad-optional": 42 },
                },
                ...snapshots,
              },
            }),
          );
          expect(lf.version).toBe("9.0");
          expect(lf.importerPaths).toEqual(paths);
          const targets = [...new Set(selected.map((edge) => edge.target))];
          expect([...lf.transitiveParents.keys()].sort()).toEqual(
            targets.sort(),
          );
          for (const target of targets) {
            const expected = selected
              .filter((edge) => edge.target === target)
              .map((edge) => ({
                parentKey: edge.parent + decoration,
                resolvedVersion: edge.version,
                isAnyVersionPeer: false,
              }));
            const actual = lf.transitiveParents.get(target);
            expect(actual).toHaveLength(expected.length);
            expect(actual).toEqual(expect.arrayContaining(expected));
          }
        }
      }
    }
  });

  it("records what each importer installs by dependency name, whichever field declares it", () => {
    const fields = [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
    ] as const;
    const names = ["foo", "@scope/bar", "baz"];
    // Every field an importer can declare each name in; null leaves it out.
    const places = [null, ...fields];
    const placements = places.flatMap((a) =>
      places.flatMap((b) => places.map((c) => [a, b, c])),
    );
    for (const placement of placements) {
      for (const decoration of ["", "(peer@2.0.0)(@scope/peer@3.0.0)"]) {
        for (const invalid of ["not-a-map", null, [], undefined]) {
          const importer = (major: number, placed: typeof placement) =>
            Object.fromEntries(
              fields.map((field) => {
                const deps = names.flatMap((name, index) =>
                  placed[index] === field
                    ? [
                        [
                          name,
                          {
                            specifier: "*",
                            version: `${major}.${index}.0${decoration}`,
                          },
                        ] as const,
                      ]
                    : [],
                );
                return [
                  field,
                  deps.length === 0
                    ? invalid
                    : {
                        "no-version": { specifier: "^1.0.0" },
                        malformed: "1.0.0",
                        ...Object.fromEntries(deps),
                      },
                ] as const;
              }),
            );
          const installed = (major: number, placed: typeof placement) =>
            new Map(
              names.flatMap((name, index) =>
                placed[index] === null
                  ? []
                  : [[name, `${major}.${index}.0`] as const],
              ),
            );
          // The second importer places the names the other way round.
          const reversed = placement.toReversed();
          const lf = parseLockfile(
            stringify({
              lockfileVersion: "9.0",
              importers: {
                ".": importer(1, placement),
                "packages/a": importer(2, reversed),
                "packages/b": null,
              },
            }),
          );
          expect(lf.importerPaths).toEqual([".", "packages/a", "packages/b"]);
          expect(lf.importerVersions).toEqual(
            new Map([
              [".", installed(1, placement)],
              ["packages/a", installed(2, reversed)],
              ["packages/b", new Map()],
            ]),
          );
        }
      }
    }
  });

  it("rejects unsupported version values and reports the original string or a missing-version marker", () => {
    const versions = [
      [undefined, null],
      [null, null],
      [9, null],
      [true, null],
      [[], null],
      [{}, null],
      ["6.0", "6.0"],
      ["8.0", "8.0"],
      ["10.0", "10.0"],
      ["9", "9"],
    ] as const;
    for (const [lockfileVersion, found] of versions) {
      const document = { settings: {}, lockfileVersion };
      for (const content of [stringify(document), JSON.stringify(document)]) {
        let thrown: unknown;
        try {
          parseLockfile(content);
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(UnsupportedLockfileVersionError);
        if (thrown instanceof UnsupportedLockfileVersionError) {
          expect(thrown.found).toBe(found);
        }
      }
    }
  });

  it("rejects unparseable YAML and roots that are not a mapping, with or without an env document", () => {
    for (const content of [
      ": : :\n  bad:\n indent",
      "overrides: [\n",
      '"unclosed',
      "",
      "- a\n- b\n",
      "text",
      "42",
      "null",
    ]) {
      for (const prefix of ["", `${ENV_DOCUMENT}---\n`]) {
        expect(() => parseLockfile(prefix + content)).toThrow(
          MalformedLockfileError,
        );
      }
    }
  });

  it("reads absent or malformed sections as empty", () => {
    const sections = [undefined, null, [], ["entry"], 42, "oops", {}];
    for (const importers of sections) {
      for (const snapshots of sections) {
        expect(
          parseLockfile(
            stringify({ lockfileVersion: "9.0", importers, snapshots }),
          ),
        ).toEqual({
          version: "9.0",
          importerPaths: [],
          importerVersions: new Map(),
          transitiveParents: new Map(),
        });
      }
    }
  });
});

describe("extractMainDocument", () => {
  it("recovers the dependency document across env prefixes and line endings", () => {
    const prefixes = [
      "",
      ENV_DOCUMENT,
      `${ENV_DOCUMENT}note: |\n  ---\n  literal marker\n`,
    ];
    // Only the main document has these packages; the env one has pnpm.
    const reference = parseLockfile(VALID_LOCKFILE);
    expect([...reference.transitiveParents.keys()].sort()).toEqual([
      "@xmldom/xmldom",
      "commander",
      "optionaldep",
    ]);
    for (const comment of ["", "# dependency lockfile\n"]) {
      for (const trailingNewline of ["", "\n"]) {
        const main = comment + VALID_LOCKFILE.trimEnd() + trailingNewline;
        for (const prefix of prefixes) {
          const combined = prefix === "" ? main : `${prefix}---\n${main}`;
          for (const newline of ["\n", "\r\n"]) {
            if (prefix !== "") {
              expect(extractMainDocument(prefix.replace(/\n/g, newline))).toBe(
                "",
              );
            }
            const encoded = combined.replace(/\n/g, newline);
            expect(extractMainDocument(encoded)).toBe(main);
            expect(parseLockfile(encoded)).toEqual(reference);
          }
        }
      }
    }
  });
});

const NO_MAPPINGS: readonly unknown[] = [undefined, null, 1, "a", ["a"]];
const PEERS = ["", "(peer@1.0.0)", "(@s/peer@1.0.0(deep@2.0.0))"];

describe("MalformedLockfileError", () => {
  it("tells what is malformed, and keeps what caused it", () => {
    for (const message of ["", "root must be an object"]) {
      for (const cause of [undefined, new Error("yaml")]) {
        const error = new MalformedLockfileError(message, { cause });
        expect(error.message).toBe(`malformed lockfile: ${message}`);
        expect(error.name).toBe("MalformedLockfileError");
        expect(error.cause).toBe(cause);
      }
    }
  });
});

describe("extractImporterPaths", () => {
  it("lists each importer once, in order, whatever it holds", () => {
    for (const paths of [[], ["."], [".", "packages/a"], ["b", ".", "a"]]) {
      for (const value of [...NO_MAPPINGS, {}]) {
        const importers = Object.fromEntries(paths.map((p) => [p, value]));
        expect(extractImporterPaths({ importers, other: 1 })).toEqual(paths);
      }
    }
    for (const importers of NO_MAPPINGS) {
      expect(extractImporterPaths({ importers })).toEqual([]);
    }
  });
});

describe("extractImporterVersions", () => {
  it("gives what each importer installs under its own path, without the peers", () => {
    const fields = ["dependencies", "devDependencies", "optionalDependencies"];
    for (const first of fields) {
      for (const second of fields) {
        for (const peers of PEERS) {
          const importers = {
            ".": {
              [first]: { a: { specifier: "^1", version: `1.2.3${peers}` } },
            },
            "packages/x": {
              [second]: {
                a: { version: `2.0.0${peers}` },
                "@s/b": { version: "link:../y" },
                unread: "1.0.0",
                unversioned: { version: 1 },
              },
              peerDependencies: { c: { version: "1.0.0" } },
            },
          };
          expect(extractImporterVersions({ importers })).toEqual(
            new Map([
              [".", new Map([["a", "1.2.3"]])],
              [
                "packages/x",
                new Map([
                  ["a", "2.0.0"],
                  ["@s/b", "link:../y"],
                ]),
              ],
            ]),
          );
        }
      }
    }
    for (const value of NO_MAPPINGS) {
      expect(extractImporterVersions({ importers: value })).toEqual(new Map());
      for (const importer of [value, { dependencies: value }]) {
        expect(
          extractImporterVersions({ importers: { ".": importer } }),
        ).toEqual(new Map([[".", new Map()]]));
      }
    }
  });
});

describe("unaliasedKey", () => {
  // What pnpm and aube write for `"al": "npm:<real>@<version>"`: pnpm the real
  // name; aube the alias, qualified if another package has that name and
  // version, with the real name in the `aliasOf` of the peerless entry.
  const reals = ["debug", "@s/real"];
  const aliases = ["al", "@x/al", "debug-4"];
  const versions = ["4.3.1", "2.0.0-rc.1+build.7"];

  it("names the package itself, whichever tool wrote the key", () => {
    for (const real of reals) {
      for (const version of versions) {
        for (const peers of PEERS) {
          for (const base of [
            `${real}@${version}`,
            ...aliases.flatMap((alias) => [
              `${alias}@${version}`,
              `${alias}@npm:${real}@${version}`,
            ]),
          ]) {
            const own = base === `${real}@${version}`;
            const entry = own ? { resolution: {} } : { aliasOf: real };
            const packages = {
              "al@1.0.0": { aliasOf: "another" },
              [base]: entry,
            };
            const key = `${base}${peers}`;
            expect(parseSnapshotKey(unaliasedKey(key, entry))).toEqual({
              name: real,
              version,
            });
            const [parent] =
              extractTransitiveParents({
                packages,
                snapshots: { [key]: { dependencies: { ms: "2.1.3" } } },
              }).get("ms") ?? [];
            expect(parseSnapshotKey(parent?.parentKey ?? "")).toEqual({
              name: real,
              version,
            });
          }
        }
      }
    }
  });

  it("leaves a key alone when nothing says it is an alias", () => {
    for (const key of ["a@1.0.0", "@s/a@1.0.0(p@1.0.0)", "a@file:b", "bad"]) {
      for (const entry of [...NO_MAPPINGS, {}, { aliasOf: null }]) {
        expect(unaliasedKey(key, entry)).toBe(key);
      }
    }
  });
});

describe("extractTransitiveParents", () => {
  it("turns what each package depends on into what depends on each", () => {
    const parents = ["a@1.0.0", "a@2.0.0(p@1.0.0)", "@s/b@1.0.0"];
    const targets = ["x", "@s/y"];
    const edges = parents.flatMap((parent) =>
      targets.map((target) => ({ parent, target })),
    );
    for (let picked = 0; picked < 2 ** edges.length; picked++) {
      const kept = edges.filter((_, nth) => (picked >> nth) & 1);
      for (const field of ["dependencies", "optionalDependencies"]) {
        const snapshots = Object.fromEntries(
          parents.map((parent) => [
            parent,
            {
              [field]: Object.fromEntries(
                kept
                  .filter((edge) => edge.parent === parent)
                  .map((edge) => [edge.target, "3.0.0(p@1.0.0)"]),
              ),
            },
          ]),
        );
        const found = extractTransitiveParents({ snapshots });
        expect(
          [...found]
            .flatMap(([target, list]) =>
              list.map(({ parentKey, resolvedVersion }) => {
                expect(resolvedVersion).toBe("3.0.0");
                return `${target} < ${parentKey}`;
              }),
            )
            .toSorted(),
        ).toEqual(kept.map((e) => `${e.target} < ${e.parent}`).toSorted());
      }
    }
  });

  it("tells a peer of any version from other dependencies and ranges", () => {
    // `packages` keys have no peers; the target may be a peer or not, and pnpm
    // puts an override's range in the place of the package's own.
    for (const peers of PEERS) {
      for (const parent of ["a@1.0.0", "@s/a@https://host.example/a.tgz"]) {
        for (const target of ["x", "@s/y"]) {
          for (const [peerDependencies, expected] of [
            [undefined, false],
            [{}, false],
            [{ other: "*" }, false],
            [{ [target]: "*" }, true],
            [{ [target]: "*", other: "^1.0.0" }, true],
            [{ [target]: ">=1.0.0 <2" }, false],
          ] as const) {
            const found = extractTransitiveParents({
              packages: { [parent]: { peerDependencies } },
              snapshots: {
                [`${parent}${peers}`]: { dependencies: { [target]: "1.0.0" } },
              },
            });
            expect(
              found.get(target)?.map((edge) => edge.isAnyVersionPeer),
            ).toEqual([expected]);
          }
        }
      }
    }
  });

  it("finds nothing in what is no mapping", () => {
    for (const value of NO_MAPPINGS) {
      for (const snapshots of [
        value,
        { "a@1.0.0": value },
        { "a@1.0.0": { dependencies: value } },
        { "a@1.0.0": { dependencies: { x: value === "a" ? 1 : value } } },
      ]) {
        expect(extractTransitiveParents({ snapshots })).toEqual(new Map());
      }
    }
  });
});

describe("appendToMultiMap", () => {
  it("keeps every value under its key, in the order given", () => {
    const keys = ["", "a", "@s/日本", "__proto__"];
    for (const first of keys) {
      for (const second of keys) {
        for (const third of keys) {
          const pairs = [first, second, third, first].map(
            (key, index) => [key, index] as const,
          );
          const map = new Map<string, number[]>();
          for (const [key, value] of pairs) {
            appendToMultiMap(map, key, value);
          }
          for (const key of keys) {
            expect(map.get(key) ?? []).toEqual(
              pairs.filter(([own]) => own === key).map(([, value]) => value),
            );
          }
          expect([...map.keys()]).toEqual([...new Set([first, second, third])]);
        }
      }
    }
  });
});
