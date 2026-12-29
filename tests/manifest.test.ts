import { describe, expect, it } from "bun:test";
import { stringify } from "yaml";
import {
  buildWorkspaceDirectDeps,
  collectOverridesFromMap,
  MalformedManifestError,
  type OverrideSource,
  packageJsonMappingAt,
  parseManifestJson,
  parsePackageJsonOverrides,
  parseWorkspaceOverrides,
  parseWorkspaceReleaseAge,
  parseWorkspaceYaml,
  sharedAnchors,
  workspaceOverridesPath,
} from "../src/manifest.ts";
import { DEFAULT_RELEASE_AGE_SETTINGS } from "../src/release-age.ts";

describe("parsePackageJsonOverrides", () => {
  it("preserves every selected entry and its source regardless of container field order", () => {
    const sources = [
      "package.json:overrides",
      "package.json:pnpm.overrides",
      "package.json:aube.overrides",
      "package.json:resolutions",
    ] as const;
    const entries = sources.flatMap((source, index) =>
      ["foo", "@scope/pkg"].map((key, minor) => ({
        key,
        spec: `>=${index + 1}.${minor}.0`,
        source,
      })),
    );
    for (let mask = 0; mask < 2 ** entries.length; mask++) {
      const expected = entries.filter(
        (_, index) => (mask & (1 << index)) !== 0,
      );
      const mapping = (source: (typeof sources)[number]) => ({
        invalidNumber: 42,
        invalidObject: { nested: true },
        ...Object.fromEntries(
          expected
            .filter((entry) => entry.source === source)
            .map(({ key, spec }) => [key, spec] as const),
        ),
      });
      const fields = [
        ["overrides", mapping("package.json:overrides")],
        ["pnpm", { overrides: mapping("package.json:pnpm.overrides") }],
        ["aube", { overrides: mapping("package.json:aube.overrides") }],
        ["resolutions", mapping("package.json:resolutions")],
        ["dependencies", { foo: "^9.0.0", "@scope/pkg": "^9.0.0" }],
        ["name", "demo"],
      ] as const;
      for (const ordered of [fields, [...fields].reverse()]) {
        for (const [source, field] of [
          [null, null],
          ["package.json:overrides", "overrides"],
          ["package.json:pnpm.overrides", "pnpm"],
          ["package.json:aube.overrides", "aube"],
          ["package.json:resolutions", "resolutions"],
        ] as const) {
          const document = Object.fromEntries(ordered);
          if (field !== null) {
            document[field] = "not-a-map";
          }
          expect(parsePackageJsonOverrides(JSON.stringify(document))).toEqual(
            expected.filter((entry) => entry.source !== source),
          );
        }
      }
    }
  });

  it("ignores unavailable containers and non-object roots across all override sources", () => {
    const nonMappings = [null, [], ["array-entry"], 42, "oops", true];
    for (const root of nonMappings) {
      expect(parsePackageJsonOverrides(JSON.stringify(root))).toEqual([]);
    }
    for (const value of [undefined, ...nonMappings]) {
      for (const document of [
        { overrides: value },
        { pnpm: value },
        { pnpm: { overrides: value } },
        { aube: value },
        { aube: { overrides: value } },
        { resolutions: value },
      ]) {
        expect(parsePackageJsonOverrides(JSON.stringify(document))).toEqual([]);
      }
    }
  });

  it("flattens nested objects of any shape into parent>child keys in document order", () => {
    type Tree = { [key: string]: Tree | string };
    type Flattened = readonly [Tree | string, readonly string[]];
    // Each value with the key suffixes it flattens to.
    const leaves: readonly Flattened[] = [
      [">=1.0.0", [""]],
      [{}, []],
    ];
    const pairUp = (values: readonly Flattened[]) =>
      values.flatMap(([left, leftKeys]) =>
        values.map(([right, rightKeys]): readonly [Tree, readonly string[]] => [
          { foo: left, "@scope/pkg@^1": right },
          [
            ...leftKeys.map((suffix) => `foo${suffix}`),
            ...rightKeys.map((suffix) => `@scope/pkg@^1${suffix}`),
          ],
        ]),
      );
    const deepen = (values: readonly Flattened[]): readonly Flattened[] => [
      ...leaves,
      ...pairUp(values).map(
        ([tree, keys]): Flattened => [tree, keys.map((key) => `>${key}`)],
      ),
    ];
    for (const [tree, keys] of pairUp(deepen(deepen(leaves)))) {
      const expected = (source: OverrideSource) =>
        keys.map((key) => ({ key, spec: ">=1.0.0", source }));
      expect(
        parsePackageJsonOverrides(JSON.stringify({ overrides: tree })),
      ).toEqual(expected("package.json:overrides"));
      expect(
        parseWorkspaceOverrides(
          JSON.stringify({ overrides: tree }),
          "pnpm-workspace.yaml",
        ),
      ).toEqual(expected("pnpm-workspace.yaml"));
    }
  });
});

