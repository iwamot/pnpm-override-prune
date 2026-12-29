import { describe, expect, it } from "bun:test";
import {
  MalformedRegistryResponseError,
  mergeDepFields,
  type PackageVersionMeta,
  parseDate,
  parsePackageMetadata,
  parsePublishTimes,
  requestHeaders,
} from "../src/registry.ts";

describe("requestHeaders", () => {
  it("selects the document format independently of authorization and defaults to abbreviated", () => {
    const abbreviated =
      "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*";
    const formats = [
      [undefined, abbreviated],
      ["abbreviated", abbreviated],
      ["full", "application/json"],
    ] as const;
    const credentials = [
      [null, {}],
      ["Bearer tok", { authorization: "Bearer tok" }],
      ["Basic dXNlcjpwYXNz", { authorization: "Basic dXNlcjpwYXNz" }],
    ] as const;
    for (const [form, accept] of formats) {
      for (const [authorization, authHeaders] of credentials) {
        expect(requestHeaders(authorization, form)).toEqual({
          accept,
          ...authHeaders,
        });
      }
    }
  });
});

describe("parsePackageMetadata", () => {
  it("associates valid publish times only with present versions independently of modification time", () => {
    const versions = ["1.0.0", "1.1.0", "1.2.0"];
    const timestamps = [
      [undefined, null],
      ["soon", null],
      [{}, []],
      [
        {
          created: "2020-01-01T00:00:00.000Z",
          modified: "2026-09-22T00:56:58.317Z",
          "1.0.0": "2020-01-01T00:00:00.000Z",
          "1.1.0": "not a date",
          "1.2.0": "2024-02-03T04:05:06+09:00",
          "9.9.9": "2026-01-01T00:00:00.000Z",
        },
        [
          ["1.0.0", Date.UTC(2020, 0, 1)],
          ["1.2.0", Date.UTC(2024, 1, 2, 19, 5, 6)],
        ],
      ],
    ] as const;
    const modifications = [
      [undefined, null],
      [12, null],
      ["2025-03-28T20:39:22.000Z", Date.UTC(2025, 2, 28, 20, 39, 22)],
    ] as const;
    for (let mask = 0; mask < 2 ** versions.length; mask++) {
      const selected = versions.filter(
        (_, index) => (mask & (1 << index)) !== 0,
      );
      for (const ordered of [selected, selected.toReversed()]) {
        for (const [time, published] of timestamps) {
          for (const [modified, epoch] of modifications) {
            const meta = parsePackageMetadata(
              {
                versions: Object.fromEntries(
                  ordered.map((version) => [version, {}] as const),
                ),
                time,
                modified,
              },
              "pkg",
            );
            expect(meta.publishedAt).toEqual(
              published === null
                ? null
                : new Map(
                    published
                      .filter(([version]) => selected.includes(version))
                      .map(
                        ([version, milliseconds]) =>
                          [version, new Date(milliseconds)] as const,
                      ),
                  ),
            );
            expect(meta.modified).toEqual(
              epoch === null ? null : new Date(epoch),
            );
          }
        }
      }
    }
  });

  it("flags every version that carries a deprecation and reads latest only when it names a version", () => {
    const versions = ["1.0.0", "2.0.0", "3.0.0-rc.1"];
    const markers = [
      [undefined, false],
      [null, false],
      [false, false],
      ["use 2.x", true],
      ["", true],
      [true, true],
    ] as const;
    const tags = [
      ...[undefined, null, [], "oops", {}, { latest: 1 }].map(
        (value) => [value, null] as const,
      ),
      ...["9.9.9", "toString", "", "latest"].map(
        (latest) => [{ latest }, null] as const,
      ),
      ...versions.map((latest) => [{ latest, next: "1.0.0" }, latest] as const),
    ];
    for (const first of markers) {
      for (const second of markers) {
        for (const third of markers) {
          const marks = [first, second, third];
          for (const [distTags, latest] of tags) {
            const meta = parsePackageMetadata(
              {
                "dist-tags": distTags,
                versions: Object.fromEntries(
                  versions.map((version, index) => [
                    version,
                    // The fields besides `deprecated` are not read.
                    {
                      name: "pkg",
                      version,
                      deprecated: marks[index]?.[0],
                      dist: { tarball: `https://example.com/${version}.tgz` },
                    },
                  ]),
                ),
              },
              "pkg",
            );
            expect(
              [...meta.versions.values()].map((v) => v.deprecated),
            ).toEqual(marks.map(([, deprecated]) => deprecated));
            expect(meta.latest).toBe(latest);
          }
        }
      }
    }
  });

  it("merges every dependency inventory with normal, peer, then optional priority per version", () => {
    const fields = [
      "dependencies",
      "peerDependencies",
      "optionalDependencies",
    ] as const;
    const names = ["plain", "@scope/pkg"];
    for (let mask = 0; mask < 2 ** (fields.length * names.length); mask++) {
      for (const reversed of [false, true]) {
        const versions: Record<
          string,
          Record<string, Record<string, string>>
        > = {};
        const expected = new Map<string, PackageVersionMeta>();
        for (const [index, version] of ["1.0.0", "2.0.0"].entries()) {
          // Complementary inventories expose accidental sharing across versions.
          const inventory = index === 0 ? mask : ~mask;
          const pairs = fields.map(
            (field, priority) =>
              [
                field,
                Object.fromEntries(
                  names
                    .filter(
                      (_, keyIndex) =>
                        (inventory &
                          (1 << (priority * names.length + keyIndex))) !==
                        0,
                    )
                    .map(
                      (name) =>
                        [name, `^${index + 1}.${priority + 1}.0`] as const,
                    ),
                ),
              ] as const,
          );
          const present = pairs.filter(
            ([, deps]) => Object.keys(deps).length > 0,
          );
          const record = Object.fromEntries(
            reversed ? present.reverse() : present,
          );
          versions[version] = record;
          expected.set(version, {
            version,
            dependencies: new Map(
              Object.entries({
                ...record.optionalDependencies,
                ...record.peerDependencies,
                ...record.dependencies,
              }),
            ),
            deprecated: false,
          });
        }
        for (const invalidField of [null, [], 42, "oops", true]) {
          const noisyVersions = Object.fromEntries(
            Object.entries(versions).map(
              ([version, record]) =>
                [
                  version,
                  Object.fromEntries(
                    fields.map(
                      (field) =>
                        [
                          field,
                          record[field] === undefined
                            ? invalidField
                            : {
                                invalidNumber: 42,
                                invalidObject: { nested: true },
                                ...record[field],
                              },
                        ] as const,
                    ),
                  ),
                ] as const,
            ),
          );
          const metadata = parsePackageMetadata(
            {
              name: "pkg",
              versions: {
                "99.0.0": "not-a-map",
                "98.0.0": [],
                ...noisyVersions,
              },
            },
            "pkg",
          );
          expect(metadata.name).toBe("pkg");
          expect(metadata.versions).toEqual(expected);
        }
      }
    }
  });

  it("rejects a response whose root or versions field is not a mapping", () => {
    for (const invalid of [undefined, null, [], ["entry"], 42, "oops", true]) {
      for (const raw of [
        invalid,
        { name: "x", versions: invalid },
        { "dist-tags": { latest: "1.0.0" }, versions: invalid },
      ]) {
        expect(() => parsePackageMetadata(raw, "x")).toThrow(
          MalformedRegistryResponseError,
        );
      }
    }
    expect(() => parsePackageMetadata({ name: "x" }, "x")).toThrow(
      MalformedRegistryResponseError,
    );
  });
});

