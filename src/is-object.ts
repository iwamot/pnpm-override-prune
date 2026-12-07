/** Tells a plain object, as JSON and YAML parse a mapping, from anything else. */
export function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}
