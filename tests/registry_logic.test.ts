import { expect, test } from "bun:test";
import type { RegistryTarget } from "../src/npmrc_logic.ts";
import type { Parsed } from "../src/parsed_logic.ts";
import type { FetchOutcome } from "../src/pipeline_logic.ts";
import {
  encodePackageName,
  isDeprecated,
  malformedResponse,
  mergeDepFields,
  type PackageMetadata,
  type PackageVersionMeta,
  type PackumentForm,
  type PackumentRequest,
  packumentRequest,
  parseDate,
  parseLatest,
  parsePackageMetadata,
  parsePublishTimes,
  parseVersions,
  readPackument,
  requestHeaders,
} from "../src/registry_logic.ts";

test.each<[reason: string, want: Parsed<never>]>([
  [
    "root must be an object",
    {
      kind: "malformed",
      message: "malformed registry response: root must be an object",
    },
  ],
  ["", { kind: "malformed", message: "malformed registry response: " }],
])("malformedResponse(%j) is %j", (reason, want) => {
  expect(malformedResponse(reason)).toStrictEqual(want);
});

// The media type of the npm registry's abbreviated metadata.
const ABBREVIATED =
  "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*";

test.each<
  [
    authorization: string | null,
    form: PackumentForm,
    want: Readonly<Record<string, string>>,
  ]
>([
  [null, "abbreviated", { accept: ABBREVIATED }],
  [null, "full", { accept: "application/json" }],
  [
    "Bearer abc",
    "abbreviated",
    { accept: ABBREVIATED, authorization: "Bearer abc" },
  ],
  [
    "Basic abc",
    "full",
    { accept: "application/json", authorization: "Basic abc" },
  ],
])("requestHeaders(%j, %j) is %j", (authorization, form, want) => {
  expect(requestHeaders(authorization, form)).toStrictEqual(want);
});

test.each<[name: string, want: string]>([
  ["lodash", "lodash"],
  ["@s/foo-bar.js", "%40s/foo-bar.js"],
  // What would lead to another place or carry a query.
  ["a?b#c", "a%3Fb%23c"],
  ["a%2f b", "a%252f%20b"],
  ["日本", "%E6%97%A5%E6%9C%AC"],
  ["a\uD800", "a%EF%BF%BD"],
  ["", ""],
])("encodePackageName(%j) is %j", (name, want) => {
  expect(encodePackageName(name)).toStrictEqual(want);
});

test.each<
  [
    name: string,
    target: RegistryTarget,
    form: PackumentForm,
    want: PackumentRequest,
  ]
>([
  [
    "lodash",
    { baseUrl: "https://registry.npmjs.org", authorization: null },
    "abbreviated",
    {
      url: "https://registry.npmjs.org/lodash",
      headers: { accept: ABBREVIATED },
    },
  ],
  [
    "@s/foo",
    { baseUrl: "https://r.example:8443/npm/a", authorization: "Bearer abc" },
    "full",
    {
      url: "https://r.example:8443/npm/a/%40s/foo",
      headers: { accept: "application/json", authorization: "Bearer abc" },
    },
  ],
])("packumentRequest(%j, %j, %j) is %j", (name, target, form, want) => {
  expect(packumentRequest(name, target, form)).toStrictEqual(want);
});

test.each<
  [versionRecord: Record<string, unknown>, want: ReadonlyMap<string, string>]
>([
  // "dependencies" counts before a peer, and a peer before an optional one.
  [
    {
      dependencies: { a: "1", b: "1" },
      peerDependencies: { a: "2", c: "2", d: "2" },
      optionalDependencies: { b: "3", d: "3", e: "3" },
      devDependencies: { f: "4" },
    },
    new Map([
      ["b", "1"],
      ["d", "2"],
      ["e", "3"],
      ["a", "1"],
      ["c", "2"],
    ]),
  ],
  // What is no text is no range, so the next field counts.
  [
    { dependencies: { a: null }, peerDependencies: { a: "2" } },
    new Map([["a", "2"]]),
  ],
  [{ dependencies: ["a"], peerDependencies: "a" }, new Map()],
  [{}, new Map()],
])("mergeDepFields(%j) is %p", (versionRecord, want) => {
  expect(mergeDepFields(versionRecord)).toStrictEqual(want);
});

