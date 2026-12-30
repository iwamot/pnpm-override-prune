import { expect, test } from "bun:test";
import {
  authorizationFor,
  buildRegistryConfig,
  credentialAt,
  credentialPaths,
  type Env,
  envConfig,
  envRegistry,
  expandEnv,
  hasReference,
  iniText,
  isRegistryKey,
  judgeProjectSetting,
  masked,
  nerfDart,
  type ProjectEntries,
  type ProjectSetting,
  parseNpmrc,
  parseNpmrcLine,
  projectEntries,
  type RegistryConfig,
  type RegistryConfigInput,
  type RegistryTarget,
  registriesIn,
  registryFor,
  scopeOf,
  splitCredentials,
  stripTrailingSlash,
  unquote,
  userEntries,
  userNpmrcPath,
} from "../src/npmrc_logic.ts";
import type { Parsed } from "../src/parsed_logic.ts";

// What is expected here was compared with pnpm 10.34.10, 11.29.1 and 12.29.0.
// Where they disagree, it is what at least one of them does.

test.each<[env: Env, key: string, want: string | undefined]>([
  [{ npm_config_registry: "a" }, "registry", "a"],
  [{ NPM_CONFIG_REGISTRY: "a" }, "registry", "a"],
  [{ Npm_Config_UserConfig: "a" }, "userconfig", "a"],
  // One set to nothing is as if it were not set.
  [{ NPM_CONFIG_REGISTRY: "", npm_config_registry: "a" }, "registry", "a"],
  [{ npm_config_registry: "" }, "registry", undefined],
  [{ npm_config_registry: undefined }, "registry", undefined],
  [{ registry: "a", npm_config_registry_x: "b" }, "registry", undefined],
  [{}, "registry", undefined],
])("envConfig(%j, %j) is %j", (env, key, want) => {
  expect(envConfig(env, key)).toStrictEqual(want);
});

test.each<[env: Env, want: string | undefined]>([
  [
    {
      npm_config_registry: "npm",
      pnpm_config_registry: "lower",
      PNPM_CONFIG_REGISTRY: "upper",
    },
    "upper",
  ],
  [{ npm_config_registry: "npm", pnpm_config_registry: "lower" }, "lower"],
  [{ NPM_CONFIG_REGISTRY: "npm", PNPM_CONFIG_REGISTRY: "" }, "npm"],
  [{ Pnpm_Config_Registry: "mixed" }, undefined],
  [{}, undefined],
])("envRegistry(%j) is %j", (env, want) => {
  expect(envRegistry(env)).toStrictEqual(want);
});

test.each<[env: Env, homeDir: string, want: string]>([
  [{}, "/home/a", "/home/a/.npmrc"],
  [{ NPM_CONFIG_USERCONFIG: "/tmp/npmrc" }, "/home/a", "/tmp/npmrc"],
  [{ npm_config_userconfig: "" }, "/home/a", "/home/a/.npmrc"],
])("userNpmrcPath(%j, %j) is %j", (env, homeDir, want) => {
  expect(userNpmrcPath(env, homeDir)).toStrictEqual(want);
});

test.each<[text: string, want: boolean]>([
  [`\${A}`, true],
  [`a\${A-b}c`, true],
  [`\${A:-}`, true],
  // An escaped one is refused as well: pnpm takes it for one.
  [`\\\${A}`, true],
  ["$A", false],
  [`\${}`, false],
  [`\${A`, false],
  ["", false],
])("hasReference(%j) is %j", (text, want) => {
  expect(hasReference(text)).toStrictEqual(want);
});

test.each<[value: string, env: Env, want: string]>([
  [`a\${A}b\${B}`, { A: "1", B: "2" }, "a1b2"],
  [`a\${NONE}b`, {}, "ab"],
  [`\${EMPTY}`, { EMPTY: "" }, ""],
  // The two kinds of default differ for a variable set to nothing.
  [`\${NONE-x}|\${NONE:-x}`, {}, "x|x"],
  [`\${EMPTY-x}|\${EMPTY:-x}`, { EMPTY: "" }, "|x"],
  [`\${A-x}|\${A:-x}`, { A: "1" }, "1|1"],
  [`\${NONE:-}`, {}, ""],
  // Backslashes, of which an odd number escapes.
  [`\\\${A}`, { A: "1" }, `\${A}`],
  [`\\\\\${A}`, { A: "1" }, "\\\\1"],
  [`\\\\\\\${A}`, { A: "1" }, `\\\\\${A}`],
  // What a variable holds is not expanded again.
  [`\${A}`, { A: `\${B}`, B: "2" }, `\${B}`],
  [`\${toString}`, {}, ""],
  [`\${NONE?}`, {}, ""],
  [`$A \${} \${A`, { A: "1" }, `$A \${} \${A`],
  ["", {}, ""],
])("expandEnv(%j, %j) is %j", (value, env, want) => {
  expect(expandEnv(value, env)).toStrictEqual(want);
});

