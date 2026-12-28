import { describe, expect, it } from "bun:test";
import { encodePackageName, failed } from "../src/registry-fetch.ts";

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

describe("failed", () => {
  it("tells the package, the cause in words, and the attempts past the first", () => {
    for (const name of ["a", "@s/a"]) {
      for (const cause of [
        new Error("reset"),
        new TypeError("reset"),
        "reset",
      ]) {
        for (const attempts of [1, 2, 3]) {
          const outcome = failed(name, cause, attempts);
          if (outcome.kind !== "failed") {
            throw new Error(outcome.kind);
          }
          expect(outcome.message).toContain(`'${name}'`);
          expect(outcome.message).toContain(": reset");
          expect(outcome.message.includes(`${attempts} attempts`)).toBe(
            attempts > 1,
          );
        }
      }
    }
  });
});
