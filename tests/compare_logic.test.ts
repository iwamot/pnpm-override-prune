import { expect, test } from "bun:test";
import { compareVersions } from "../src/compare_logic.ts";

test.each<[a: string, b: string, want: number]>([
  // The order that semver.org gives as its example.
  ["1.0.0-alpha", "1.0.0-alpha.1", -1],
  ["1.0.0-alpha.1", "1.0.0-alpha.beta", -1],
  ["1.0.0-alpha.beta", "1.0.0-beta", -1],
  ["1.0.0-beta", "1.0.0-beta.2", -1],
  ["1.0.0-beta.2", "1.0.0-beta.11", -1],
  ["1.0.0-beta.11", "1.0.0-rc.1", -1],
  ["1.0.0-rc.1", "1.0.0", -1],
  ["1.0.0", "2.0.0", -1],
  ["2.1.0", "2.0.9", 1],
  ["2.1.1", "2.1.0", 1],
  ["10.0.0", "9.0.0", 1],
  ["1.0.0", "1.0.0", 0],
  // Builds of a version are not told apart.
  ["1.0.0+a", "1.0.0+b", 0],
  // What is no version comes before all that are, in the order of the text.
  ["", "0.0.0", -1],
  ["9.9", "0.0.0-0", -1],
  ["1.0.0", "latest", 1],
  ["latest", "next", -1],
  ["next", "latest", 1],
  ["latest", "latest", 0],
  ["", "", 0],
])("compareVersions(%j, %j) is %j", (a, b, want) => {
  expect(compareVersions(a, b)).toStrictEqual(want);
});