describe("parseWorkspaceOverrides", () => {
  it("preserves selected overrides and their workspace source across document layouts", () => {
    const entries = [
      ["foo", ">=1.2.3"],
      ["@scope/pkg", "catalog:shared"],
      ["parent@^1>child", ">=2.0.0"],
      ["empty", ""],
    ] as const;
    for (let mask = 0; mask < 2 ** entries.length; mask++) {
      const selected = entries.filter(
        (_, index) => (mask & (1 << index)) !== 0,
      );
      const fields = [
        ["packages", ["apps/*"]],
        [
          "overrides",
          { invalidList: ["1.0.0"], ...Object.fromEntries(selected) },
        ],
        ["catalog", { "catalog-only": "^99.0.0" }],
        ["custom", { overrides: { "custom-only": ">=99.0.0" } }],
      ] as const;
      for (const source of [
        "pnpm-workspace.yaml",
        "aube-workspace.yaml",
      ] as const) {
        const expected = selected.map(([key, spec]) => ({ key, spec, source }));
        for (const ordered of [fields, fields.toReversed()]) {
          const document = Object.fromEntries(ordered);
          for (const content of [
            stringify(document),
            JSON.stringify(document),
          ]) {
            expect(parseWorkspaceOverrides(content, source)).toEqual(expected);
          }
        }
      }
    }
  });

  it("takes a key or a value without quotes as it is written", () => {
    // Every one is something other than a text in YAML 1.2 or 1.1.
    const scalars = [
      ...["0", "7", "07", "+7", "-7", "0o7", "0x7", "7_0"],
      ...["7.0", "1.10", ".5", "5.", "1e1", "1.0E+2", ".inf", ".nan"],
      ...["true", "True", "false", "no", "null", "~", "2024-01-01"],
    ];
    const source = "pnpm-workspace.yaml";
    for (const scalar of scalars) {
      for (const key of ["foo", "7", "1.10"]) {
        for (const content of [
          `overrides:\n  ${key}: ${scalar}\n`,
          `overrides:\n  ${key}:   ${scalar} # why\n`,
          `overrides: { ${key}: ${scalar} }\n`,
          `overrides:\n  rules:\n    ${key}: ${scalar}\n`,
          `overrides:\n  ${key}: "${scalar}"\n`,
        ]) {
          expect(parseWorkspaceOverrides(content, source)).toEqual([
            { key, spec: scalar, source },
          ]);
        }
        expect(
          parseWorkspaceOverrides(
            `x: &v ${scalar}\noverrides:\n  ${key}: *v\n`,
            source,
          ),
        ).toEqual([{ key, spec: scalar, source }]);
        expect(
          parseWorkspaceOverrides(
            `overrides:\n  ${key}: &v ${scalar}\nx: *v\n`,
            source,
          ),
        ).toEqual([{ key, spec: scalar, source, anchor: "v" }]);
      }
    }
  });

  it("reads grouped overrides as the same ones ungrouped, and unused as a name without rules", () => {
    const source = "pnpm-workspace.yaml";
    const read = (overrides: unknown) =>
      parseWorkspaceOverrides(stringify({ overrides }), source);
    for (const rules of [
      {},
      { foo: "1.0.0" },
      { unused: "2.0.0", rules: "3.0.0", "a>b": "4.0.0" },
    ]) {
      expect(read({ rules })).toEqual(read(rules));
      expect(read({ unused: "ignore", rules })).toEqual(read(rules));
      expect(read({ rules, unused: "warn" })).toEqual(read(rules));
    }
    for (const overrides of [
      { unused: "1.0.0" },
      { unused: "1.0.0", rules: "2.0.0" },
    ]) {
      expect(read(overrides).map(({ key, spec }) => [key, spec])).toEqual(
        Object.entries(overrides),
      );
    }
  });

  it("ignores absent or non-mapping overrides and non-mapping documents in either workspace", () => {
    const nonMappings = [null, [], ["array-entry"], 42, "oops", true];
    const documents = [
      ...nonMappings,
      ...[undefined, ...nonMappings].map((overrides) => ({ overrides })),
    ];
    for (const source of [
      "pnpm-workspace.yaml",
      "aube-workspace.yaml",
    ] as const) {
      expect(parseWorkspaceOverrides("", source)).toEqual([]);
      for (const document of documents) {
        for (const content of [stringify(document), JSON.stringify(document)]) {
          expect(parseWorkspaceOverrides(content, source)).toEqual([]);
        }
      }
    }
  });
});

