/** Tells a plain object, as JSON and YAML parse a mapping, from anything else. */
export function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

/** The entries of a mapping whose value is a text; none for anything else. */
export function textsOf(
  x: unknown,
): readonly (readonly [key: string, text: string])[] {
  return Object.entries(isObject(x) ? x : {}).flatMap(([key, value]) =>
    typeof value === "string" ? [[key, value] as const] : [],
  );
}
