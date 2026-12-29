import { isMap, isScalar, type Pair, parseDocument, type YAMLMap } from "yaml";

interface Cut {
  readonly from: number;
  readonly to: number;
  readonly text: string;
}

/**
 * Take keys out of the mapping at a path of a YAML or JSON text, which is
 * YAML too, and leave everything else as it is written.
 */
export function removeKeys(
  content: string,
  path: readonly string[],
  keys: ReadonlySet<string>,
): string {
  // Keys are compared as they are written, so 1.10 is not the number 1.1.
  const doc = parseDocument(content, {
    schema: "failsafe",
    uniqueKeys: false,
  });
  const map = doc.getIn(path, true);
  if (!isMap(map)) {
    return content;
  }
  const cuts = map.flow
    ? cutsInFlow(map, keys)
    : cutsInBlock(content, map, keys);
  return cuts.reduceRight(
    (text, { from, to, text: put }) =>
      text.slice(0, from) + put + text.slice(to),
    content,
  );
}

/** The cuts for a mapping in braces, in the order of the text. */
function cutsInFlow(map: YAMLMap, keys: ReadonlySet<string>): readonly Cut[] {
  const kept = map.items.findLastIndex((pair) => !keys.has(nameOf(pair)));
  const lastKept = map.items[kept];
  if (lastKept === undefined) {
    const [from, to] = map.range ?? [0, 0];
    return map.items.length === 0 ? [] : [{ from, to, text: "{}" }];
  }
  const cuts = map.items.slice(0, kept).flatMap((pair, index) => {
    const next = map.items[index + 1];
    return next === undefined || !keys.has(nameOf(pair))
      ? []
      : [{ from: startOf(pair), to: startOf(next), text: "" }];
  });
  const last = map.items.at(-1);
  // The comma before what goes at the end goes with it.
  return last === undefined || last === lastKept
    ? cuts
    : [...cuts, { from: endOf(lastKept), to: endOf(last), text: "" }];
}

/** The cuts for a mapping with a key a line, in the order of the text. */
export function cutsInBlock(
  content: string,
  map: YAMLMap,
  keys: ReadonlySet<string>,
): readonly Cut[] {
  const gone = map.items.filter((pair) => keys.has(nameOf(pair)));
  const cuts = gone.map((pair) => ({
    from: startWithComments(content, startOf(pair)),
    to: endOfLine(content, endOf(pair)),
    text: "",
  }));
  const [first] = cuts;
  if (first === undefined || gone.length < map.items.length) {
    return cuts;
  }
  // A mapping with nothing in it would be null.
  const at = endOfParent(content, first.from);
  return [{ from: at, to: at, text: " {}" }, ...cuts];
}

export function nameOf(pair: Pair): string {
  return isScalar(pair.key) ? String(pair.key.value) : String(pair.key);
}

export function rangeOf(node: unknown): readonly number[] {
  return typeof node === "object" &&
    node !== null &&
    "range" in node &&
    Array.isArray(node.range)
    ? node.range
    : [];
}

export function startOf(pair: Pair): number {
  return rangeOf(pair.key)[0] ?? 0;
}

export function endOf(pair: Pair): number {
  return rangeOf(pair.value)[1] ?? rangeOf(pair.key)[1] ?? 0;
}

/** Where the line of a position starts, or the comments right above it. */
export function startWithComments(content: string, position: number): number {
  let start = content.lastIndexOf("\n", position - 1) + 1;
  while (start > 0) {
    const above = content.lastIndexOf("\n", start - 2) + 1;
    if (!/^[ \t]+#/.test(content.slice(above, start))) {
      break;
    }
    start = above;
  }
  return start;
}

/** Where the line that a value ends on ends, its line break included. */
export function endOfLine(content: string, position: number): number {
  // The value of | or > ends after its line break.
  const at = content.indexOf("\n", Math.max(position - 1, 0));
  return at === -1 ? content.length : at + 1;
}

/** Where the line with the key of a mapping ends, before its comment. */
export function endOfParent(content: string, position: number): number {
  const lines = content.slice(0, position).split("\n");
  // Blank lines and comments may come between the key and the first line.
  while (lines.length > 1 && /^\s*(?:#|$)/.test(lines.at(-1) ?? "")) {
    lines.pop();
  }
  const before = lines.slice(0, -1).join("\n");
  const line = (lines.at(-1) ?? "").replace(/\s+#[^\n]*$/, "").trimEnd();
  return before.length + (lines.length > 1 ? 1 : 0) + line.length;
}
