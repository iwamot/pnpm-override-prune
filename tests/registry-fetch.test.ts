import { describe, expect, it } from "bun:test";
import { encodePackageName, readPackument } from "../src/registry-fetch.ts";

describe("encodePackageName", () => {
  it("makes a path of as many parts as the name has, which reads back as the name", () => {
    for (const part of ["a", "a-b.c_d", "a b", "a?b#c", "%2F", "é"]) {
      for (const name of [part, `@s/${part}`]) {
        const path = encodePackageName(name);
        const url = new URL(`https://r.example/npm/${path}`);

        expect(path.split("/").map(decodeURIComponent).join("/")).toBe(name);
        expect(path.split("/")).toHaveLength(name.split("/").length);
        expect([url.pathname, url.search, url.hash]).toEqual([
          `/npm/${path}`,
          "",
          "",
        ]);
      }
    }
  });
});

describe("readPackument", () => {
  const packument = {
    "dist-tags": { latest: "1.0.0" },
    versions: { "1.0.0": { dependencies: { b: "^2.0.0" } } },
  };

  it("finds the package in a complete packument, whatever the attempt and spacing", () => {
    for (const name of ["a", "@s/a"]) {
      for (const indent of [undefined, 2]) {
        for (const attempts of [1, 2, 3]) {
          const text = JSON.stringify(packument, null, indent);
          const outcome = readPackument(name, text, attempts);
          if (outcome.kind !== "found") {
            throw new Error(outcome.kind);
          }
          expect(outcome.metadata.name).toBe(name);
          expect(outcome.metadata.latest).toBe("1.0.0");
          expect(
            outcome.metadata.versions.get("1.0.0")?.dependencies.get("b"),
          ).toBe("^2.0.0");
        }
      }
    }
  });

  it("fails, naming the package, on a body that is no packument", () => {
    const cut = JSON.stringify(packument).slice(0, -1);
    for (const text of ["", cut, "<html></html>", "null", "[]", "{}", '"a"']) {
      for (const name of ["a", "@s/a"]) {
        const outcome = readPackument(name, text, 2);
        if (outcome.kind !== "failed") {
          throw new Error(outcome.kind);
        }
        expect(outcome.message).toContain(`'${name}'`);
        expect(outcome.message).toContain("2 attempts");
      }
    }
  });
});
