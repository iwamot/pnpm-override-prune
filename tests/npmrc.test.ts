import { describe, expect, it } from "bun:test";
import {
  assertRegistryUrl,
  authorizationFor,
  buildRegistryConfig,
  DEFAULT_REGISTRY,
  envConfig,
  envRegistry,
  expandEnv,
  hasReference,
  iniText,
  isRegistryKey,
  NpmrcConfigError,
  nerfDart,
  parseNpmrc,
  projectEntries,
  registryFor,
  scopeOf,
  stripTrailingSlash,
  unquote,
  userEntries,
  userNpmrcPath,
} from "../src/npmrc.ts";
import recorded from "./fixtures/npmrc.json";

describe("parseNpmrc", () => {
  it("recovers each selected setting across equivalent ini encodings", () => {
    const entries = [
      ["registry", "https://example.com/npm/?mirror=a=b"],
      ["//host/:_authToken", "abc=def"],
      ["save-exact", "true"],
      ["empty", ""],
      ["mismatched", "\"mismatched'"],
      ["unicode", "日本語 MixedCase=Value"],
    ] as const;
    for (let mask = 0; mask < 2 ** entries.length; mask++) {
      const selected = entries.filter(
        (_, index) => (mask & (1 << index)) !== 0,
      );
      for (const ordered of [selected, selected.toReversed()]) {
        for (const quote of ["", '"', "'"]) {
          for (const space of ["", " ", "\t"]) {
            const ignored = [
              "# ignored=value",
              "; ignored=value",
              "",
              "[section=ignored]",
              "no-equals-sign",
            ];
            const lines = [
              ...ignored,
              ...ordered.flatMap(([key, value]) => [
                `${space}${quote}${key}${quote}${space}=${space}${quote}${value}${quote}${space}`,
                ...ignored,
              ]),
            ].map((line) => space + line + space);
            for (const newline of ["\n", "\r\n"]) {
              expect(parseNpmrc(lines.join(newline))).toEqual(
                ordered.map(([key, value]) => [key, value]),
              );
            }
          }
        }
      }
    }
  });

  it("gives a key as often as it is written, with its variables as they are", () => {
    const settings: [string, string][] = [
      ["a", "1"],
      ["a", `\${A:-2}`],
      [`//\${B}/:_authToken`, "x"],
    ];
    const text = settings.map(([key, value]) => `${key}=${value}`).join("\n");
    expect(parseNpmrc(text)).toEqual(settings);
  });
});

describe("userEntries", () => {
  it("expands composed fragments once while preserving escaped references", () => {
    for (const env of [
      { LEFT: "https", RIGHT: "example.com" },
      { LEFT: "", RIGHT: `\${MISSING}` },
      { LEFT: "$&=$1", RIGHT: "日本語\\value" },
    ]) {
      // Each fragment declares its meaning without reusing the expansion regex.
      const fragments = [
        { encoded: "literal", expanded: "literal" },
        { encoded: `\${LEFT}`, expanded: env.LEFT },
        { encoded: `\${RIGHT}`, expanded: env.RIGHT },
        { encoded: `\\\${MISSING}`, expanded: `\${MISSING}` },
        { encoded: `\\\\\${LEFT}`, expanded: `\\\\${env.LEFT}` },
        { encoded: `\\\\\\\${MISSING}`, expanded: `\\\\\${MISSING}` },
        { encoded: `\\\\\\\\\${RIGHT}`, expanded: `\\\\\\\\${env.RIGHT}` },
      ];
      for (const left of fragments) {
        for (const right of fragments) {
          for (const separator of ["", "://", "|"]) {
            const encoded = left.encoded + separator + right.encoded;
            const expected = left.expanded + separator + right.expanded;
            expect(userEntries(`token=${encoded}`, env)).toEqual(
              new Map([["token", expected]]),
            );
          }
        }
      }
    }
  });

  it("expands keys as well, and takes the last of the same key", () => {
    for (const host of ["a.example", ""]) {
      for (const [first, last] of [
        [`//\${HOST}/:_auth`, `//${host}/:_auth`],
        [`//${host}/:_auth`, `//\${HOST}/:_auth`],
      ]) {
        expect(
          userEntries(`${first}=first\n${last}=last`, { HOST: host }),
        ).toEqual(new Map([[`//${host}/:_auth`, "last"]]));
      }
    }
  });
});

