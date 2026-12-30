/** What a thrown value says. Anything can be thrown, so not only an Error. */
export function errorText(thrown: unknown): string {
  if (thrown instanceof Error) {
    return thrown.message;
  }
  try {
    return String(thrown);
  } catch {
    // An object without a prototype, for one, has no text.
    return "unknown error";
  }
}

/** Whether a failed file operation says that there is no such file. */
export function isMissingFile(thrown: unknown): boolean {
  return (
    thrown instanceof Error && "code" in thrown && thrown.code === "ENOENT"
  );
}