describe("MalformedRegistryResponseError", () => {
  it("tells what is malformed", () => {
    for (const message of ["", "root must be an object"]) {
      const error = new MalformedRegistryResponseError(message);
      expect(error.message).toBe(`malformed registry response: ${message}`);
      expect(error.name).toBe("MalformedRegistryResponseError");
    }
  });
});

describe("mergeDepFields", () => {
  it("takes each name from the first field that has it as text", () => {
    const fields = ["dependencies", "peerDependencies", "optionalDependencies"];
    const values = [undefined, "^1", 1, null];
    for (const one of values) {
      for (const two of values) {
        for (const three of values) {
          const given = [one, two, three];
          const record = Object.fromEntries(
            fields.map((field, nth) => [
              field,
              { a: given[nth] === "^1" ? `^${nth}` : given[nth], [field]: "1" },
            ]),
          );
          const merged = mergeDepFields({
            devDependencies: { d: "1" },
            ...record,
          });
          const first = given.indexOf("^1");
          expect(merged.get("a")).toBe(first === -1 ? undefined : `^${first}`);
          expect([...merged.keys()].filter((k) => k !== "a")).toEqual(fields);
        }
      }
    }
    for (const value of [undefined, null, 1, "a", ["a"]]) {
      expect(mergeDepFields({ dependencies: value }).size).toBe(0);
    }
  });
});

describe("parseDate", () => {
  it("reads back the moment that was written, and nothing else as one", () => {
    for (const moment of [0, 1, 951_782_400_000, 1_796_208_575_627]) {
      const date = new Date(moment);
      expect(parseDate(date.toISOString())).toEqual(date);
    }
    for (const value of [undefined, null, 0, {}, "", "soon", "2026-13-01"]) {
      expect(parseDate(value)).toBeNull();
    }
  });
});

describe("parsePublishTimes", () => {
  it("dates the versions there are, as far as they have a date", () => {
    const at = "2026-01-02T03:04:05.000Z";
    const times = [undefined, at, "soon", 1];
    for (const one of times) {
      for (const two of times) {
        const versions = new Map(
          ["1.0.0", "2.0.0"].map((version) => [
            version,
            { version, dependencies: new Map(), deprecated: false },
          ]),
        );
        const time = { created: at, "0.1.0": at, "1.0.0": one, "2.0.0": two };
        const dated = [...versions.keys()].filter(
          (_, nth) => [one, two][nth] === at,
        );
        expect(parsePublishTimes(time, versions)).toEqual(
          new Map(dated.map((version) => [version, new Date(at)])),
        );
        for (const none of [undefined, null, at, [at]]) {
          expect(parsePublishTimes(none, versions)).toBeNull();
        }
      }
    }
  });
});
