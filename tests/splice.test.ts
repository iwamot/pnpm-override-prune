import { describe, expect, it } from "bun:test";
import { isMap, Pair, parse, parseDocument } from "yaml";
import {
  cutsInBlock,
  cutsInFlow,
  endOf,
  endOfLine,
  endOfParent,
  nameOf,
  partsOfGap,
  rangeOf,
  removeKeys,
  startOf,
  startWithComments,
} from "../src/splice.ts";

const NAMES = ["a", "@s/c@<1", "日本"];

/** Every choice of the names, with whether each is chosen. */
const CHOICES = Array.from({ length: 2 ** NAMES.length }, (_, mask) =>
  NAMES.map((_, index) => (mask & (1 << index)) !== 0),
);

const goneOf = (choice: readonly boolean[]) =>
  new Set(NAMES.filter((_, index) => choice[index]));

/** The mapping at x of a text, with every value as it is written. */
function mapOf(text: string) {
  const doc = parseDocument(text, { schema: "failsafe", uniqueKeys: false });
  const map = doc.get("x", true);
  if (!isMap(map) || doc.errors.length > 0) {
    throw new Error(`no mapping at x of ${text}`);
  }
  return map;
}

/** Ways to write a key, each with what YAML reads. */
const KEYS = [
  ["foo", "foo"],
  ["1.10", "1.10"],
  ["~", "~"],
  ["a b", "a b"],
  ["日本", "日本"],
  ["a#b", "a#b"],
  ["'@s/c@<1'", "@s/c@<1"],
  ["'it''s: #'", "it's: #"],
  ['"\\u0078\\t\\""', 'x\t"'],
  ['""', ""],
] as const;

/** Ways to write a value on one line. */
const VALUES = [
  "1.0.0",
  "a#b",
  "'>=1 # {,}'",
  '"\\"日本: "',
  "[a, b]",
  "{ p: 1 }",
];

/** What may come before a key or a value. */
const PROPS = ["", "&own ", "!!str ", "&own !!str "];

