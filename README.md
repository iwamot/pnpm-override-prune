# pnpm-override-prune

[![npm](https://img.shields.io/npm/v/pnpm-override-prune.svg)](https://www.npmjs.com/package/pnpm-override-prune)
[![node](https://img.shields.io/node/v/pnpm-override-prune.svg)](https://www.npmjs.com/package/pnpm-override-prune)

Detect prunable override entries in pnpm / [aube](https://github.com/aubepkg/aube) projects.

## Usage

```bash
# Detect prunable entries (default)
pnpm dlx pnpm-override-prune                          # checks ./package.json
pnpm dlx pnpm-override-prune path/to/package.json     # checks given file

# Remove prunable entries in place
pnpm dlx pnpm-override-prune --fix
```

For aube users, replace `pnpm dlx` with `aube dlx`.

Example output:

```
=== pnpm-workspace.yaml (2 entries) ===
[PRUNE] @xmldom/xmldom ^0.9.10  0.9.10
[PRUNE] postcss >=8.5.10        8.5.12

Run with --fix to prune entries marked [PRUNE].
```

Exit codes:

| Code | Meaning |
|------|---------|
| `0`  | No prunable entries (or `--fix` succeeded) |
| `1`  | Prunable entries found (without `--fix`) |
| `2`  | `package.json` or lockfile not found, parse error, a file that can't be read or written, or an entry marked `[ERROR]` (the audit is incomplete, even when other entries were pruned) |

## Why

pnpm and aube let you pin a transitive dependency version via override entries — in `package.json` (`pnpm.overrides`, `aube.overrides`, top-level `overrides`, or Yarn-style `resolutions`) or in `pnpm-workspace.yaml` / `aube-workspace.yaml` (top-level `overrides:`).

A common reason to reach for these is CVE mitigation: a vulnerability is disclosed in a transitive package, and you force the patched minimum version while direct deps catch up.

Once they do, the entry is no longer doing anything — but it's easy to forget which ones are still load-bearing. Stale overrides become a judgment cost at every audit or upgrade ("is this still needed, or just history?").

`pnpm-override-prune` answers that mechanically: it checks whether what the npm registry would resolve without the override already meets each entry's specifier.

## How it works

For each override target, the tool gathers the specs that constrain it without the override applied:

- direct importer specs read from each workspace `package.json` (the lockfile's importer specifiers are skipped because pnpm rewrites them to the override value)
- parent-package metadata fetched from the npm registry for transitive parents (see [Registry configuration](#registry-configuration)); the tool asks for the abbreviated form, which carries the dependency fields without readmes and other per-version metadata

For each spec it computes the version pnpm would resolve that spec to on its own: the `latest` tag when it satisfies the spec, otherwise the highest satisfying version, and in either case a non-deprecated version instead of a deprecated one when the spec allows one. pnpm 11.28.13 and 12.23.0 skip a deprecated `latest` this way; earlier pnpm and aube keep it, which lands on a version at least as high, so an entry reported as prunable is prunable for them too. A `latest` spec resolves to the tag's version.

An entry is `[PRUNE]` when both of these hold for every one of those specs, and `[KEEP]` otherwise:

- The version it resolves to satisfies the override's specifier.
- It can't go past the override's upper bound, if there is one. Removing the only thing that enforces an upper bound is unsafe, even while no published version crosses it.

With 2.5.0 as the newest version of a package, for example:

| Override | Spec without the override | Resolves to | Verdict |
|---|---|---|---|
| `^2.1.0` | `^2.0.0` | 2.5.0 | `[PRUNE]` |
| `^2.1.0` | `~2.0.0` | 2.0.9 | `[KEEP]`: below the override |
| `^2.1.0` | `>=2.0.0` | 2.5.0 | `[KEEP]`: 3.0.0 could come in later |
| `>=2.1.0` | `>=2.0.0` | 2.5.0 | `[PRUNE]`: no upper bound to protect |
| `2.5.0` | `^2.0.0` | 2.5.0 | `[KEEP]`: 2.5.1 could come in later |

The reported version is the lowest one for `[PRUNE]`, and the one that decided the verdict for `[KEEP]`.

Pruning an entry can lower an installed version, as long as the lower one still satisfies the override's specifier. Such an entry is reported with both versions:

```
[PRUNE] lodash ^2.1.0  2.5.0 -> 2.1.9 (downgrade)
```

To hold on to the newer version, raise the lower bound of the override (here, to `^2.5.0`) before running `--fix`.

Versions younger than [`minimumReleaseAge`](https://pnpm.io/settings/dependency-resolution#minimumreleaseage) are not candidates, as they wouldn't be for pnpm either. The setting and `minimumReleaseAgeExclude` are read from `pnpm-workspace.yaml` / `aube-workspace.yaml`; when unset, pnpm 11's default of one day applies (set `minimumReleaseAge: 0` for older pnpm). The `latest` tag is likewise moved back to the newest mature version, and when no mature version satisfies a spec, the newest one is used, as pnpm does outside strict mode. Publish dates come from the full packument, fetched only for override targets the registry changed since the cutoff.

## Scope

- Reads override entries from:
  - `package.json` &rarr; `pnpm.overrides`
  - `package.json` &rarr; top-level `overrides` (npm-compatible form, also used by `aube audit --fix`)
  - `package.json` &rarr; `aube.overrides` (read by aube)
  - `package.json` &rarr; `resolutions` (Yarn-compatible form, read by pnpm 9/10 and aube)
  - `pnpm-workspace.yaml` or `aube-workspace.yaml` &rarr; top-level `overrides:` (or `overrides.rules`, the grouped form of pnpm 12.24 and later)
- A location that some supported package managers skip gets a note under its section header: pnpm 11 and later read neither `pnpm.overrides` nor `resolutions`, and only aube reads top-level `overrides`, `aube.overrides` and `aube-workspace.yaml`. The entries there are still audited, since the managers that read the location apply them.
- When a key appears in more than one of these locations, each is reported independently. Which one wins at install time depends on the package manager, but stale duplicates in the other locations are easy to overlook.
- Any semver range (`>=1.2.3`, `^1.2.3`, `~1.2.3`, `>=1.2.3 <2.0.0`, ...), an exact version (`1.2.3`), and `latest` are checked. Other specifiers are skipped.
- Versioned keys like `"glob-parent@<5.1.2": "^5.1.2"` (the form `pnpm audit --fix` typically emits) are evaluated. The selector is matched against each parent's requested spec via [`semver.intersects`](https://github.com/npm/node-semver#ranges-1) — the rule pnpm itself uses since [pnpm/pnpm#6904](https://github.com/pnpm/pnpm/pull/6904).
- Lockfile must be `pnpm-lock.yaml` or `aube-lock.yaml` at `lockfileVersion: '9.0'` (pnpm 9+ / aube). Older formats are not supported in this release.
- Every workspace package that the lockfile lists must have its `package.json` in place, since the ranges it asks for are read from there; one that is missing is an error. pnpm's `package.yaml` and `package.json5` are not read.
- `--fix` takes out the pruned entries, with the comments right above them, and leaves the rest of the file as it is written. An entry that the workspace file uses elsewhere through a YAML anchor is reported as `[SKIP]` and left to you, since taking it out would change the other place too. When a file to edit has changed since it was read, or is not UTF-8 text, no file is written and the exit code is `2`.

## Registry configuration

The registry is resolved the way npm and pnpm resolve it, so a project that already installs from a private registry needs no extra setup:

1. the `pnpm_config_registry` environment variable, which pnpm 11 and later read, then `npm_config_registry`, which npm, pnpm 10 and aube read
2. `registry=` in the project's `.npmrc` (next to the audited `package.json`)
3. `registry=` in the user's `.npmrc` (`~/.npmrc`, or the file named by `NPM_CONFIG_USERCONFIG`, which is what `actions/setup-node` sets)
4. `https://registry.npmjs.org`

Scoped registries (`@myorg:registry=https://npm.example.com/`) take precedence for packages in that scope. Credentials are read from the same files: `//npm.example.com/:_authToken=...` is sent as a bearer token and `//npm.example.com/:_auth=...` as basic credentials, matched against the longest path prefix of the registry URL, as npm does. A user name and password in the registry URL itself (`https://user:password@npm.example.com/`) are sent to that registry as basic credentials.

`${VAR}` is expanded from the environment in the user's `.npmrc` only, as pnpm does. `${VAR:-default}` and `${VAR-default}` fall back to the default, and a variable that isn't set and has none is empty. The project's `.npmrc` comes with the repository, so a variable there could send your secrets to a host it names: a registry URL with one is an error, and credentials with one are ignored with a warning. Set those in the user's `.npmrc`.

## Known limitations

- Skips values using non-semver protocols (`catalog:`, `workspace:`, `file:`, `link:`, `portal:`, `npm:`, `github:`, `git`-prefixed, `http:` / `https:`) and dist-tags other than `latest`.
- Skips entries whose target is declared with such a value in any workspace `package.json` or by a parent package (e.g. `"lodash": "catalog:"`), reported as `[SKIP] (constrained by catalog: spec)`. That spec does constrain the target, but its range isn't visible to the tool, so no verdict is computed rather than treating the entry as unused.
- Skips entries whose target is a dependency of a package installed from git, a tarball or a directory, or one that `packageExtensions` or a `.pnpmfile` added to a package, reported as `[SKIP] (constrained by foo, range unknown)`. The registry doesn't have the range such a package asks for, and the lockfile records only which version it got. The same goes for a package that the registry doesn't know (HTTP 404), as it answers for a private package without access, or whose installed version it no longer has.
- Skips nested-key overrides like `"parent>child": "1.2.3"`, including npm's object form `"parent": { "child": "1.2.3" }` (reported as `parent>child`). Only flat `name &rarr; spec` mappings are evaluated.
- Skips keys that name no one package: pnpm's kinds of dependency (`"ms:prod"`) and patterns (`"minimat*"`). What they override isn't worked out, so they are left for human review rather than reported as unused.
- Skips versioned keys whose selector isn't a parseable semver range (e.g., `"foo@latest": ">=1.0.0"`). pnpm itself falls back to literal-string matching for such selectors, so they're rarely effective; verdict is left for human review.
- Each override entry is evaluated independently. When multiple entries target the same package (e.g., several `lodash@...` rows from cumulative `pnpm audit --fix` runs), the tool won't propose consolidating them into a single stronger entry — it only marks each one prunable when its own selector/spec combination is a no-op against the natural resolution.
- `minimumReleaseAge` is read from the workspace file only; the global `config.yaml` and `pnpm config` environment variables are not consulted. `minimumReleaseAgeStrict` is not modelled: an override whose floor no mature version satisfies is judged against the newest version, as a non-strict install would resolve it.
- Only `registry`, `@scope:registry`, `_authToken`, and `_auth` are read from `.npmrc`. Proxy and TLS settings (`https-proxy`, `cafile`, `strict-ssl`) are not; use Node's own environment (`NODE_EXTRA_CA_CERTS`, `NODE_USE_ENV_PROXY`) for those.
- A fetch failure other than HTTP 404 (network error, timeout, non-404 status, malformed metadata) marks the entry `[ERROR] (fetch failed: <package>)` instead of judging it, so a flaky connection can't make an override look unused. Network errors, timeouts, 5xx, and 429 are retried twice first, with each attempt allowed 30 seconds.

## License

MIT