describe("sharedAnchors", () => {
  it("names the anchor of each entry that another part of the file uses", () => {
    const uses = [
      { text: "", others: false },
      { text: "z: *v\n", others: true },
      { text: "z: [1, { deep: *v }]\n", others: true },
      // The same name given again is another value.
      { text: "z: &v 2\ny: *v\n", others: false },
    ];
    for (const { text, others } of uses) {
      for (const path of [["overrides"], ["overrides", "rules"]]) {
        const read = (entries: readonly string[]) => {
          const indent = "  ".repeat(path.length);
          const keys = path.map((key, at) => `${"  ".repeat(at)}${key}:\n`);
          const lines = entries.map((entry) => `${indent}${entry}\n`);
          const content = keys.join("") + lines.join("") + text;
          return Object.fromEntries(sharedAnchors(content, path));
        };
        const own = others ? { a: "v" } : {};
        expect(read(["a: &v 1", "b: 2"])).toEqual(own);
        expect(read(["&v a: 1", "b: 2"])).toEqual(own);
        expect(read(["a: { b: &v 1, c: *v }", "b: 2"])).toEqual(own);
        expect(read(["a: &v 1", "b: *v"])).toEqual({ a: "v" });
      }
    }
  });

  it("names the anchor of the whole mapping for every entry of one used from elsewhere", () => {
    const content = "x: &all\n  a: 1\n  b: 2\noverrides: *all\n";
    expect(Object.fromEntries(sharedAnchors(content, ["overrides"]))).toEqual({
      a: "all",
      b: "all",
    });
    for (const odd of ["", "overrides:\n", "overrides: []\n", "3"]) {
      expect(sharedAnchors(odd, ["overrides"]).size).toBe(0);
    }
  });

  it("goes with the override it holds", () => {
    const source = "pnpm-workspace.yaml";
    expect(
      parseWorkspaceOverrides("overrides:\n  a: &v '1'\n  b: *v\n", source),
    ).toEqual([
      { key: "a", spec: "1", source, anchor: "v" },
      { key: "b", spec: "1", source },
    ]);
  });
});