test.each<[mark: unknown, want: boolean]>([
  ["use b instead", true],
  // pnpm 12 counts an empty text; pnpm 11 and aube do not.
  ["", true],
  [true, true],
  [false, false],
  [null, false],
  [undefined, false],
])("isDeprecated(%j) is %j", (mark, want) => {
  expect(isDeprecated(mark)).toStrictEqual(want);
});

test.each<
  [
    versions: Record<string, unknown>,
    want: ReadonlyMap<string, PackageVersionMeta>,
  ]
>([
  [
    {
      "1.0.0": { version: "1.0.0", deprecated: "old" },
      "2.0.0": { dependencies: { a: "^1" }, deprecated: false },
      "3.0.0": null,
      "4.0.0": "4.0.0",
      "5.0.0": {},
    },
    new Map([
      [
        "1.0.0",
        { version: "1.0.0", dependencies: new Map(), deprecated: true },
      ],
      [
        "2.0.0",
        {
          version: "2.0.0",
          dependencies: new Map([["a", "^1"]]),
          deprecated: false,
        },
      ],
      [
        "5.0.0",
        { version: "5.0.0", dependencies: new Map(), deprecated: false },
      ],
    ]),
  ],
  [{}, new Map()],
])("parseVersions(%j) is %p", (versions, want) => {
  expect(parseVersions(versions)).toStrictEqual(want);
});

const TWO: ReadonlyMap<string, PackageVersionMeta> = new Map([
  ["1.0.0", { version: "1.0.0", dependencies: new Map(), deprecated: false }],
  ["2.0.0", { version: "2.0.0", dependencies: new Map(), deprecated: false }],
]);

test.each<
  [
    distTags: unknown,
    versions: ReadonlyMap<string, PackageVersionMeta>,
    want: string | null,
  ]
>([
  [{ next: "2.0.0", latest: "1.0.0" }, TWO, "1.0.0"],
  [{ latest: "3.0.0" }, TWO, null],
  [{ latest: "1.0.0" }, new Map(), null],
  [{ latest: 1 }, TWO, null],
  [{ next: "1.0.0" }, TWO, null],
  ["1.0.0", TWO, null],
  [undefined, TWO, null],
])("parseLatest(%j, %p) is %j", (distTags, versions, want) => {
  expect(parseLatest(distTags, versions)).toStrictEqual(want);
});

test.each<[value: unknown, want: Date | null]>([
  ["2026-09-22T12:00:00.123Z", new Date("2026-09-22T12:00:00.123Z")],
  ["2026-09-22T12:00:00+09:00", new Date("2026-09-22T03:00:00Z")],
  ["yesterday", null],
  ["2026-13-01T00:00:00Z", null],
  ["", null],
  [1_790_000_000_000, null],
  [null, null],
  [undefined, null],
])("parseDate(%j) is %j", (value, want) => {
  expect(parseDate(value)).toStrictEqual(want);
});

test.each<
  [
    time: unknown,
    versions: ReadonlyMap<string, PackageVersionMeta>,
    want: ReadonlyMap<string, Date> | null,
  ]
>([
  // `time` has two entries of its own, and keeps the versions unpublished.
  [
    {
      created: "2020-01-01T00:00:00Z",
      modified: "2026-01-01T00:00:00Z",
      "0.9.0": "2020-01-01T00:00:00Z",
      "1.0.0": "2021-01-01T00:00:00Z",
      "2.0.0": "soon",
    },
    TWO,
    new Map([["1.0.0", new Date("2021-01-01T00:00:00Z")]]),
  ],
  [{}, TWO, new Map()],
  [{ "1.0.0": "2021-01-01T00:00:00Z" }, new Map(), new Map()],
  [undefined, TWO, null],
  ["2021-01-01T00:00:00Z", TWO, null],
])("parsePublishTimes(%j, %p) is %p", (time, versions, want) => {
  expect(parsePublishTimes(time, versions)).toStrictEqual(want);
});