test.each<[value: string, want: string]>([
  ['"a b"', "a b"],
  ["'a b'", "a b"],
  [`"'a'"`, "'a'"],
  ['""', ""],
  [`"a'`, `"a'`],
  ['"a', '"a'],
  ['"', '"'],
  ["a", "a"],
  ["", ""],
])("unquote(%j) is %j", (value, want) => {
  expect(unquote(value)).toStrictEqual(want);
});

test.each<[text: string, want: string]>([
  ["http://r.example/ ; c", "http://r.example/"],
  ["http://r.example/\t# c", "http://r.example/"],
  ["a ;b ;c", "a"],
  // pnpm 12 has what comes with no space before it in the value.
  ["http://r.example/;c", "http://r.example/;c"],
  ["http://r.example/#c", "http://r.example/#c"],
  ['"a ; b"', "a ; b"],
  ['"a" ; b', '"a"'],
  ["a b", "a b"],
  ["", ""],
])("iniText(%j) is %j", (text, want) => {
  expect(iniText(text)).toStrictEqual(want);
});

test.each<[line: string, want: readonly [string, string] | null]>([
  ["registry=http://r.example/", ["registry", "http://r.example/"]],
  ["  registry =  http://r.example/  ", ["registry", "http://r.example/"]],
  ["//r.example/:_auth=YTpi==", ["//r.example/:_auth", "YTpi=="]],
  [`"registry" = 'http://r.example/'`, ["registry", "http://r.example/"]],
  ["a=", ["a", ""]],
  ["=a", ["", "a"]],
  // An editor may put a byte order mark first, which is a space to JavaScript.
  ["\uFEFFregistry=a", ["registry", "a"]],
  ["a", null],
  ["# a=b", null],
  ["  ; a=b", null],
  ["[a=b]", null],
  ["", null],
])("parseNpmrcLine(%j) is %j", (line, want) => {
  expect(parseNpmrcLine(line)).toStrictEqual(want);
});

test.each<[text: string, want: readonly (readonly [string, string])[]]>([
  [
    `# mine\r\na=1\r\n\r\n[section]\r\nb=\${B}\r\na=2`,
    [
      ["a", "1"],
      ["b", `\${B}`],
      ["a", "2"],
    ],
  ],
  ["", []],
  ["\n\n", []],
])("parseNpmrc(%j) is %j", (text, want) => {
  expect(parseNpmrc(text)).toStrictEqual(want);
});

test.each<[key: string, want: boolean]>([
  ["registry", true],
  ["@s:registry", true],
  ["REGISTRY", false],
  ["@s:REGISTRY", false],
  ["s:registry", false],
  ["//r.example/:registry", false],
  ["", false],
])("isRegistryKey(%j) is %j", (key, want) => {
  expect(isRegistryKey(key)).toStrictEqual(want);
});

test.each<[text: string, env: Env, want: Map<string, string>]>([
  [
    `//\${HOST}/:_authToken=\${TOKEN}\nregistry=http://\\\${HOST}/\n`,
    { HOST: "r.example", TOKEN: "abc" },
    new Map([
      ["//r.example/:_authToken", "abc"],
      ["registry", `http://\${HOST}/`],
    ]),
  ],
  // The last of a key counts, by the name it has in the end.
  [`\${A}=1\na=2\n`, { A: "a" }, new Map([["a", "2"]])],
  ["", {}, new Map()],
])("userEntries(%j, %j) is %p", (text, env, want) => {
  expect(userEntries(text, env)).toStrictEqual(want);
});

