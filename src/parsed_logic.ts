import { errorText } from "./error-text_logic.ts";

/** What reading a text gives: its value, or why it could not be read. */
export type Parsed<T> =
  | { readonly kind: "parsed"; readonly value: T }
  | { readonly kind: "malformed"; readonly message: string };

export function malformedManifest(thrown: unknown): Parsed<never> {
  return {
    kind: "malformed",
    message: `malformed manifest: ${errorText(thrown)}`,
  };
}