describe("buildWorkspaceDirectDeps", () => {
  it("preserves every selected dependency with its importer and dependency type", () => {
    const paths = [".", "packages/a"];
    const fields = [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ] as const;
    const edges = [
      ...paths.flatMap((importerKey, importerIndex) =>
        fields.map((depType, fieldIndex) => ({
          importerKey,
          depType,
          name: (importerIndex + fieldIndex) % 2 === 0 ? "foo" : "@scope/pkg",
          spec: `^${importerIndex + 1}.${fieldIndex}.0`,
        })),
      ),
      {
        importerKey: ".",
        depType: "dependencies" as const,
        name: "@scope/pkg",
        spec: "~3.0.0",
      },
    ];
    for (let mask = 0; mask < 2 ** edges.length; mask++) {
      const selected = edges.filter((_, index) => (mask & (1 << index)) !== 0);
      for (const reversed of [false, true]) {
        const manifests = paths.map((importerKey) => {
          const groups = fields.map(
            (depType) =>
              [
                depType,
                selected.some(
                  (edge) =>
                    edge.importerKey === importerKey &&
                    edge.depType === depType,
                )
                  ? {
                      invalidNumber: 42,
                      invalidObject: { nested: true },
                      ...Object.fromEntries(
                        selected
                          .filter(
                            (edge) =>
                              edge.importerKey === importerKey &&
                              edge.depType === depType,
                          )
                          .map(({ name, spec }) => [name, spec] as const),
                      ),
                    }
                  : "not-a-map",
              ] as const,
          );
          return [
            importerKey,
            JSON.stringify({
              name: "workspace-fixture",
              overrides: { "override-only": ">=99.0.0" },
              ...Object.fromEntries(reversed ? groups.toReversed() : groups),
            }),
          ] as const;
        });
        const result = buildWorkspaceDirectDeps(
          new Map(reversed ? manifests.toReversed() : manifests),
        );
        const names = [...new Set(selected.map(({ name }) => name))];
        expect([...result.keys()].sort()).toEqual(names.sort());
        for (const name of names) {
          const expected = selected
            .filter((edge) => edge.name === name)
            .map(({ importerKey, depType, spec }) => ({
              importerKey,
              depType,
              spec,
            }));
          // Grouping order is immaterial; every constraint must survive exactly once.
          expect(result.get(name)).toHaveLength(expected.length);
          expect(result.get(name)).toEqual(expect.arrayContaining(expected));
        }
      }
    }
  });

  it("ignores importers whose root is not an object without losing the others", () => {
    const usable = JSON.stringify({ dependencies: { foo: "^1.0.0" } });
    for (const root of ["[]", '["entry"]', "null", "42", '"oops"', "true"]) {
      for (const contents of [
        [root, usable],
        [usable, root],
      ]) {
        const result = buildWorkspaceDirectDeps(
          new Map(contents.map((content, i) => [`packages/${i}`, content])),
        );
        expect(result).toEqual(
          new Map([
            [
              "foo",
              [
                {
                  importerKey: `packages/${contents.indexOf(usable)}`,
                  depType: "dependencies",
                  spec: "^1.0.0",
                },
              ],
            ],
          ]),
        );
      }
    }
  });
});

describe("parseWorkspaceReleaseAge", () => {
  it("preserves independent release-age settings across combinations and document layouts", () => {
    const ages = [
      [[], 1440],
      [[["minimumReleaseAge", 0]], 0],
      [[["minimumReleaseAge", 60]], 60],
      [[["minimumReleaseAge", 2880]], 2880],
      [[["minimumReleaseAge", "soon"]], 1440],
    ] as const;
    const exclusions = [
      [[], []],
      [[["minimumReleaseAgeExclude", "webpack"]], ["webpack"]],
      [[["minimumReleaseAgeExclude", ""]], [""]],
      [[["minimumReleaseAgeExclude", []]], []],
      [
        [["minimumReleaseAgeExclude", ["webpack", "@myorg/*", 7, "webpack"]]],
        ["webpack", "@myorg/*", "webpack"],
      ],
    ] as const;
    expect(parseWorkspaceReleaseAge("")).toEqual(DEFAULT_RELEASE_AGE_SETTINGS);
    for (const [ageFields, minimumReleaseAge] of ages) {
      for (const [excludeFields, minimumReleaseAgeExclude] of exclusions) {
        const fields = [
          ...ageFields,
          ...excludeFields,
          ["packages", ["apps/*"]],
          [
            "custom",
            { minimumReleaseAge: 9999, minimumReleaseAgeExclude: ["decoy"] },
          ],
        ] as const;
        const expected = { minimumReleaseAge, minimumReleaseAgeExclude };
        for (const ordered of [fields, fields.toReversed()]) {
          const document = Object.fromEntries(ordered);
          for (const content of [
            stringify(document),
            JSON.stringify(document),
          ]) {
            expect(parseWorkspaceReleaseAge(content)).toEqual(expected);
          }
        }
      }
    }
  });
});

