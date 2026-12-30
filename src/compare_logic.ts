import { compare, valid as validVersion } from "semver";

/**
 * The order of two versions. A registry may list a text that is no version;
 * such texts come before every version, in the order of the text.
 */
export function compareVersions(a: string, b: string): number {
  const isVersionA = validVersion(a) !== null;
  const isVersionB = validVersion(b) !== null;
  if (isVersionA && isVersionB) {
    return compare(a, b);
  }
  if (isVersionA !== isVersionB) {
    return isVersionA ? 1 : -1;
  }
  return a === b ? 0 : a < b ? -1 : 1;
}