const REFERENCES = [
  `\${A}`,
  `x\${A}y`,
  `\\\${A}`,
  `\${A-}`,
  `\${A:-b}`,
  `\${A?}`,
];
const PLAIN = ["", "a", "$A", "{A}", `\${}`, `\${A`];

describe("hasReference", () => {
  it("finds a variable wherever it stands, escaped or not", () => {
    for (const reference of REFERENCES) {
      for (const text of PLAIN) {
        expect(hasReference(text)).toBe(false);
        expect(hasReference(`${reference} ${text}`)).toBe(true);
        expect(hasReference(`${text} ${reference}`)).toBe(true);
      }
    }
  });
});

describe("isRegistryKey", () => {
  it("is the default registry or that of a scope", () => {
    for (const key of ["registry", "@s:registry", "@my-org:registry"]) {
      expect(isRegistryKey(key)).toBe(true);
      expect(isRegistryKey(`${key}-extra`)).toBe(false);
      expect(isRegistryKey(`x${key}`)).toBe(false);
    }
    expect(isRegistryKey("//registry/:_authToken")).toBe(false);
  });
});

describe("projectEntries", () => {
  it("leaves out what refers to a variable, and names the credentials among it", () => {
    for (const key of ["other", "//h/:_auth", "//h/:_authToken"]) {
      for (const reference of REFERENCES) {
        for (const [name, value] of [
          [key, reference],
          [reference + key, "x"],
        ]) {
          for (const before of ["", `${name}=kept\n`]) {
            const text = `${before}a=1\n${name}=${value}\nb=$A`;
            const { entries, ignored } = projectEntries(text);
            expect(Object.fromEntries(entries)).toEqual({
              a: "1",
              b: "$A",
              // The value written before it stays, unless the name is at fault.
              ...(before !== "" && name === key ? { [key]: "kept" } : {}),
            });
            const lines = before !== "" && name !== key ? 2 : 1;
            expect(ignored).toEqual(
              key === "other" ? [] : Array(lines).fill(name),
            );
          }
        }
      }
    }
  });

  it("fails on a registry that refers to one, and names it", () => {
    for (const key of ["registry", "@s:registry"]) {
      for (const reference of REFERENCES) {
        const line = `${key}=https://${reference}/`;
        expect(() => projectEntries(`a=1\n ${line} \n`)).toThrow(
          new NpmrcConfigError(
            `environment variables are not expanded in the project's .npmrc, so move this to the user's: ${line}`,
          ),
        );
      }
    }
  });
});

describe("userNpmrcPath", () => {
  it("selects the configured path independently of key casing, home, and unrelated environment entries", () => {
    const homes = [
      ["/home/me", "/home/me/.npmrc"],
      ["/home/日本語 dir", "/home/日本語 dir/.npmrc"],
      ["/", "/.npmrc"],
    ] as const;
    for (const [home, fallback] of homes) {
      for (const key of [
        "npm_config_userconfig",
        "NPM_CONFIG_USERCONFIG",
        "NpM_CoNfIg_UsErCoNfIg",
      ]) {
        for (const [configured, expected] of [
          [undefined, fallback],
          ["", fallback],
          ["/tmp/ci/.npmrc", "/tmp/ci/.npmrc"],
          ["設定 dir/[local]#?.npmrc", "設定 dir/[local]#?.npmrc"],
        ] as const) {
          const fields = [
            ["npm_config_registry", "https://registry.example.test/"],
            ["npm_config_userconfig_extra", "wrong-suffix"],
            ["other_npm_config_userconfig", "wrong-prefix"],
            ...(configured === undefined ? [] : [[key, configured] as const]),
          ] as const;
          for (const ordered of [fields, fields.toReversed()]) {
            expect(userNpmrcPath(Object.fromEntries(ordered), home)).toBe(
              expected,
            );
          }
        }
      }
    }
  });
});

