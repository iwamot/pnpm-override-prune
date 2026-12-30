import { parseArgs as nodeParseArgs } from "node:util";
import { errorText } from "./error-text_logic.ts";
import type { Parsed } from "./parsed_logic.ts";

export type ParsedArgs =
  | { readonly kind: "version" }
  | { readonly kind: "help" }
  | { readonly kind: "audit"; readonly path: string; readonly fix: boolean }
  | { readonly kind: "error"; readonly message: string };

export const DEFAULT_PACKAGE_JSON_PATH = "./package.json";

export interface GivenArgs {
  readonly version: boolean;
  readonly help: boolean;
  readonly fix: boolean;
  readonly paths: readonly string[];
}

export function readArgs(argv: readonly string[]): Parsed<GivenArgs> {
  try {
    const { values, positionals } = nodeParseArgs({
      args: [...argv],
      options: {
        version: { type: "boolean", short: "v", default: false },
        help: { type: "boolean", short: "h", default: false },
        fix: { type: "boolean", default: false },
      },
      allowPositionals: true,
      strict: true,
    });
    return { kind: "parsed", value: { ...values, paths: positionals } };
  } catch (e) {
    return { kind: "malformed", message: errorText(e) };
  }
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const given = readArgs(argv);
  if (given.kind === "malformed") {
    return { kind: "error", message: given.message };
  }
  const { version, help, fix, paths } = given.value;
  if (version) {
    return { kind: "version" };
  }
  if (help) {
    return { kind: "help" };
  }
  if (paths.length > 1) {
    return {
      kind: "error",
      message: `expected at most one positional argument, got ${paths.length}`,
    };
  }
  return { kind: "audit", path: paths[0] ?? DEFAULT_PACKAGE_JSON_PATH, fix };
}