describe("removeKeys", () => {
  it("leaves a mapping with a key a line as if the keys had not been written", () => {
    const forms = [
      (name: string) => [`${JSON.stringify(name)}: ">=1.0.0"`],
      (name: string) => [`'${name}':   1.0.0 # why`],
      (name: string) => [`# about ${name}`, "#", `${JSON.stringify(name)}: 1`],
      (name: string) => [`${JSON.stringify(name)}: >-`, "  1.0", "  || 2.0"],
      (name: string) => [`? ${JSON.stringify(name)}`, ": 1.0.0"],
      (name: string) => [`${JSON.stringify(name)}: &own 1.0.0`],
      (name: string) => [`${JSON.stringify(name)}:`],
    ];
    const heads = ["", "top:\n- q\nlist: [a,   b]  # odd\n\n"];
    const tails = ["", "z: [a,   b]\n", "\n# about z\nz: 1\n", "  # left\n"];
    for (const form of forms) {
      for (const choice of CHOICES) {
        for (const indent of ["  ", "    "]) {
          for (const head of heads) {
            for (const tail of tails) {
              for (const note of ["", " # note", " &all"]) {
                const write = (names: readonly string[]) => {
                  const lines = names
                    .flatMap(form)
                    .map((line) => `${indent}${line}\n`);
                  const key = note.startsWith(" &") ? `x:${note}` : "x:";
                  const comment = note.startsWith(" #") ? note : "";
                  const empty = lines.length === 0 ? " {}" : "";
                  return `${head}${key}${empty}${comment}\n${lines.join("")}${tail}`;
                };
                const kept = NAMES.filter((_, index) => !choice[index]);
                for (const lineBreak of ["\n", "\r\n"]) {
                  const text = write(NAMES).replaceAll("\n", lineBreak);
                  const wanted = write(kept).replaceAll("\n", lineBreak);
                  const gone = goneOf(choice);
                  expect(removeKeys(text, ["x"], gone)).toBe(wanted);
                  // The last line may have no line break.
                  if (tail === "" && kept.includes("日本")) {
                    expect(removeKeys(text.trimEnd(), ["x"], gone)).toBe(
                      wanted.trimEnd(),
                    );
                  }
                }
              }
            }
          }
        }
      }
    }
  });

  it("leaves a mapping in braces as if the keys had not been written", () => {
    // Between the brace and a key, between keys, and before the other brace.
    const layouts = [
      ["", ",", ""],
      [" ", ", ", " "],
      ["\n    ", ",\n    ", "\n  "],
      ["\n\t\t", ",\n\t\t", "\n\t"],
      ["\r\n    ", ",\r\n    ", "\r\n  "],
    ] as const;
    const around = [
      ['{"x":', "}"],
      ['{ "files": ["a",   "b"],\n  "p": {"x": 1},\n  "x": ', ',\n "z": 1 }\n'],
      ['{\n\t"\\u0078": ', "\n}\n"],
      ["files: [a,   b]\nx: ", " # note\nz: 1\n"],
    ] as const;
    for (const [open, between, close] of layouts) {
      for (const [before, after] of around) {
        // YAML takes no tab as the indent of a line outside braces.
        if (open.includes("\t") && before.startsWith("files")) {
          continue;
        }
        for (const choice of CHOICES) {
          const write = (names: readonly string[]) => {
            const items = names.map(
              (name) => `${JSON.stringify(name)}: ">=1.0.0"`,
            );
            const inside = `${open}${items.join(between)}${close}`;
            return `${before}{${items.length === 0 ? "" : inside}}${after}`;
          };
          const kept = NAMES.filter((_, index) => !choice[index]);
          expect(removeKeys(write(NAMES), ["x"], goneOf(choice))).toBe(
            write(kept),
          );
        }
      }
    }
  });

  it("takes the comments of a key in braces with it, and no others", () => {
    // Each entry is written with its own comments, so a text without some of
    // the names is what taking them out has to leave.
    const above = (name: string) => `    # above ${name}, {it}\n`;
    const forms = [
      (name: string, comma: string) => `    ${name}: 1${comma} # by ${name}\n`,
      (name: string, comma: string) => `${above(name)}    ${name}: 1${comma}\n`,
      (name: string, comma: string) =>
        `${above(name)}    #\n    ${name}: "#"${comma} # by, ${name}\n`,
      (name: string, comma: string) => `    &own ${name}: 1${comma}\n`,
      (name: string, comma: string) => `    ? ${name}\n    : 1${comma}\n`,
      (name: string, comma: string) => `    ${name}${comma} # by ${name}\n`,
    ];
    for (const form of forms) {
      for (const open of ["{\n", "{ # open\n", "{\n    # apart\n\n"]) {
        for (const close of ["  }\n", "    # left\n  } # shut\nz: 1\n"]) {
          for (const trailing of ["", ","]) {
            for (const choice of CHOICES) {
              const write = (names: readonly string[]) => {
                const entries = names.map((name, index) =>
                  form(
                    JSON.stringify(name),
                    index < names.length - 1 ? "," : trailing,
                  ),
                );
                return `x: ${open}${entries.join("")}${close}`;
              };
              const kept = NAMES.filter((_, index) => !choice[index]);
              if (kept.length === 0) {
                continue;
              }
              for (const lineBreak of ["\n", "\r\n"]) {
                expect(
                  removeKeys(
                    write(NAMES).replaceAll("\n", lineBreak),
                    ["x"],
                    goneOf(choice),
                  ),
                ).toBe(write(kept).replaceAll("\n", lineBreak));
              }
            }
          }
        }
      }
    }
  });

  it("leaves a mapping in braces readable wherever its comments are", () => {
    const gaps = [
      ", ",
      ", # by\n  ",
      " # by\n  , ",
      ",\n\n  # apart\n\n  ",
      ", # by\n\n  # apart\n\n  # above\n  ",
    ];
    const ends = ["}", " }", ",}", " # by\n  }", ", # by\n  # left\n  }"];
    for (const first of gaps) {
      for (const second of gaps) {
        for (const end of ends) {
          const text = `x: { a: 1${first}b: 2${second}c: 3${end}\nz: 1\n`;
          for (let mask = 0; mask < 8; mask++) {
            const isGone = (index: number) => (mask & (1 << index)) !== 0;
            const names = ["a", "b", "c"];
            const after = removeKeys(
              text,
              ["x"],
              new Set(names.filter((_, i) => isGone(i))),
            );
            const wanted = Object.fromEntries(
              names.flatMap((name, i) => (isGone(i) ? [] : [[name, i + 1]])),
            );
            expect(parse(after)).toEqual({ x: wanted, z: 1 });
            if (mask !== 7) {
              const apart = (of: string) => of.split("# apart").length;
              expect(apart(after)).toBe(apart(text));
            }
          }
        }
      }
    }
  });

  it("keeps a byte order mark, and removes the same as without it", () => {
    const texts = [
      ...["", "# about x\n", "---\n", "\n"].flatMap((head) => [
        `${head}x:\n  # about a\n  a: 1\n  b: 2\n`,
        `${head}x: { a: 1, b: 2 }\n`,
      ]),
      '{"x":{"a":"1","b":"2"}}',
      '{\n  "x": {\n    "a": "1",\n    "b": "2"\n  }\n}\n',
    ];
    for (const text of texts) {
      for (const lineBreak of ["\n", "\r\n"]) {
        const written = text.replaceAll("\n", lineBreak);
        for (const keys of [[], ["a"], ["b"], ["a", "b"]]) {
          const gone = new Set(keys);
          expect(removeKeys(`\uFEFF${written}`, ["x"], gone)).toBe(
            `\uFEFF${removeKeys(written, ["x"], gone)}`,
          );
        }
      }
    }
  });

  it("changes only the mapping at the path, and nothing where there is none", () => {
    const text =
      'a: 1\nx:\n  a: 1\n  y:\n    a: 1\n    b: 2\nw: { y: {a: 1,  "b": 2} }\n';
    const at = (path: readonly string[]) =>
      removeKeys(text, path, new Set(["a"]));
    expect(at(["x"])).toBe(text.replace("\n  a: 1", ""));
    expect(at(["x", "y"])).toBe(text.replace("\n    a: 1", ""));
    expect(at(["w", "y"])).toBe(text.replace("{a: 1,  ", "{"));
    for (const path of [["a"], ["none"], ["x", "none"], ["x", "a"]]) {
      expect(at(path)).toBe(text);
    }
    for (const path of [["x"], ["x", "y"], ["w", "y"]]) {
      for (const keys of [[], ["none"]]) {
        expect(removeKeys(text, path, new Set(keys))).toBe(text);
      }
    }
    for (const odd of ["", "x:\n", "x: []\n", "x: {}\n", "{}", "[]", "3"]) {
      expect(removeKeys(odd, ["x"], new Set(["a"]))).toBe(odd);
    }
  });

  it("tells keys without quotes apart as they are written", () => {
    const keys = ["1.1", "1.10", "1", "01", "0x1", "true", "True", "null", "~"];
    for (const key of keys) {
      const kept = keys.filter((other) => other !== key);
      for (const write of [
        (names: readonly string[]) =>
          `x:\n${names.map((name) => `  ${name}: 1.0\n`).join("")}`,
        (names: readonly string[]) =>
          `x: { ${names.map((name) => `${name}: 1.0`).join(", ")} }\n`,
      ]) {
        expect(removeKeys(write(keys), ["x"], new Set([key]))).toBe(
          write(kept),
        );
      }
    }
  });
});