describe("buildRegistryConfig", () => {
  it("merges each key with project precedence and lets the environment select the default registry", () => {
    const settings = [
      ["registry", "https://user.example.com", "https://project.example.com/"],
      [
        "@myorg:registry",
        "https://user-scope.example.com/",
        "https://project-scope.example.com/",
      ],
      ["//host/:_authToken", "user-token", "project-token"],
      ["save-exact", "false", "true"],
    ] as const;
    const environments = [
      {},
      { npm_config_registry: "https://env.example.com" },
      { NPM_CONFIG_REGISTRY: "https://env.example.com/" },
      { NpM_CoNfIg_ReGiStRy: "https://env.example.com/" },
    ];
    for (let mask = 0; mask < 2 ** (settings.length * 2); mask++) {
      const user = Object.fromEntries(
        settings.flatMap(([key, value], index) =>
          (mask & (1 << index)) === 0 ? [] : [[key, value] as const],
        ),
      );
      const project = Object.fromEntries(
        settings.flatMap(([key, , value], index) =>
          (mask & (1 << (index + settings.length))) === 0
            ? []
            : [[key, value] as const],
        ),
      );
      // Record overlay defines precedence without sharing the merge implementation.
      const expectedEntries = { ...user, ...project };
      const fileRegistry = project.registry ?? user.registry;
      for (const [envIndex, env] of environments.entries()) {
        const expectedRegistry =
          envIndex === 0
            ? (fileRegistry?.replace(/\/$/, "") ?? DEFAULT_REGISTRY)
            : "https://env.example.com";
        for (const reversed of [false, true]) {
          const text = (entries: Record<string, string>) => {
            const pairs = Object.entries(entries);
            const lines = (reversed ? pairs.toReversed() : pairs).map(
              ([key, value]) => `${key}=${value}`,
            );
            return lines.length === 0
              ? reversed
                ? ""
                : null
              : lines.join("\n");
          };
          const config = buildRegistryConfig({
            env,
            projectNpmrc: text(project),
            userNpmrc: text(user),
          });
          expect(config.defaultRegistry).toBe(expectedRegistry);
          expect(Object.fromEntries(config.entries)).toEqual(expectedEntries);
        }
      }
    }
  });

  it("rejects a default or scope registry that is not a URL, from whichever layer it comes", () => {
    const rejected = ["not a url", "npm.example.com/", "//host/", ""];
    const accepted = ["https://npm.example.com/", "http://localhost:4873"];
    for (const url of [...rejected, ...accepted]) {
      for (const input of [
        {
          env: { npm_config_registry: url },
          projectNpmrc: null,
          userNpmrc: null,
        },
        ...["registry", "@myorg:registry"].flatMap((key) => [
          { env: {}, projectNpmrc: `${key}=${url}`, userNpmrc: null },
          { env: {}, projectNpmrc: null, userNpmrc: `${key}=${url}` },
        ]),
      ]) {
        const build = () => buildRegistryConfig(input);
        // An environment variable set to nothing is not a setting.
        const unset = url === "" && Object.keys(input.env).length > 0;
        if (rejected.includes(url) && !unset) {
          expect(build).toThrow(
            new NpmrcConfigError(`invalid registry url: ${url}`),
          );
        } else {
          expect(build).not.toThrow();
        }
      }
    }
  });

  it("checks no setting other than the registries for a URL", () => {
    for (const key of [
      "@myorg:always-auth",
      "@myorg:registry-extra",
      "myorg:registry",
      "//host/:_authToken",
    ]) {
      for (const value of ["true", "not a url", ""]) {
        const config = buildRegistryConfig({
          env: {},
          projectNpmrc: `${key}=${value}\n@myorg:registry=https://npm.example.com/`,
          userNpmrc: null,
        });
        expect(config.entries.get(key)).toBe(value);
      }
    }
  });

  it("expands variables of the user's file only", () => {
    const line = `//h/:_authToken=\${TOKEN}`;
    for (const env of [{}, { TOKEN: "secret" }]) {
      const value = "TOKEN" in env ? "secret" : "";
      for (const [projectNpmrc, userNpmrc, token, ignored] of [
        [null, line, value, []],
        [line, null, undefined, ["//h/:_authToken"]],
        [line, line, value, ["//h/:_authToken"]],
        ["//h/:_authToken=project", line, "project", []],
        [line, "//h/:_authToken=user", "user", ["//h/:_authToken"]],
      ] as const) {
        const config = buildRegistryConfig({ env, projectNpmrc, userNpmrc });
        expect(config.entries.get("//h/:_authToken")).toBe(token);
        expect(config.ignored).toEqual([...ignored]);
      }
    }
  });
});

/**
 * What this tool does that no version of pnpm does, and why. The rest of the
 * recorded files are read as at least one of the versions reads them: where
 * they disagree, following any is right for someone.
 */
const UNLIKE_PNPM = [
  {
    why: "a # right after the URL is a part of it, as pnpm 12 has it, and the request it sent named no package",
    is: (file: RecordedFile) => file.project?.includes("/npm/#c") === true,
  },
  {
    why: "a user name with a password is not read",
    is: (file: RecordedFile) =>
      `${file.project}${file.user}`.includes(":_password="),
  },
  {
    why: "credentials that name no registry are not sent to any",
    is: (file: RecordedFile) =>
      /^_auth(Token)?=/m.test(file.project ?? file.user ?? ""),
  },
];

