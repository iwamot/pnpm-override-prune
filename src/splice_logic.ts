import { type Mapping, mappingIn, readAsWritten } from "./mapping_logic.ts";
import type { Parsed } from "./parsed_logic.ts";

export interface Cut {
  readonly from: number;
  readonly to: number;
  readonly text: string;
}

/**
 * Take keys out of the mapping at a path of a YAML or JSON text, and leave
 * everything else as it is written.
 */
export function removeKeys(
  content: string,
  path: readonly string[],
  keys: ReadonlySet<string>,
): Parsed<string> {
  const read = readAsWritten(content, "repeated");
  if (read.kind === "malformed") {
    return read;
  }
  const mapping = mappingIn(read.value.doc, path);
  if (mapping === null) {
    return { kind: "parsed", value: content };
  }
  const cuts = mapping.isInBraces
    ? cutsInFlow(content, mapping, keys)
    : cutsInBlock(content, mapping, keys);
  return { kind: "parsed", value: withCuts(content, cuts) };
}

/** A text with parts of it replaced, given in the order of the text. */
export function withCuts(content: string, cuts: readonly Cut[]): string {
  return cuts.reduceRight(
    (text, { from, to, text: put }) =>
      text.slice(0, from) + put + text.slice(to),
    content,
  );
}

/** The cuts for a mapping in braces, in the order of the text. */
export function cutsInFlow(
  content: string,
  mapping: Mapping,
  keys: ReadonlySet<string>,
): readonly Cut[] {
  const { entries, start, end } = mapping;
  const lastKept = entries.findLastIndex(({ name }) => !keys.has(name));
  if (lastKept === -1) {
    return entries.length === 0 ? [] : [{ from: start, to: end, text: "{}" }];
  }
  const cuts = entries
    .slice(0, lastKept)
    .flatMap(({ name }, index) =>
      keys.has(name) ? [cutInFlow(content, mapping, index)] : [],
    );
  return lastKept === entries.length - 1
    ? cuts
    : [...cuts, cutAfterInFlow(content, mapping, lastKept)];
}

/** The cut for one entry in braces that has another one after it. */
export function cutInFlow(
  content: string,
  mapping: Mapping,
  index: number,
): Cut {
  const { at, comma, beside, apart } = gapBefore(content, mapping, index);
  const next = gapBefore(content, mapping, index + 1);
  const stays = next.apart + next.own;
  const indent = stays.length - stays.trimStart().length;
  return {
    from: at + comma.length + beside.length + apart.length,
    to: next.at + next.comma.length + next.beside.length + indent,
    // A comment has to have a space before it.
    text: apart === "" && stays.trimStart().startsWith("#") ? " " : "",
  };
}

/** The cut for every entry in braces after the last one that stays. */
export function cutAfterInFlow(
  content: string,
  mapping: Mapping,
  lastKept: number,
): Cut {
  const { entries } = mapping;
  const { at, comma, beside } = gapBefore(content, mapping, lastKept + 1);
  const closing = gapBefore(content, mapping, entries.length);
  const apart = entries
    .slice(lastKept + 1)
    .map((_, index) => gapBefore(content, mapping, lastKept + 1 + index).apart);
  // A comma stays before the brace only where there was one.
  const between =
    (closing.comma === "" ? comma.slice(0, -1) : comma) +
    beside +
    apart.join("");
  // The brace must not end up in a comment.
  const isOpen =
    /#[^\n]*$/.test(between.trimEnd()) &&
    !/^[ \t]*\r?\n/.test(closing.apart + closing.own);
  return {
    from: at,
    to: closing.at + closing.comma.length + closing.beside.length,
    text: isOpen ? between : between.trimEnd(),
  };
}

export interface GapParts {
  /** Up to the comma, which comments may come before. */
  readonly comma: string;
  /** The comment on the line of the entry or the brace before. */
  readonly beside: string;
  /** Spaces, and comments that belong to no entry. */
  readonly apart: string;
  /** The comments right above the entry after, and its tag or anchor. */
  readonly own: string;
}

/** Tell apart what stands before an entry in braces, or before the brace. */
export function partsOfGap(gap: string): GapParts {
  const [, comma = "", beside = "", apart = "", own = ""] =
    /^((?:\s|#[^\n]*\n)*,)?([ \t]*#[^\r\n]*)?((?:\s|#[^\n]*\n)*?)((?:#[^\n]*\n[ \t]*)*(?:[^\s#][\s\S]*)?)$/.exec(
      gap,
    ) ?? [];
  return { comma, beside, apart, own };
}

interface Gap extends GapParts {
  readonly at: number;
}

/** What stands before the entry at an index, or before the closing brace. */
export function gapBefore(
  content: string,
  { start, end, entries }: Mapping,
  index: number,
): Gap {
  const at = entries[index - 1]?.end ?? start + 1;
  const to = entries[index]?.start ?? end - 1;
  return { at, ...partsOfGap(content.slice(at, to)) };
}

/** The cuts for a mapping with a key a line, in the order of the text. */
export function cutsInBlock(
  content: string,
  { entries }: Mapping,
  keys: ReadonlySet<string>,
): readonly Cut[] {
  const cuts = entries
    .filter(({ name }) => keys.has(name))
    .map(({ start, end }) => ({
      from: startWithComments(content, start),
      to: endOfLine(content, end),
      text: "",
    }));
  const [first] = cuts;
  if (first === undefined || cuts.length < entries.length) {
    return cuts;
  }
  // A mapping with nothing in it would be null.
  const at = endOfParent(content, first.from);
  return [{ from: at, to: at, text: " {}" }, ...cuts];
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