describe("cutsInFlow", () => {
  it("cuts inside the braces, in order, down to the entries that stay", () => {
    const entries = [
      ["a", "a: 1"],
      ["b,}", "'b,}': &v '#, {'"],
      ["日本", '&k "日本": ">=1, <2"'],
      ["e", "? e"],
    ] as const;
    const gaps = [", ", ",", "\n  , ", ", # by, {\n  ", ",\n  # above }\n  "];
    for (const gap of gaps) {
      for (const [open, close] of [
        ["{", "}"],
        ["{ # open\n  ", " # by\n  }"],
        ["{\n  ", ",\n  }"],
      ] as const) {
        for (const lineBreak of ["\n", "\r\n"]) {
          const written = entries.map(([, entry]) => entry).join(gap);
          const text = `x: ${open}${written}${close} # after\n`.replaceAll(
            "\n",
            lineBreak,
          );
          const map = parseDocument(text).get("x", true);
          if (!isMap(map)) {
            throw new Error(`no mapping in ${text}`);
          }
          const all: Record<string, unknown> = parse(text).x;
          for (let mask = 0; mask < 2 ** entries.length; mask++) {
            const gone = new Set<string>(
              entries.flatMap(([name], i) => (mask & (1 << i) ? [name] : [])),
            );
            const cuts = cutsInFlow(text, map, gone);
            const edges = cuts.flatMap(({ from, to }) => [from, to]);
            expect(edges).toEqual(edges.toSorted((one, two) => one - two));
            let after = "";
            let at = 0;
            for (const cut of cuts) {
              after += text.slice(at, cut.from) + cut.text;
              at = cut.to;
            }
            after += text.slice(at);
            expect(parse(after)).toEqual({
              x: Object.fromEntries(
                Object.entries(all).filter(([name]) => !gone.has(name)),
              ),
            });
            expect(after.startsWith("x: {")).toBe(true);
            expect(after.endsWith(`} # after${lineBreak}`)).toBe(true);
            if (gone.size === 0) {
              expect(cuts).toEqual([]);
            }
          }
        }
      }
    }
  });
});