const FULL: PackageMetadata = {
  name: "@s/a",
  versions: new Map([
    [
      "1.0.0",
      {
        version: "1.0.0",
        dependencies: new Map([["b", "^1"]]),
        deprecated: true,
      },
    ],
  ]),
  latest: "1.0.0",
  modified: null,
  publishedAt: new Map([["1.0.0", new Date("2021-01-01T00:00:00Z")]]),
};

test.each<[raw: unknown, name: string, want: Parsed<PackageMetadata>]>([
  // The abbreviated form has `modified`, and the full one has `time`.
  [
    {
      name: "a",
      "dist-tags": { latest: "1.0.0" },
      modified: "2026-01-01T00:00:00Z",
      versions: { "1.0.0": { name: "a", version: "1.0.0" } },
    },
    "a",
    {
      kind: "parsed",
      value: {
        name: "a",
        versions: new Map([
          [
            "1.0.0",
            { version: "1.0.0", dependencies: new Map(), deprecated: false },
          ],
        ]),
        latest: "1.0.0",
        modified: new Date("2026-01-01T00:00:00Z"),
        publishedAt: null,
      },
    },
  ],
  [
    {
      "dist-tags": { latest: "1.0.0" },
      time: { "1.0.0": "2021-01-01T00:00:00Z" },
      versions: { "1.0.0": { dependencies: { b: "^1" }, deprecated: "no" } },
    },
    "@s/a",
    { kind: "parsed", value: FULL },
  ],
  [
    { versions: {} },
    "a",
    {
      kind: "parsed",
      value: {
        name: "a",
        versions: new Map(),
        latest: null,
        modified: null,
        publishedAt: null,
      },
    },
  ],
  [
    { error: "not here" },
    "a",
    {
      kind: "malformed",
      message: "malformed registry response: 'versions' field is missing",
    },
  ],
  [
    { versions: [] },
    "a",
    {
      kind: "malformed",
      message: "malformed registry response: 'versions' field is missing",
    },
  ],
  [
    [],
    "a",
    {
      kind: "malformed",
      message: "malformed registry response: root must be an object",
    },
  ],
  [
    null,
    "a",
    {
      kind: "malformed",
      message: "malformed registry response: root must be an object",
    },
  ],
])("parsePackageMetadata(%j, %j) is %p", (raw, name, want) => {
  expect(parsePackageMetadata(raw, name)).toStrictEqual(want);
});

test.each<[name: string, text: string, attempts: number, want: FetchOutcome]>([
  [
    "@s/a",
    `{
  "dist-tags": { "latest": "1.0.0" },
  "time": { "1.0.0": "2021-01-01T00:00:00Z" },
  "versions": { "1.0.0": { "dependencies": { "b": "^1" }, "deprecated": "" } }
}`,
    2,
    { kind: "found", metadata: FULL },
  ],
  [
    "a",
    "{}",
    1,
    {
      kind: "failed",
      message:
        "failed to fetch 'a' from registry: malformed registry response: 'versions' field is missing",
    },
  ],
  [
    "a",
    "null",
    3,
    {
      kind: "failed",
      message:
        "failed to fetch 'a' from registry: malformed registry response: root must be an object (after 3 attempts)",
    },
  ],
  // The words are those of Bun, which runs the tests.
  [
    "@s/a",
    "",
    1,
    {
      kind: "failed",
      message:
        "failed to fetch '@s/a' from registry: JSON Parse error: Unexpected EOF",
    },
  ],
  [
    "a",
    "<html>",
    2,
    {
      kind: "failed",
      message:
        "failed to fetch 'a' from registry: JSON Parse error: Unrecognized token '<' (after 2 attempts)",
    },
  ],
])("readPackument(%j, %j, %j) is %p", (name, text, attempts, want) => {
  expect(readPackument(name, text, attempts)).toStrictEqual(want);
});