test.each<[key: string, value: string, want: ProjectSetting]>([
  ["registry", "http://r.example/", "kept"],
  ["//r.example/:_authToken", "abc", "kept"],
  ["registry", `http://\${HOST}/`, "refused"],
  ["@s:registry", `http://\${HOST:-r.example}/`, "refused"],
  ["registry", `http://\\\${HOST}/`, "refused"],
  ["//r.example/:_authToken", `\${TOKEN}`, "ignored-credential"],
  ["//r.example/:_auth", `\${AUTH}`, "ignored-credential"],
  [`//\${HOST}/:_authToken`, "abc", "ignored-credential"],
  ["https-proxy", `http://\${HOST}/`, "ignored"],
  ["//r.example/:_authTokens", `\${TOKEN}`, "ignored"],
])("judgeProjectSetting(%j, %j) is %j", (key, value, want) => {
  expect(judgeProjectSetting(key, value)).toStrictEqual(want);
});

test.each<[text: string, want: Parsed<ProjectEntries>]>([
  // A secret of whoever runs this must not reach a host the project names.
  [
    `registry=http://a.example/\n//a.example/:_authToken=first\n//a.example/:_authToken=\${TOKEN}\nhttps-proxy=\${P}\n//\${HOST}/:_auth=abc\n`,
    {
      kind: "parsed",
      value: {
        entries: new Map([
          ["registry", "http://a.example/"],
          ["//a.example/:_authToken", "first"],
        ]),
        ignored: ["//a.example/:_authToken", `//\${HOST}/:_auth`],
      },
    },
  ],
  [
    `a=1\n@s:registry=http://\${TOKEN}.example/\nregistry=\${B}\n`,
    {
      kind: "malformed",
      message: `environment variables are not expanded in the project's .npmrc, so move this to the user's: @s:registry=http://\${TOKEN}.example/`,
    },
  ],
  ["", { kind: "parsed", value: { entries: new Map(), ignored: [] } }],
])("projectEntries(%j) is %p", (text, want) => {
  expect(projectEntries(text)).toStrictEqual(want);
});

test.each<[url: string, want: string]>([
  ["http://r.example/npm/", "http://r.example/npm"],
  ["http://r.example/npm", "http://r.example/npm"],
  ["http://r.example/npm//", "http://r.example/npm/"],
  ["/", ""],
  ["", ""],
])("stripTrailingSlash(%j) is %j", (url, want) => {
  expect(stripTrailingSlash(url)).toStrictEqual(want);
});

test.each<
  [
    defaultRegistry: string,
    entries: ReadonlyMap<string, string>,
    want: readonly string[],
  ]
>([
  [
    "http://d.example/",
    new Map([
      ["registry", "http://r.example/"],
      ["@b:registry", "http://b.example/"],
      ["//r.example/:_auth", "abc"],
      ["@a:registry", "http://a.example/"],
    ]),
    ["http://d.example/", "http://b.example/", "http://a.example/"],
  ],
  ["http://d.example/", new Map(), ["http://d.example/"]],
])("registriesIn(%j, %p) is %j", (defaultRegistry, entries, want) => {
  expect(registriesIn(defaultRegistry, entries)).toStrictEqual(want);
});

test.each<[url: string, want: string]>([
  ["http://user:pass@r.example:x/", "http://***@r.example:x/"],
  ["http://user:p@ss@r.example:x/", "http://***@r.example:x/"],
  ["http://token@:1/", "http://***@:1/"],
  ["http://r.example:x/", "http://r.example:x/"],
  ["r.example", "r.example"],
  ["", ""],
])("masked(%j) is %j", (url, want) => {
  expect(masked(url)).toStrictEqual(want);
});