describe("partsOfGap", () => {
  it("tells the parts apart in every combination, and loses nothing", () => {
    for (const lineBreak of ["\n", "\r\n"]) {
      const lines = (text: string) => text.replaceAll("\n", lineBreak);
      for (const comma of ["", ",", " ,", " # a, b\n  ,"].map(lines)) {
        for (const beside of ["", " # one, two", "\t#"]) {
          for (const apart of ["\n  ", "\n\n  # x, y\n\n  "].map(lines)) {
            for (const own of ["", "# up\n  ", "#\n  # up, 日本\n  "].map(
              lines,
            )) {
              for (const props of ["", "&k ", "? ", "!!str "]) {
                expect(
                  partsOfGap(comma + beside + apart + own + props),
                ).toEqual({ comma, beside, apart, own: own + props });
              }
            }
          }
        }
      }
    }
    expect(partsOfGap("")).toEqual({
      comma: "",
      beside: "",
      apart: "",
      own: "",
    });
  });
});

describe("startWithComments", () => {
  it("is the start of the line, or of the indented comments right above", () => {
    for (const before of ["", "x:\n", "# top\n", "  # apart\n\n", "  b: 1\n"]) {
      for (const comments of ["", "  # one\n", "\t#\n    # two\n"]) {
        for (const line of ["  a: 1", "a: 1"]) {
          const text = before + comments + line;
          for (let at = text.length - line.length; at < text.length; at++) {
            expect(startWithComments(text, at)).toBe(before.length);
          }
        }
      }
    }
  });
});

describe("endOfLine", () => {
  it("is after the line break of the line a value ends on", () => {
    for (const before of ["", "x\n"]) {
      for (const line of ["a: 1", "a: 1 # note"]) {
        for (const after of ["", "\n", "\r\n", "\n\nb: 2\n"]) {
          const text = before + line + after;
          const end = text.length - after.length + after.indexOf("\n") + 1;
          for (let at = 1; at <= line.length; at++) {
            expect(endOfLine(text, before.length + at)).toBe(end);
          }
        }
      }
    }
    // A value that takes its line break with it ends on the line before.
    expect(endOfLine("a: |\n  x\nb: 1\n", 9)).toBe(9);
  });
});

describe("endOfParent", () => {
  it("is where the line above ends, past blank lines and before a comment", () => {
    for (const before of ["", "z: 1\n"]) {
      for (const key of ["x:", "  rules:", "x: &all"]) {
        for (const note of ["", " # note", "  "]) {
          for (const between of ["", "\n", "  # apart\n\n"]) {
            for (const lineBreak of ["\n", "\r\n"]) {
              const start = (before + key).replaceAll("\n", lineBreak);
              const text = `${before}${key}${note}\n${between}`.replaceAll(
                "\n",
                lineBreak,
              );
              expect(endOfParent(`${text}  a: 1`, text.length)).toBe(
                start.length,
              );
            }
          }
        }
      }
    }
  });
});

