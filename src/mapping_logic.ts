/**
 * Where the entries of one mapping are written in a YAML or JSON text, which
 * is YAML too.
 */

import {
  type Alias,
  type Document,
  isAlias,
  isCollection,
  isMap,
  isPair,
  isScalar,
  parseDocument,
} from "yaml";
import { malformedManifest, type Parsed } from "./parsed_logic.ts";

export interface Entry {
  readonly name: string;
  /** Where the key starts, after its tag or anchor. */
  readonly start: number;
  /** Where the value ends, or the key when there is no value. */
  readonly end: number;
}

export interface Mapping {
  readonly isInBraces: boolean;
  readonly start: number;
  readonly end: number;
  readonly entries: readonly Entry[];
}

/** A place that uses, by a YAML alias, what is written in another. */
export interface AliasUse {
  readonly anchor: string;
  readonly at: number;
  /** Where the part that the alias stands for starts and ends. */
  readonly from: number;
  readonly to: number;
}

export interface Layout {
  /** Null where the path leads to no mapping. */
  readonly mapping: Mapping | null;
  readonly uses: readonly AliasUse[];
}

/**
 * A key as it is written; the values of a node are read as texts. One that is
 * itself a mapping or a list names no package, and is empty.
 */
export function nameOf(key: unknown): string {
  if (isAlias(key)) {
    return `*${key.source}`;
  }
  const value = isScalar(key) ? key.value : key;
  return typeof value === "object" && value !== null ? "" : String(value);
}

export function rangeOf(node: unknown): readonly number[] {
  return typeof node === "object" &&
    node !== null &&
    "range" in node &&
    Array.isArray(node.range)
    ? node.range
    : [];
}

export function startOf(key: unknown): number {
  return rangeOf(key)[0] ?? 0;
}

export function endOf(key: unknown, value: unknown): number {
  return rangeOf(value)[1] ?? rangeOf(key)[1] ?? 0;
}

/**
 * Every alias with the part it stands for, in the order of the text. That is
 * the last part before it with the anchor of its name.
 */
export function aliasTargets(
  doc: Document,
): readonly (readonly [alias: Alias, target: unknown])[] {
  const targets: (readonly [alias: Alias, target: unknown])[] = [];
  const anchored = new Map<string, unknown>();
  const rest: unknown[] = [doc.contents];
  while (rest.length > 0) {
    const node = rest.pop();
    if (isAlias(node)) {
      targets.push([node, anchored.get(node.source)]);
    } else if (isPair(node)) {
      rest.push(node.value, node.key);
    } else {
      if ((isScalar(node) || isCollection(node)) && node.anchor) {
        anchored.set(node.anchor, node);
      }
      for (const item of isCollection(node) ? node.items.toReversed() : []) {
        rest.push(item);
      }
    }
  }
  return targets;
}

export function aliasUsesIn(doc: Document): readonly AliasUse[] {
  return aliasTargets(doc).map(([alias, target]) => ({
    anchor: alias.source,
    at: startOf(alias),
    from: startOf(target),
    to: endOf(target, null),
  }));
}

/**
 * The mapping that a path of keys leads to, or null. Of a key written twice
 * the last counts, as it does for JSON.
 */
export function mappingIn(
  doc: Document,
  path: readonly string[],
): Mapping | null {
  const targets = new Map<unknown, unknown>(aliasTargets(doc));
  let node: unknown = doc.contents;
  for (const key of path) {
    const value = isMap(node)
      ? node.items.findLast((item) => nameOf(item.key) === key)?.value
      : undefined;
    node = isAlias(value) ? targets.get(value) : value;
  }
  return isMap(node)
    ? {
        isInBraces: node.flow === true,
        start: startOf(node),
        end: endOf(node, null),
        entries: node.items.map(({ key, value }) => ({
          name: nameOf(key),
          start: startOf(key),
          end: endOf(key, value),
        })),
      }
    : null;
}

/**
 * The entries that cannot go without changing another part of the file, each
 * with the anchor that ties them: one that is used from outside the entry, or
 * one of the whole mapping or of what the mapping is in.
 */
export function sharedAnchors({
  mapping,
  uses,
}: Layout): ReadonlyMap<string, string> {
  if (mapping === null) {
    return new Map();
  }
  const ofMapping = uses.findLast(
    ({ from, to }) => from <= mapping.start && to >= mapping.end,
  );
  return new Map(
    mapping.entries.flatMap(({ name, start, end }) => {
      const use =
        uses.findLast(
          ({ at, from, to }) =>
            from >= start && to <= end && (at < start || at > end),
        ) ?? ofMapping;
      return use === undefined ? [] : [[name, use.anchor] as const];
    }),
  );
}

export function layoutOf(doc: Document, path: readonly string[]): Layout {
  return { mapping: mappingIn(doc, path), uses: aliasUsesIn(doc) };
}

export interface ReadDocument {
  readonly doc: Document;
  readonly value: unknown;
}

/**
 * A YAML or JSON text with every plain value as the text that is written.
 * JSON may have a key repeated, and no other error is looked for in it, as it
 * has a parser of its own. What the parser gave up on for being nested too
 * deep is always refused, as it would be missing here.
 */
export function readAsWritten(
  content: string,
  keys: "unique" | "repeated",
): Parsed<ReadDocument> {
  const isStrict = keys === "unique";
  try {
    const doc = parseDocument(content, {
      // At this level the parser prints no warnings.
      logLevel: "error",
      schema: "failsafe",
      uniqueKeys: isStrict,
    });
    if (doc.errors.some(({ code }) => code === "RESOURCE_EXHAUSTION")) {
      return malformedManifest("it is nested too deep");
    }
    const [error] = doc.errors;
    return isStrict && error !== undefined
      ? malformedManifest(error)
      : { kind: "parsed", value: { doc, value: doc.toJS() } };
  } catch (e) {
    // An alias without its anchor counts only here.
    return malformedManifest(e);
  }
}
