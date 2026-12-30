import { expect, test } from "bun:test";
import { malformedManifest, type Parsed } from "../src/parsed_logic.ts";

test.each<[thrown: unknown, want: Parsed<never>]>([
  [
    new Error("unexpected end"),
    { kind: "malformed", message: "malformed manifest: unexpected end" },
  ],
  ["no text", { kind: "malformed", message: "malformed manifest: no text" }],
  [new Error(""), { kind: "malformed", message: "malformed manifest: " }],
  [undefined, { kind: "malformed", message: "malformed manifest: undefined" }],
])("malformedManifest(%p) is %j", (thrown, want) => {
  expect(malformedManifest(thrown)).toStrictEqual(want);
});
