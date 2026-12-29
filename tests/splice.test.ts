import { describe, expect, it } from "bun:test";
import {
  endOfLine,
  endOfParent,
  removeKeys,
  startWithComments,
} from "../src/splice.ts";

const NAMES = ["a", "@s/c@<1", "日本"];

/** Every choice of the names, with whether each is chosen. */
const CHOICES = Array.from({ length: 2 ** NAMES.length }, (_, mask) =>
  NAMES.map((_, index) => (mask & (1 << index)) !== 0),
);

const goneOf = (choice: readonly boolean[]) =>
  new Set(NAMES.filter((_, index) => choice[index]));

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