describe("unparseable manifests", () => {
  it("reports text that is not JSON as a malformed package.json", () => {
    for (const content of [
      "{invalid",
      "{not json",
      "",
      '{"a": 1,}',
      "{} {}",
      "undefined",
    ]) {
      expect(() => parsePackageJsonOverrides(content)).toThrow(
        MalformedManifestError,
      );
      for (const contents of [
        ["{}", content],
        [content, "{}"],
      ]) {
        expect(() =>
          buildWorkspaceDirectDeps(
            new Map(contents.map((text, i) => [`packages/${i}`, text])),
          ),
        ).toThrow(MalformedManifestError);
      }
    }
  });

  it("reports text that is not YAML as a malformed workspace file", () => {
    for (const content of [
      ": : :\n  bad:\n indent",
      "overrides: [\n",
      '"unclosed',
      "a: 1\na: 2\n",
    ]) {
      expect(() => parseWorkspaceReleaseAge(content)).toThrow(
        MalformedManifestError,
      );
      for (const source of [
        "pnpm-workspace.yaml",
        "aube-workspace.yaml",
      ] as const) {
        expect(() => parseWorkspaceOverrides(content, source)).toThrow(
          MalformedManifestError,
        );
      }
    }
  });
});

describe("MalformedManifestError", () => {
  it("tells what is malformed, and keeps what caused it", () => {
    for (const message of ["", "unexpected end"]) {
      for (const cause of [undefined, new Error("json")]) {
        const error = new MalformedManifestError(message, { cause });
        expect(error.message).toBe(`malformed manifest: ${message}`);
        expect(error.name).toBe("MalformedManifestError");
        expect(error.cause).toBe(cause);
      }
    }
  });
});

describe("packageJsonMappingAt", () => {
  it("gives the very mapping at the end of the path, or nothing", () => {
    for (const path of [["a"], ["a", "b"], ["a", "b", "c"]]) {
      const put = (value: unknown) =>
        path.reduceRight<unknown>((inner, key) => ({ [key]: inner }), value);
      const target = { x: "1" };
      const root = { ...(put(target) as Record<string, unknown>), z: {} };

      expect(packageJsonMappingAt(root, path)).toBe(target);
      expect(packageJsonMappingAt(root, [...path, "x"])).toBeNull();
      expect(packageJsonMappingAt(root, [...path, "x", "y"])).toBeNull();
      expect(packageJsonMappingAt(root, ["missing", ...path])).toBeNull();
      for (const value of [undefined, null, 1, "a", ["a"]]) {
        const broken = put(value) as Record<string, unknown>;
        expect(packageJsonMappingAt(broken, path)).toBeNull();
      }
      expect(packageJsonMappingAt(root, [])).toBe(root);
    }
  });
});

describe("collectOverridesFromMap", () => {
  it("gives one entry for each text, keyed by the way to it", () => {
    const leaves: readonly (readonly [string[], string])[] = [
      [["a"], "1"],
      [["b", "c"], "2"],
      [["b", "@s/d@^1"], "3"],
      [["e", "f", "g"], "4"],
    ];
    for (let picked = 0; picked < 2 ** leaves.length; picked++) {
      const kept = leaves.filter((_, nth) => (picked >> nth) & 1);
      const root: Record<string, unknown> = { none: null, list: ["1"], n: 1 };
      for (const [path, spec] of kept) {
        let node = root;
        for (const key of path.slice(0, -1)) {
          node[key] ??= {};
          node = node[key] as Record<string, unknown>;
        }
        node[path.at(-1) ?? ""] = spec;
      }
      const source = "package.json:overrides";
      expect(collectOverridesFromMap(root, source)).toEqual(
        kept.map(([path, spec]) => ({ key: path.join(">"), spec, source })),
      );
      expect(collectOverridesFromMap(root, source, "top")).toEqual(
        kept.map(([path, spec]) => ({
          key: ["top", ...path].join(">"),
          spec,
          source,
        })),
      );
    }
  });
});

