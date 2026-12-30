/**
 * Registry selection and credentials from npm's configuration surface: the
 * environment, the project `.npmrc`, and the user `.npmrc`.
 * Everything here is pure; callers read the files and pass the text in.
 */

import { join } from "node:path";
import type { Parsed } from "./parsed_logic.ts";

export type Env = Readonly<Record<string, string | undefined>>;

export const DEFAULT_REGISTRY = "https://registry.npmjs.org";

export interface RegistryConfig {
  /** Registry for packages without a scope-specific `@scope:registry`. */
  readonly defaultRegistry: string;
  /** Merged `.npmrc` entries, project layer over user layer. */
  readonly entries: ReadonlyMap<string, string>;
  /** Keys of the project's credentials left out for referring to a variable. */
  readonly ignored: readonly string[];
}

export interface RegistryTarget {
  /** Registry origin plus path, without a trailing slash. */
  readonly baseUrl: string;
  /** Value for the `Authorization` request header, if configured. */
  readonly authorization: string | null;
}

export interface RegistryConfigInput {
  readonly env: Env;
  readonly projectNpmrc: string | null;
  readonly userNpmrc: string | null;
}

/**
 * npm reads `npm_config_<key>` case-insensitively, so `NPM_CONFIG_REGISTRY`
 * and `npm_config_registry` are the same setting. One that is set to nothing
 * is not a setting.
 */
export function envConfig(env: Env, key: string): string | undefined {
  const wanted = `npm_config_${key}`;
  for (const [name, value] of Object.entries(env)) {
    if (name.toLowerCase() === wanted && value) {
      return value;
    }
  }
  return undefined;
}

/**
 * The registry set by the environment. pnpm 11 and later read a variable of
 * their own, in upper case first, and in no mixture of cases. pnpm 10 and
 * aube read npm's.
 */
export function envRegistry(env: Env): string | undefined {
  return (
    env.PNPM_CONFIG_REGISTRY ||
    env.pnpm_config_registry ||
    envConfig(env, "registry")
  );
}

export function userNpmrcPath(env: Env, homeDir: string): string {
  const configured = envConfig(env, "userconfig");
  if (configured !== undefined) {
    return configured;
  }
  return join(homeDir, ".npmrc");
}

const ENV_EXPRESSION = /(\\*)\$\{([^${}]+?)(?:(:?-)([^${}]*))?\}/g;

/** Reports whether a text refers to a variable, escaped or not. */
export function hasReference(text: string): boolean {
  return text.search(ENV_EXPRESSION) !== -1;
}

/**
 * Expands `${VAR}` the way pnpm does: an odd number of preceding backslashes
 * escapes the expression, and `${VAR-default}` and `${VAR:-default}` give what
 * stands in for a variable that isn't set, the second also for an empty one.
 * Without a default, a variable that isn't set is an empty string. What every
 * object has, like `toString`, is no variable.
 */
export function expandEnv(value: string, env: Env): string {
  return value.replace(
    ENV_EXPRESSION,
    (
      match,
      backslashes: string,
      name: string,
      operator: string | undefined,
      fallback: string | undefined,
    ) => {
      if (backslashes.length % 2 === 1) {
        return match.slice(1);
      }
      const current = Object.hasOwn(env, name) ? env[name] : undefined;
      const unset = operator === ":-" ? !current : current === undefined;
      return backslashes + ((unset ? fallback : current) ?? "");
    },
  );
}