test.each<[input: RegistryConfigInput, want: Parsed<RegistryConfig>]>([
  // The environment comes first, then the project, then the user.
  [
    {
      env: { npm_config_registry: "http://e.example/" },
      projectNpmrc: "registry=http://p.example/\n",
      userNpmrc: "registry=http://u.example/\n",
    },
    {
      kind: "parsed",
      value: {
        defaultRegistry: "http://e.example",
        entries: new Map([["registry", "http://p.example/"]]),
        ignored: [],
      },
    },
  ],
  [
    {
      env: { TOKEN: "abc" },
      projectNpmrc: "registry=http://p.example/\n",
      userNpmrc: `registry=http://u.example/\n//p.example/:_authToken=\${TOKEN}\n`,
    },
    {
      kind: "parsed",
      value: {
        defaultRegistry: "http://p.example",
        entries: new Map([
          ["registry", "http://p.example/"],
          ["//p.example/:_authToken", "abc"],
        ]),
        ignored: [],
      },
    },
  ],
  // What the project may not set leaves what the user has.
  [
    {
      env: { TOKEN: "abc" },
      projectNpmrc: `//u.example/:_authToken=\${TOKEN}\n`,
      userNpmrc: "registry=http://u.example/\n//u.example/:_authToken=user\n",
    },
    {
      kind: "parsed",
      value: {
        defaultRegistry: "http://u.example",
        entries: new Map([
          ["registry", "http://u.example/"],
          ["//u.example/:_authToken", "user"],
        ]),
        ignored: ["//u.example/:_authToken"],
      },
    },
  ],
  [
    { env: {}, projectNpmrc: null, userNpmrc: null },
    {
      kind: "parsed",
      value: {
        defaultRegistry: "https://registry.npmjs.org",
        entries: new Map(),
        ignored: [],
      },
    },
  ],
  [
    { env: {}, projectNpmrc: `registry=http://\${A}/\n`, userNpmrc: null },
    {
      kind: "malformed",
      message: `environment variables are not expanded in the project's .npmrc, so move this to the user's: registry=http://\${A}/`,
    },
  ],
  [
    { env: {}, projectNpmrc: 'registry="http://p.example\n', userNpmrc: null },
    {
      kind: "malformed",
      message: 'invalid registry url: "http://p.example',
    },
  ],
  [
    {
      env: {},
      projectNpmrc: null,
      userNpmrc: "@s:registry=http://me:secret@s.example:x/\n",
    },
    {
      kind: "malformed",
      message: "invalid registry url: http://***@s.example:x/",
    },
  ],
  [
    { env: {}, projectNpmrc: "registry=\n", userNpmrc: null },
    { kind: "malformed", message: "invalid registry url: " },
  ],
])("buildRegistryConfig(%j) is %p", (input, want) => {
  expect(buildRegistryConfig(input)).toStrictEqual(want);
});

test.each<[name: string, want: string | null]>([
  ["@s/a", "@s"],
  ["a", null],
  ["a/@s", null],
  ["@s", null],
  ["", null],
])("scopeOf(%j) is %j", (name, want) => {
  expect(scopeOf(name)).toStrictEqual(want);
});

test.each<[baseUrl: string, want: string | null]>([
  ["https://r.example", "//r.example/"],
  ["https://R.example/npm/a", "//r.example/npm/a/"],
  ["http://r.example:8080/npm", "//r.example:8080/npm/"],
  // The port of the protocol is not written.
  ["https://r.example:443/npm", "//r.example/npm/"],
  ["r.example", null],
  ["", null],
])("nerfDart(%j) is %j", (baseUrl, want) => {
  expect(nerfDart(baseUrl)).toStrictEqual(want);
});

test.each<[dart: string, want: readonly string[]]>([
  [
    "//r.example:8080/npm/a/",
    [
      "//r.example:8080/npm/a/",
      "//r.example:8080/npm/a",
      "//r.example:8080/npm/",
      "//r.example:8080/npm",
      "//r.example:8080/",
      "//r.example:8080",
    ],
  ],
  ["//r.example/", ["//r.example/", "//r.example"]],
  ["//", []],
  ["", []],
])("credentialPaths(%j) is %j", (dart, want) => {
  expect(credentialPaths(dart)).toStrictEqual(want);
});

test.each<
  [path: string, entries: ReadonlyMap<string, string>, want: string | null]
>([
  ["//r.example/", new Map([["//r.example/:_authToken", "abc"]]), "Bearer abc"],
  ["//r.example/", new Map([["//r.example/:_auth", "YTpi"]]), "Basic YTpi"],
  // A token comes before the other kind.
  [
    "//r.example/",
    new Map([
      ["//r.example/:_auth", "YTpi"],
      ["//r.example/:_authToken", "abc"],
    ]),
    "Bearer abc",
  ],
  // pnpm sends an empty token, and no empty text of the other kind.
  ["//r.example/", new Map([["//r.example/:_authToken", ""]]), "Bearer "],
  ["//r.example/", new Map([["//r.example/:_auth", ""]]), null],
  [
    "//r.example/",
    new Map([
      ["_authToken", "abc"],
      ["//r.example/npm/:_authToken", "abc"],
      ["//r.example:8080/:_authToken", "abc"],
    ]),
    null,
  ],
])("credentialAt(%j, %p) is %j", (path, entries, want) => {
  expect(credentialAt(path, entries)).toStrictEqual(want);
});

