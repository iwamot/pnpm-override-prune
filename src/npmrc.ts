/**
 * Registry selection and credentials from npm's configuration surface: the
 * environment, the project `.npmrc`, and the user `.npmrc`.
 * Everything here is pure; callers read the files and pass the text in.
 */

import { join } from "node:path";

export type Env = Readonly<Record<string, string | undefined>>;

export const DEFAULT_REGISTRY = "https://registry.npmjs.org";

export class NpmrcConfigError extends Error {
  override readonly name = "NpmrcConfigError";
  constructor(message: string) {
    super(message);
  }
}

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
 * Without a default, a variable that isn't set is an empty string.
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
      const current = env[name];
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

/**
 * Minimal ini reader for `.npmrc`: `key=value` lines, `#` / `;` comments,
 * blank lines, and section headers (ignored, as pnpm 12 does). The settings
 * come in the order they are written, with their variables as they are.
 */
export function parseNpmrc(text: string): [key: string, value: string][] {
  const settings: [string, string][] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (
      trimmed === "" ||
      trimmed.startsWith("#") ||
      trimmed.startsWith(";") ||
      trimmed.startsWith("[")
    ) {
      continue;
    }
    const eq = trimmed.indexOf("=");
    if (eq === -1) {
      continue;
    }
    settings.push([
      iniText(trimmed.slice(0, eq).trim()),
      iniText(trimmed.slice(eq + 1).trim()),
    ]);
  }
  return settings;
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

/**
 * What the project's `.npmrc` sets. That file comes with the repository, so a
 * variable in it could send a secret of whoever runs this to a host the
 * repository names. As in pnpm, a registry that refers to one is an error, and
 * any other setting that does is left out.
 */
export function projectEntries(text: string): ProjectEntries {
  const entries = new Map<string, string>();
  const ignored: string[] = [];
  for (const [key, value] of parseNpmrc(text)) {
    if (!hasReference(key) && !hasReference(value)) {
      entries.set(key, value);
    } else if (isRegistryKey(key)) {
      throw new NpmrcConfigError(
        `environment variables are not expanded in the project's .npmrc, so move this to the user's: ${key}=${value}`,
      );
    } else if (/:_auth(Token)?$/.test(key)) {
      ignored.push(key);
    }
  }
  return { entries, ignored };
}

export function stripTrailingSlash(url: string): string {
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

export function assertRegistryUrl(value: string): void {
  if (!URL.canParse(value)) {
    throw new NpmrcConfigError(`invalid registry url: ${value}`);
  }
}

export function buildRegistryConfig(
  input: RegistryConfigInput,
): RegistryConfig {
  const project = projectEntries(input.projectNpmrc ?? "");
  const entries = new Map([
    ...userEntries(input.userNpmrc ?? "", input.env),
    ...project.entries,
  ]);
  const defaultRegistry =
    envRegistry(input.env) ?? entries.get("registry") ?? DEFAULT_REGISTRY;
  assertRegistryUrl(defaultRegistry);
  for (const [key, value] of entries) {
    if (isRegistryKey(key) && key !== "registry") {
      assertRegistryUrl(value);
    }
  }
  return {
    defaultRegistry: stripTrailingSlash(defaultRegistry),
    entries,
    ignored: project.ignored,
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
 * are keyed by it, and the most specific path prefix that has any wins.
 */
export function nerfDart(baseUrl: string): string {
  const url = new URL(`${baseUrl}/`);
  return `//${url.host}${url.pathname}`;
}

export function authorizationFor(
  baseUrl: string,
  entries: ReadonlyMap<string, string>,
): string | null {
  let key = nerfDart(baseUrl);
  while (key.length > "//".length) {
    const token = entries.get(`${key}:_authToken`);
    if (token !== undefined) {
      return `Bearer ${token}`;
    }
    const basic = entries.get(`${key}:_auth`);
    if (basic) {
      return `Basic ${basic}`;
    }
    key = key.replace(/([^/]+|\/)$/, "");
  }
  return null;
}

export function registryFor(
  name: string,
  config: RegistryConfig,
): RegistryTarget {
  const scope = scopeOf(name);
  const scoped =
    scope === null ? undefined : config.entries.get(`${scope}:registry`);
  const baseUrl =
    scoped === undefined ? config.defaultRegistry : stripTrailingSlash(scoped);
  return { baseUrl, authorization: authorizationFor(baseUrl, config.entries) };
}