describe("parseManifestJson", () => {
  it("reads any JSON value back, and refuses what is not JSON, keeping why", () => {
    for (const value of [null, true, 0, "a", [], {}, { a: { b: ["é"] } }]) {
      for (const indent of [undefined, 2, "\t"]) {
        const text = JSON.stringify(value, null, indent);
        expect(parseManifestJson(text)).toEqual(value);
        expect(parseManifestJson(`\r\n${text}\n`)).toEqual(value);
        // A byte order mark before the text is no part of it.
        expect(parseManifestJson(`\uFEFF${text}`)).toEqual(value);
        expect(parseManifestJson(`\uFEFF\r\n${text}\n`)).toEqual(value);
      }
    }
    for (const text of [
      "",
      " ",
      "{",
      '{"a":1,}',
      "{a: 1}",
      "// a\n{}",
      "{}{}",
      "\uFEFF",
      "\uFEFF\uFEFF{}",
      "{}\uFEFF",
    ]) {
      let caught: unknown;
      try {
        parseManifestJson(text);
      } catch (error) {
        caught = error;
      }
      if (!(caught instanceof MalformedManifestError)) {
        throw new Error(`not refused: ${text}`);
      }
      expect(caught.cause).toBeInstanceOf(SyntaxError);
    }
  });
});

describe("parseWorkspaceYaml", () => {
  it("reads back what was written, or tells why it cannot", () => {
    for (const value of [null, 1, "a", ["a"], {}, { overrides: { a: "1" } }]) {
      expect(parseWorkspaceYaml(stringify(value))).toEqual(value);
      expect(parseWorkspaceYaml(`# note\n${JSON.stringify(value)}`)).toEqual(
        value,
      );
    }
    // pnpm reads a workspace file that starts with a byte order mark.
    for (const value of [{}, { a: 1, overrides: { a: "1" }, b: ["c"] }]) {
      for (const text of [
        stringify(value),
        `# note\n${stringify(value)}`,
        `---\n${stringify(value)}`,
        JSON.stringify(value),
        JSON.stringify(value, null, 2),
      ]) {
        for (const lineBreak of ["\n", "\r\n"]) {
          expect(
            parseWorkspaceYaml(`\uFEFF${text.replaceAll("\n", lineBreak)}`),
          ).toEqual(value);
        }
      }
    }
    for (const text of ["a: [", "a: 1\na: 2", 'a: "']) {
      let caught: unknown;
      try {
        parseWorkspaceYaml(text);
      } catch (e) {
        caught = e;
      }
      if (!(caught instanceof MalformedManifestError)) {
        throw new Error(`read ${JSON.stringify(text)}`);
      }
      expect(caught.cause).toBeInstanceOf(Error);
    }
  });
});

describe("workspaceOverridesPath", () => {
  it("leads into rules only where rules is a mapping, whatever is next to it", () => {
    const nonMappings = [undefined, null, "1.0.0", "", 1, true, [], ["a"]];
    const mappings = [{}, { foo: "1.0.0" }, { rules: "1.0.0" }, { rules: {} }];
    const siblings = [{}, { unused: "warn" }, { foo: "1.0.0", 日本: {} }];
    const settings = [{}, { packages: ["a"] }, { rules: { foo: "1.0.0" } }];
    for (const setting of settings) {
      for (const sibling of siblings) {
        for (const [values, path] of [
          [mappings, ["overrides", "rules"]],
          [nonMappings, ["overrides"]],
        ] as const) {
          for (const rules of values) {
            const parsed = { ...setting, overrides: { ...sibling, rules } };
            const before = structuredClone(parsed);
            expect(workspaceOverridesPath(parsed)).toEqual(path);
            expect(parsed).toEqual(before);
          }
        }
        expect(
          workspaceOverridesPath({ ...setting, overrides: sibling }),
        ).toEqual(["overrides"]);
      }
      for (const overrides of nonMappings) {
        expect(workspaceOverridesPath({ ...setting, overrides })).toEqual([
          "overrides",
        ]);
      }
    }
    for (const parsed of nonMappings) {
      expect(workspaceOverridesPath(parsed)).toEqual(["overrides"]);
    }
  });
});