type RecordedFile = (typeof recorded.files)[number];

describe("buildRegistryConfig and registryFor", () => {
  it("send a package where pnpm sent it, with the same credentials", () => {
    const unexpected: unknown[] = [];
    for (const file of recorded.files) {
      let ours: string;
      try {
        const { baseUrl, authorization } = registryFor(
          file.name,
          buildRegistryConfig({
            env: file.env,
            projectNpmrc: file.project,
            userNpmrc: file.user,
          }),
        );
        // A header loses the space at its end on the way.
        ours = `${new URL(baseUrl)} ${authorization?.trim()}`;
      } catch (error) {
        expect(error).toBeInstanceOf(NpmrcConfigError);
        ours = "nowhere";
      }
      const theirs = file.answers.map((answer) =>
        answer === null
          ? "nowhere"
          : `${new URL(answer.registry)} ${answer.authorization ?? undefined}`,
      );
      const like = !UNLIKE_PNPM.some(({ is }) => is(file));
      if (theirs.includes(ours) !== like) {
        unexpected.push({ file, ours, theirs });
      }
    }
    expect(unexpected).toEqual([]);
  });
});

describe("registryFor", () => {
  function configFrom(projectNpmrc: string, env = {}) {
    return buildRegistryConfig({ env, projectNpmrc, userNpmrc: null });
  }

  it("routes exact scopes independently of the default registry and configuration order", () => {
    const scopes = [
      ["@myorg:registry", "https://npm.example.com"],
      ["@myorg-extra:registry", "https://other.example.com/team"],
    ] as const;
    for (let mask = 0; mask < 2 ** scopes.length; mask++) {
      const selected = scopes.filter((_, index) => (mask & (1 << index)) !== 0);
      for (const [env, fallback] of [
        [{}, DEFAULT_REGISTRY],
        [
          { npm_config_registry: "https://env.example.com/" },
          "https://env.example.com",
        ],
      ] as const) {
        const org = (mask & 1) === 0 ? fallback : scopes[0][1];
        const extra = (mask & 2) === 0 ? fallback : scopes[1][1];
        for (const ordered of [selected, selected.toReversed()]) {
          const config = configFrom(
            ordered.map(([key, url]) => `${key}=${url}/`).join("\n"),
            env,
          );
          for (const [name, baseUrl] of [
            ["lodash", fallback],
            ["@myorg/pkg", org],
            ["@myorg/other", org],
            ["@myorg-extra/pkg", extra],
            ["@other/pkg", fallback],
            ["@myorg", fallback],
          ] as const) {
            expect(registryFor(name, config)).toEqual({
              baseUrl,
              authorization: null,
            });
          }
        }
      }
    }
  });

  it("selects credentials by path specificity, then bearer preference, independent of entry order", () => {
    const prefixes = ["/", "/team/", "/team/api/npm/repo/"];
    // Eligible ancestor ranks are explicit, independent of URL prefix parsing.
    const targets = [
      { path: "", ancestors: [0] },
      { path: "/team", ancestors: [1, 0] },
      { path: "/team/api/npm/repo", ancestors: [2, 1, 0] },
      { path: "/team/api/npm/repository", ancestors: [1, 0] },
      { path: "/other", ancestors: [0] },
    ];
    for (const [protocol, host] of [
      ["https", "host.example.com"],
      ["http", "host.example.com:4873"],
    ]) {
      for (let mask = 0; mask < 2 ** (prefixes.length * 2); mask++) {
        const credentials = prefixes.flatMap((prefix, rank) =>
          [
            { field: "_authToken", value: `token-${rank}`, scheme: "Bearer" },
            {
              field: "_auth",
              value: btoa(`user-${rank}:password`),
              scheme: "Basic",
            },
          ].flatMap(({ field, value, scheme }, index) =>
            (mask & (1 << (rank * 2 + index))) === 0
              ? []
              : [
                  {
                    rank,
                    line: `//${host}${prefix}:${field}=${value}`,
                    authorization: `${scheme} ${value}`,
                  },
                ],
          ),
        );
        for (const { path, ancestors } of targets) {
          const baseUrl = `${protocol}://${host}${path}`;
          const preferred = ancestors.flatMap((rank) =>
            credentials.filter((entry) => entry.rank === rank),
          );
          const expected = {
            baseUrl,
            authorization: preferred[0]?.authorization ?? null,
          };
          for (const trailingSlash of ["", "/"]) {
            const lines = [
              `registry=${baseUrl}${trailingSlash}`,
              "//other.example.com/:_authToken=foreign-host",
              "//host.example.com:9999/:_authToken=foreign-port",
              `//${host}/unrelated/:_authToken=unrelated-path`,
              ...credentials.map(({ line }) => line),
            ];
            for (const ordered of [lines, lines.toReversed()]) {
              expect(
                registryFor("lodash", configFrom(ordered.join("\n"))),
              ).toEqual(expected);
            }
          }
        }
      }
    }
  });
});

