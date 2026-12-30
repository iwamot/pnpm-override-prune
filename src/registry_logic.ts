import { isObject, textsOf } from "./is-object_logic.ts";
import type { RegistryTarget } from "./npmrc_logic.ts";
import type { Parsed } from "./parsed_logic.ts";
import type { FetchOutcome } from "./pipeline_logic.ts";
import { failed } from "./retry_logic.ts";

export interface PackageVersionMeta {
  readonly version: string;
  /** Merged map of dependencies + peerDependencies + optionalDependencies. */
  readonly dependencies: ReadonlyMap<string, string>;
  readonly deprecated: boolean;
}

export interface PackageMetadata {
  readonly name: string;
  readonly versions: ReadonlyMap<string, PackageVersionMeta>;
  /** The `latest` dist-tag when it names a published version. */
  readonly latest: string | null;
  /** When the registry last changed the package; null when not reported. */
  readonly modified: Date | null;
  /**
   * Publish time per version, from the full packument's `time` field. Null
   * for the abbreviated packument and for registries that omit the field.
   */
  readonly publishedAt: ReadonlyMap<string, Date> | null;
}

/**
 * The abbreviated packument carries the per-version dependency fields this
 * tool reads without readmes and other metadata. The full one adds `time`,
 * needed only when the release-age policy has to date the versions.
 */
export type PackumentForm = "abbreviated" | "full";

export function malformedResponse(reason: string): Parsed<never> {
  return {
    kind: "malformed",
    message: `malformed registry response: ${reason}`,
  };
}

/**
 * The fallbacks in the abbreviated form keep a registry that only serves the
 * full document from refusing the request.
 */
export const PACKUMENT_ACCEPT: Readonly<Record<PackumentForm, string>> = {
  abbreviated:
    "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*",
  full: "application/json",
};

export function requestHeaders(
  authorization: string | null,
  form: PackumentForm,
): Readonly<Record<string, string>> {
  const accept = PACKUMENT_ACCEPT[form];
  return authorization === null ? { accept } : { accept, authorization };
}

/** Half of a surrogate pair has no encoding, so U+FFFD stands in for it. */
export function encodePackageName(name: string): string {
  return name.toWellFormed().split("/").map(encodeURIComponent).join("/");
}

export interface PackumentRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

export function packumentRequest(
  name: string,
  target: RegistryTarget,
  form: PackumentForm,
): PackumentRequest {
  return {
    url: `${target.baseUrl}/${encodePackageName(name)}`,
    headers: requestHeaders(target.authorization, form),
  };
}

// The field that counts for a name that is in several of them comes last.
const DEP_FIELDS: readonly string[] = [
  "optionalDependencies",
  "peerDependencies",
  "dependencies",
];

export function mergeDepFields(
  versionRecord: Record<string, unknown>,
): ReadonlyMap<string, string> {
  return new Map(DEP_FIELDS.flatMap((field) => textsOf(versionRecord[field])));
}

/** The npm registry serves `false` for some versions never deprecated. */
export function isDeprecated(mark: unknown): boolean {
  return mark !== undefined && mark !== null && mark !== false;
}

export function parseVersions(
  versions: Record<string, unknown>,
): ReadonlyMap<string, PackageVersionMeta> {
  return new Map(
    Object.entries(versions).flatMap(([version, data]) =>
      isObject(data)
        ? [
            [
              version,
              {
                version,
                dependencies: mergeDepFields(data),
                deprecated: isDeprecated(data.deprecated),
              },
            ] as const,
          ]
        : [],
    ),
  );
}

/** The `latest` tag, or null when it names none of the versions. */
export function parseLatest(
  distTags: unknown,
  versions: ReadonlyMap<string, PackageVersionMeta>,
): string | null {
  const latest = isObject(distTags) ? distTags.latest : undefined;
  return typeof latest === "string" && versions.has(latest) ? latest : null;
}

export function parseDate(value: unknown): Date | null {
  if (typeof value !== "string") {
    return null;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function parsePublishTimes(
  time: unknown,
  versions: ReadonlyMap<string, PackageVersionMeta>,
): ReadonlyMap<string, Date> | null {
  if (!isObject(time)) {
    return null;
  }
  return new Map(
    Array.from(versions.keys()).flatMap((version) => {
      const date = parseDate(time[version]);
      return date === null ? [] : [[version, date] as const];
    }),
  );
}

export function parsePackageMetadata(
  raw: unknown,
  name: string,
): Parsed<PackageMetadata> {
  if (!isObject(raw)) {
    return malformedResponse("root must be an object");
  }
  if (!isObject(raw.versions)) {
    return malformedResponse("'versions' field is missing");
  }
  const versions = parseVersions(raw.versions);
  return {
    kind: "parsed",
    value: {
      name,
      versions,
      latest: parseLatest(raw["dist-tags"], versions),
      modified: parseDate(raw.modified),
      publishedAt: parsePublishTimes(raw.time, versions),
    },
  };
}

/** What a complete answer says; a malformed one is final, not retried. */
export function readPackument(
  name: string,
  text: string,
  attempts: number,
): FetchOutcome {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (cause) {
    return failed(name, cause, attempts);
  }
  const metadata = parsePackageMetadata(raw, name);
  return metadata.kind === "parsed"
    ? { kind: "found", metadata: metadata.value }
    : failed(name, metadata.message, attempts);
}