const CREDENTIALS: ReadonlyMap<string, string> = new Map([
  ["_authToken", "nowhere"],
  ["//r.example/:_authToken", "host"],
  ["//r.example/npm/:_auth", "path"],
  ["//r.example/npm/a/b/:_authToken", "deep"],
  ["//p.example:8080/:_authToken", "port"],
]);

test.each<
  [baseUrl: string, entries: ReadonlyMap<string, string>, want: string | null]
>([
  // The longest path of the registry that has any, of whichever kind.
  ["https://r.example/npm/a", CREDENTIALS, "Basic path"],
  ["https://r.example/npm", CREDENTIALS, "Basic path"],
  ["https://r.example/npm/a/b", CREDENTIALS, "Bearer deep"],
  ["https://r.example/other", CREDENTIALS, "Bearer host"],
  ["https://r.example", CREDENTIALS, "Bearer host"],
  // The credentials of one host, port or path are for no other.
  ["https://r.example/npmx", CREDENTIALS, "Bearer host"],
  ["https://r.example:8080", CREDENTIALS, null],
  ["https://p.example", CREDENTIALS, null],
  ["https://p.example:8080", CREDENTIALS, "Bearer port"],
  ["https://r.example.evil.example", CREDENTIALS, null],
  ["https://evil-r.example", CREDENTIALS, null],
  ["https://evil.example/r.example/", CREDENTIALS, null],
  ["https://r.example", new Map(), null],
  ["r.example", CREDENTIALS, null],
])("authorizationFor(%j, %p) is %j", (baseUrl, entries, want) => {
  expect(authorizationFor(baseUrl, entries)).toStrictEqual(want);
});

test.each<[registry: string, want: RegistryTarget]>([
  [
    "https://user:pass@r.example/npm/",
    {
      baseUrl: "https://r.example/npm",
      authorization: "Basic dXNlcjpwYXNz",
    },
  ],
  [
    "https://user@r.example",
    { baseUrl: "https://r.example", authorization: "Basic dXNlcjo=" },
  ],
  [
    "https://:pass@r.example",
    { baseUrl: "https://r.example", authorization: "Basic OnBhc3M=" },
  ],
  // pnpm sends "p%40ss" as it stands in the URL.
  [
    "https://user:p%40ss@r.example",
    { baseUrl: "https://r.example", authorization: "Basic dXNlcjpwJTQwc3M=" },
  ],
  [
    "https://r.example/npm/",
    { baseUrl: "https://r.example/npm", authorization: null },
  ],
  ["r.example", { baseUrl: "r.example", authorization: null }],
  ["", { baseUrl: "", authorization: null }],
])("splitCredentials(%j) is %j", (registry, want) => {
  expect(splitCredentials(registry)).toStrictEqual(want);
});

const CONFIG: RegistryConfig = {
  defaultRegistry: "https://d.example",
  entries: new Map([
    ["registry", "https://ignored.example/"],
    ["@s:registry", "https://s.example/npm/"],
    ["@d:registry", "https://me:own@d.example/"],
    ["@x:registry", "https://x.example"],
    ["//s.example/npm/:_authToken", "for-s"],
    ["//d.example/:_authToken", "for-d"],
  ]),
  ignored: [],
};

test.each<[name: string, config: RegistryConfig, want: RegistryTarget]>([
  [
    "a",
    CONFIG,
    { baseUrl: "https://d.example", authorization: "Bearer for-d" },
  ],
  [
    "@s/a",
    CONFIG,
    { baseUrl: "https://s.example/npm", authorization: "Bearer for-s" },
  ],
  // The token of another registry does not go along.
  ["@x/a", CONFIG, { baseUrl: "https://x.example", authorization: null }],
  [
    "@other/a",
    CONFIG,
    { baseUrl: "https://d.example", authorization: "Bearer for-d" },
  ],
  // What the URL holds comes before what is set for its host.
  [
    "@d/a",
    CONFIG,
    { baseUrl: "https://d.example", authorization: "Basic bWU6b3du" },
  ],
  [
    "a",
    {
      defaultRegistry: "https://me:own@d.example",
      entries: new Map(),
      ignored: [],
    },
    { baseUrl: "https://d.example", authorization: "Basic bWU6b3du" },
  ],
])("registryFor(%j, %p) is %j", (name, config, want) => {
  expect(registryFor(name, config)).toStrictEqual(want);
});