describe("cutsInBlock", () => {
  it("cuts whole lines, in order: the entries and the comments right above them", () => {
    const entries = [
      ["a", "  # above a: {\n  #\n  a: 1.0 # by a\n"],
      ["1.10", "  &own 1.10: |-\n    # text\n\n    more\n"],
      ["@s/c", "\n  # above c\n  '@s/c': \"1\n    # 2\"\n"],
      ["日本", "  # apart\n\n  ? 日本\n  : !!str 1\n"],
      ["e", "  e:\n"],
    ] as const;
    // Blank lines, and comments with one after them, belong to no entry.
    const left = ["", "", "\n", "  # apart\n\n", ""];
    for (const [head, tail] of [
      ["x:", ""],
      ["# top\nx: &all # note", "  # end\n# out\nz: 1\n"],
    ] as const) {
      for (const lineBreak of ["\n", "\r\n"]) {
        const lines = (text: string) => text.replaceAll("\n", lineBreak);
        const body = entries.map(([, entry]) => entry).join("");
        const text = lines(`${head}\n${body}${tail}`);
        const map = mapOf(text);
        const before = JSON.stringify(map);
        for (let mask = 0; mask < 2 ** entries.length; mask++) {
          const isGone = (index: number) => (mask & (1 << index)) !== 0;
          const gone = new Set<string>(
            entries.flatMap(([name], index) => (isGone(index) ? [name] : [])),
          );
          const cuts = cutsInBlock(text, map, gone);
          const edges = cuts.flatMap(({ from, to }) => [from, to]);
          expect(edges).toEqual(edges.toSorted((one, two) => one - two));
          let after = "";
          let at = 0;
          for (const cut of cuts) {
            after += text.slice(at, cut.from) + cut.text;
            at = cut.to;
          }
          after += text.slice(at);
          const kept = entries
            .map(([, entry], index) => (isGone(index) ? left[index] : entry))
            .join("");
          const isEmpty = gone.size === entries.length;
          const key = isEmpty ? head.replace(/(?= #|$)/, " {}") : head;
          expect(after).toBe(lines(`${key}\n${kept}${tail}`));
        }
        expect(cutsInBlock(text, map, new Set(["none", "1.1", ""]))).toEqual(
          [],
        );
        expect(JSON.stringify(map)).toBe(before);
      }
    }
  });
});

describe("nameOf", () => {
  it("is the key as YAML reads it, with a plain one as it is written", () => {
    for (const [written, name] of KEYS) {
      for (const props of PROPS) {
        for (const text of [
          `x:\n  ${props}${written}: 1\n`,
          `x:\n  ? ${props}${written}\n`,
          `x: { ${props}${written}: 1 }\n`,
          `x: { ${props}${written} }\n`,
        ]) {
          expect(mapOf(text).items.map(nameOf)).toEqual([name]);
        }
      }
    }
    // A key made by hand need not be a node.
    for (const name of ["foo", "@s/c@<1", ""]) {
      expect(nameOf(new Pair(name, "1"))).toBe(name);
    }
  });
});

describe("rangeOf", () => {
  it("is where a node of a parsed text starts and ends", () => {
    for (const written of [...KEYS.map(([key]) => key), ...VALUES]) {
      for (const [before, after] of [
        ["", ""],
        ["\uFEFF# 日本\r\n", " # note\r\n"],
        ["&own ", "\n"],
      ] as const) {
        const node = parseDocument(before + written + after).contents;
        const [start, end] = rangeOf(node);
        expect((before + written + after).slice(start, end)).toBe(written);
      }
    }
  });

  it("is empty for what has no place in a text", () => {
    const pair = new Pair("a", "1");
    for (const odd of [
      ...[undefined, null, "range", 1, true, [], {}, pair, () => 1],
      ...[{ range: null }, { range: undefined }, { range: "0,1" }],
    ]) {
      expect(rangeOf(odd)).toEqual([]);
    }
  });
});

describe("startOf and endOf", () => {
  const heads = [
    "x:\n  ",
    "# 日本\r\nx:\r\n  b: 1\r\n  ",
    "x: { b: 1, ",
    "x: {",
  ];
  const pairOf = (text: string) => {
    const pair = mapOf(text).items.at(-1);
    if (pair === undefined) {
      throw new Error(`no entry in ${text}`);
    }
    return pair;
  };

  it("startOf is where the key starts, with a value or without", () => {
    for (const head of heads) {
      const close = head.includes("{") ? " }" : " # note\n";
      for (const [key] of KEYS) {
        for (const rest of [":", ": 1", ": &own 1", ": [a, b]"]) {
          const text = head + key + rest + close;
          expect(startOf(pairOf(text))).toBe(head.length);
        }
      }
    }
    expect(startOf(new Pair("a", "1"))).toBe(0);
  });

  it("endOf is where the value ends, before spaces and comments", () => {
    for (const head of heads) {
      const closes = head.includes("{")
        ? ["}", "  }", ", }", " # note\n  }"]
        : ["", "\n", "\r\n", " # note\n", "\n\n  # more\n"];
      for (const close of closes) {
        for (const props of PROPS) {
          for (const value of VALUES) {
            if (/^[[{]/.test(value) && props.includes("!!str")) {
              continue;
            }
            const entry = `${head}foo: ${props}${value}`;
            expect(endOf(pairOf(entry + close))).toBe(entry.length);
          }
        }
      }
    }
    expect(endOf(new Pair("a", "1"))).toBe(0);
  });

  it("endOf is where the key ends when there is no value", () => {
    for (const [key] of KEYS) {
      for (const [head, close] of [
        ["x:\n  ? ", "\n"],
        ["x:\n  ? ", " # note\n  b: 1\n"],
        ["x: { ", " }"],
      ] as const) {
        const [pair] = mapOf(head + key + close).items;
        expect(pair && endOf(pair)).toBe(head.length + key.length);
      }
    }
  });
});