export function unquote(value: string): string {
  if (
    value.length >= 2 &&
    (value.startsWith('"') || value.startsWith("'")) &&
    value.endsWith(value.charAt(0))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

/**
 * Reads the text on one side of `=`: what the quotes around it hold, or else
 * what comes before a comment. Only a comment with a space before it counts.
 * pnpm 12 takes any other `#` or `;` as part of the value.
 */
export function iniText(text: string): string {
  const inner = unquote(text);
  return inner === text ? text.replace(/\s+[;#].*$/, "") : inner;
}

/** One line of `key=value`; null for a comment, a section and the like. */
export function parseNpmrcLine(
  line: string,
): readonly [key: string, value: string] | null {
  const text = line.trim();
  const eq = text.indexOf("=");
  if (eq === -1 || /^[#;[]/.test(text)) {
    return null;
  }
  return [
    iniText(text.slice(0, eq).trim()),
    iniText(text.slice(eq + 1).trim()),
  ];
}

/**
 * Minimal ini reader for `.npmrc`: `key=value` lines, `#` / `;` comments,
 * blank lines, and section headers (ignored, as pnpm 12 does). The settings
 * come in the order they are written, with their variables as they are.
 */
export function parseNpmrc(
  text: string,
): readonly (readonly [key: string, value: string])[] {
  return text
    .split(/\r?\n/)
    .map(parseNpmrcLine)
    .filter((setting) => setting !== null);
}

export function isRegistryKey(key: string): boolean {
  return (
    key === "registry" || (key.startsWith("@") && key.endsWith(":registry"))
  );
}

/** What the user's own `.npmrc` sets, with its variables expanded. */
export function userEntries(text: string, env: Env): Map<string, string> {
  return new Map(
    parseNpmrc(text).map(([key, value]) => [
      expandEnv(key, env),
      expandEnv(value, env),
    ]),
  );
}

export interface ProjectEntries {
  readonly entries: ReadonlyMap<string, string>;
  /** Keys of the credentials left out for referring to a variable. */
  readonly ignored: readonly string[];
}

/** What is done with a setting of the project's `.npmrc`. */
export type ProjectSetting =
  | "kept"
  /** A registry that refers to a variable. */
  | "refused"
  /** Credentials that refer to one. */
  | "ignored-credential"
  /** Any other setting that does. */
  | "ignored";

export function judgeProjectSetting(
  key: string,
  value: string,
): ProjectSetting {
  if (!hasReference(key) && !hasReference(value)) {
    return "kept";
  }
  if (isRegistryKey(key)) {
    return "refused";
  }
  return /:_auth(Token)?$/.test(key) ? "ignored-credential" : "ignored";
}

/**
 * What the project's `.npmrc` sets. That file comes with the repository, so a
 * variable in it could send a secret of whoever runs this to a host the
 * repository names. As in pnpm, a registry that refers to one is an error, and
 * any other setting that does is left out.
 */
export function projectEntries(text: string): Parsed<ProjectEntries> {
  const judged = parseNpmrc(text).map(([key, value]) => ({
    key,
    value,
    judgement: judgeProjectSetting(key, value),
  }));
  const refused = judged.find(({ judgement }) => judgement === "refused");
  if (refused !== undefined) {
    return {
      kind: "malformed",
      message: `environment variables are not expanded in the project's .npmrc, so move this to the user's: ${refused.key}=${refused.value}`,
    };
  }
  return {
    kind: "parsed",
    value: {
      entries: new Map(
        judged
          .filter(({ judgement }) => judgement === "kept")
          .map(({ key, value }) => [key, value]),
      ),
      ignored: judged
        .filter(({ judgement }) => judgement === "ignored-credential")
        .map(({ key }) => key),
    },
  };
}

export function stripTrailingSlash(url: string): string {
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

/** The registries a configuration names, in the order they are checked. */
export function registriesIn(
  defaultRegistry: string,
  entries: ReadonlyMap<string, string>,
): readonly string[] {
  const scoped = Array.from(entries).flatMap(([key, value]) =>
    isRegistryKey(key) && key !== "registry" ? [value] : [],
  );
  return [defaultRegistry, ...scoped];
}

/** A text without the user name and the password that it may hold. */
export function masked(url: string): string {
  return url.replace(/\/\/.*@/, "//***@");
}

export function buildRegistryConfig(
  input: RegistryConfigInput,
): Parsed<RegistryConfig> {
  const project = projectEntries(input.projectNpmrc ?? "");
  if (project.kind === "malformed") {
    return project;
  }
  const entries = new Map([
    ...userEntries(input.userNpmrc ?? "", input.env),
    ...project.value.entries,
  ]);
  const defaultRegistry =
    envRegistry(input.env) ?? entries.get("registry") ?? DEFAULT_REGISTRY;
  const invalid = registriesIn(defaultRegistry, entries).find(
    (url) => !URL.canParse(url),
  );
  if (invalid !== undefined) {
    return {
      kind: "malformed",
      message: `invalid registry url: ${masked(invalid)}`,
    };
  }
  return {
    kind: "parsed",
    value: {
      defaultRegistry: stripTrailingSlash(defaultRegistry),
      entries,
      ignored: project.value.ignored,
    },
  };
}

export function scopeOf(name: string): string | null {
  if (!name.startsWith("@")) {
    return null;
  }
  const slash = name.indexOf("/");
  return slash === -1 ? null : name.slice(0, slash);
}

/**
 * npm's "nerf dart" for a registry: `//host/path/`. Credentials in `.npmrc`
 * are keyed by it, and the most specific path prefix that has any wins. Null
 * for a text that is no URL.
 */
export function nerfDart(baseUrl: string): string | null {
  const text = `${baseUrl}/`;
  if (!URL.canParse(text)) {
    return null;
  }
  const url = new URL(text);
  return `//${url.host}${url.pathname}`;
}

/** The keys to look under, from the longest path down to the host. */
export function credentialPaths(dart: string): readonly string[] {
  const paths: string[] = [];
  let path = dart;
  while (path.length > "//".length) {
    paths.push(path);
    path = path.replace(/([^/]+|\/)$/, "");
  }
  return paths;
}

/** The credentials given for exactly this path. */
export function credentialAt(
  path: string,
  entries: ReadonlyMap<string, string>,
): string | null {
  const token = entries.get(`${path}:_authToken`);
  if (token !== undefined) {
    return `Bearer ${token}`;
  }
  const basic = entries.get(`${path}:_auth`);
  return basic ? `Basic ${basic}` : null;
}

export function authorizationFor(
  baseUrl: string,
  entries: ReadonlyMap<string, string>,
): string | null {
  return (
    credentialPaths(nerfDart(baseUrl) ?? "")
      .map((path) => credentialAt(path, entries))
      .find((credential) => credential !== null) ?? null
  );
}

/**
 * Take a user name and a password out of a URL, which a request may not have
 * there. As in pnpm, they are basic credentials for that registry.
 */
export function splitCredentials(registry: string): RegistryTarget {
  const url = URL.canParse(registry) ? new URL(registry) : null;
  if (url === null || (url.username === "" && url.password === "")) {
    return { baseUrl: stripTrailingSlash(registry), authorization: null };
  }
  const authorization = `Basic ${btoa(`${url.username}:${url.password}`)}`;
  url.username = "";
  url.password = "";
  return { baseUrl: stripTrailingSlash(url.href), authorization };
}

export function registryFor(
  name: string,
  { defaultRegistry, entries }: RegistryConfig,
): RegistryTarget {
  const scope = scopeOf(name);
  const scoped = scope === null ? null : entries.get(`${scope}:registry`);
  const { baseUrl, authorization } = splitCredentials(
    scoped ?? defaultRegistry,
  );
  return {
    baseUrl,
    authorization: authorization ?? authorizationFor(baseUrl, entries),
  };
}
