import { describe, expect, it } from "bun:test";
import { parse } from "yaml";
import { isObject } from "../src/is-object.ts";

describe("isObject", () => {
  it("accepts mappings alone among the kinds of value JSON and YAML hold", () => {
    const values = [
      ["{}", true],
      ['{"a": 1}', true],
      ['{"length": 0}', true],
      ["[]", false],
      ['["a"]', false],
      ["null", false],
      ['""', false],
      ['"{}"', false],
      ["0", false],
      ["1.5", false],
      ["true", false],
      ["false", false],
    ] as const;
    for (const [text, mapping] of values) {
      for (const read of [
        (source: string): unknown => JSON.parse(source),
        (source: string): unknown => parse(source),
      ]) {
        expect(isObject(read(text))).toBe(mapping);
        expect(isObject(read(`[${text}]`))).toBe(false);
        expect(isObject(read(`{"nested": ${text}}`))).toBe(true);
      }
    }
    expect(isObject(undefined)).toBe(false);
  });
});