describe("envConfig", () => {
  it("finds a setting however its name is cased, and no other", () => {
    for (const name of [
      "npm_config_registry",
      "NPM_CONFIG_REGISTRY",
      "npm_config_REGISTRY",
    ]) {
      for (const value of ["", "https://r.example"]) {
        const env = { registry: "x", npm_config_registry_: "y", [name]: value };
        // One set to nothing is not a setting.
        expect(envConfig(env, "registry")).toBe(value || undefined);
        expect(envConfig(env, "userconfig")).toBeUndefined();
      }
    }
    expect(envConfig({}, "registry")).toBeUndefined();
  });
});

describe("envRegistry", () => {
  it("takes pnpm's own variable first, in upper case before lower, and npm's after it", () => {
    const names = [
      "PNPM_CONFIG_REGISTRY",
      "pnpm_config_registry",
      "npm_config_registry",
    ];
    const values = [undefined, "", "https://r.example"];
    for (const upper of values) {
      for (const lower of values) {
        for (const npm of values) {
          const given = [upper, lower, npm].flatMap((value, rank) =>
            value === undefined
              ? []
              : [[names[rank], value && `${value}/${rank}`] as const],
          );
          // One set to nothing is not a setting.
          const first = given.find(([, value]) => value);
          for (const ordered of [given, given.toReversed()]) {
            const env = {
              ...Object.fromEntries(ordered),
              Pnpm_Config_Registry: "https://other.example",
            };
            expect(envRegistry(env)).toBe(first?.[1]);
          }
        }
      }
    }
  });
});

describe("expandEnv", () => {
  it("replaces a reference unless an odd number of backslashes is before it", () => {
    for (let slashes = 0; slashes < 5; slashes++) {
      for (const value of ["", "secret", `\${B}`, "$&"]) {
        for (const [before, after] of [
          ["", ""],
          ["x ", "/y"],
          ["$", "}"],
        ]) {
          const escapes = "\\".repeat(slashes);
          const text = `${before}${escapes}\${A}${after}`;
          const read = expandEnv(text, { A: value });
          expect(read).toBe(
            slashes % 2 === 0
              ? `${before}${escapes}${value}${after}`
              : `${before}${escapes.slice(1)}\${A}${after}`,
          );
        }
      }
    }
  });

  it("falls back to the default of a variable without a value", () => {
    for (const fallback of ["", "d", "a:-b", "x-y", "https://r.example/"]) {
      for (const current of [undefined, "", "set"]) {
        const env = { A: current };
        for (const [before, after] of [
          ["", ""],
          ["x ", "/y"],
        ]) {
          const read = (operator: string) =>
            expandEnv(`${before}\${A${operator}${fallback}}${after}`, env);
          expect(read("-")).toBe(`${before}${current ?? fallback}${after}`);
          expect(read(":-")).toBe(`${before}${current || fallback}${after}`);
        }
        const escaped = `\\\${A:-${fallback}}`;
        expect(expandEnv(escaped, env)).toBe(escaped.slice(1));
      }
    }
  });

  it("leaves text without a reference alone, and drops an unset one", () => {
    for (const text of ["", "plain", "$A", `\${}`, "{A}", `\${A`]) {
      expect(expandEnv(text, {})).toBe(text);
    }
    for (const env of [{}, { B: "b" }, { A: undefined }]) {
      expect(expandEnv(`x\${A}y`, env)).toBe("xy");
    }
  });
});

describe("unquote", () => {
  it("takes off one pair of the same quotes around the whole", () => {
    for (const inner of ["", "a", "a b", "'", '"', '"a"', "'a'"]) {
      for (const quote of ['"', "'"]) {
        expect(unquote(`${quote}${inner}${quote}`)).toBe(inner);
        expect(unquote(`${quote}a${inner}b`)).toBe(`${quote}a${inner}b`);
        expect(unquote(`a${inner}b${quote}`)).toBe(`a${inner}b${quote}`);
      }
    }
    for (const text of ["", '"', "'", "a", `"a'`, `'a"`]) {
      expect(unquote(text)).toBe(text);
    }
  });
});

describe("iniText", () => {
  it("reads the text before a comment, and quoted text as it is", () => {
    const texts = ["", "a", "https://r.example/npm/", "a#b", "a;b", "a b"];
    for (const text of texts) {
      expect(iniText(text)).toBe(text);
      for (const mark of [";", "#"]) {
        for (const note of ["", "c", " c", ` c ${mark} d`, "c=d"]) {
          for (const space of [" ", "\t", "  "]) {
            const noted = `${text}${space}${mark}${note}`;
            expect(iniText(noted)).toBe(text);
            for (const quote of ['"', "'"]) {
              expect(iniText(`${quote}${noted}${quote}`)).toBe(noted);
            }
          }
        }
      }
    }
  });
});

const BASES = [
  "https://r.example",
  "http://localhost:4873",
  "https://r.example/npm",
  "https://r.example/a/b/",
];

describe("stripTrailingSlash", () => {
  it("gives the same registry with and without the last slash", () => {
    for (const url of BASES) {
      const bare = stripTrailingSlash(url);
      expect(bare.endsWith("/")).toBe(false);
      expect(url.startsWith(bare)).toBe(true);
      expect(stripTrailingSlash(`${bare}/`)).toBe(bare);
    }
  });
});

describe("assertRegistryUrl", () => {
  it("lets a URL through and names what is none", () => {
    for (const url of BASES) {
      expect(() => assertRegistryUrl(url)).not.toThrow();
    }
    for (const value of ["", "r.example", "//r.example", "https://", "/npm"]) {
      expect(() => assertRegistryUrl(value)).toThrow(
        new NpmrcConfigError(`invalid registry url: ${value}`),
      );
    }
  });
});

describe("scopeOf", () => {
  it("is what stands before the slash of a scoped name", () => {
    for (const rest of ["pkg", "a-b", "a.b"]) {
      for (const scope of ["@s", "@my-org"]) {
        expect(scopeOf(`${scope}/${rest}`)).toBe(scope);
        expect(scopeOf(scope)).toBeNull();
      }
      expect(scopeOf(rest)).toBeNull();
      expect(scopeOf(`s/${rest}`)).toBeNull();
    }
  });
});

describe("nerfDart", () => {
  it("is the registry without its protocol, ending in a slash", () => {
    for (const url of BASES.map(stripTrailingSlash)) {
      expect(`${new URL(url).protocol}${nerfDart(url)}`).toBe(`${url}/`);
    }
    // A port that the protocol stands for is left out.
    expect(nerfDart("https://r.example:443/npm")).toBe("//r.example/npm/");
  });
});

describe("authorizationFor", () => {
  it("takes the credentials of the longest path that has any", () => {
    const paths = ["//r.example/", "//r.example/a/", "//r.example/a/b/"];
    const kinds = ["_authToken", "_auth"];
    const all = paths.flatMap((path) => kinds.map((k) => `${path}:${k}`));
    for (let picked = 0; picked < 2 ** all.length; picked++) {
      const keys = all.filter((_, nth) => (picked >> nth) & 1);
      const entries = new Map([
        ...keys.map((key) => [key, `of ${key}`] as const),
        ["//other.example/:_authToken", "other"],
        ["_authToken", "unscoped"],
      ]);
      for (const [depth, base] of [
        "https://r.example",
        "https://r.example/a",
        "https://r.example/a/b",
      ].entries()) {
        const best = paths
          .slice(0, depth + 1)
          .toReversed()
          .flatMap((path) => kinds.map((k) => `${path}:${k}`))
          .find((key) => keys.includes(key));
        const scheme = best?.endsWith("_authToken") ? "Bearer" : "Basic";
        expect(authorizationFor(base, entries)).toBe(
          best === undefined ? null : `${scheme} of ${best}`,
        );
        // Basic credentials set to nothing are the same as none.
        const emptied = new Map(entries);
        for (const key of all) {
          if (key.endsWith(":_auth") && !keys.includes(key)) {
            emptied.set(key, "");
          }
        }
        expect(authorizationFor(base, emptied)).toBe(
          authorizationFor(base, entries),
        );
      }
    }
  });
});
