import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

let buildDir: string;
let projectDir: string;
let cliPath: string;

beforeAll(async () => {
  buildDir = await mkdtemp(join(tmpdir(), "pnpm-override-prune-build-"));
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, "../src/cli.ts")],
    target: "node",
    outdir: buildDir,
    naming: "cli.mjs",
  });
  if (!result.success) {
    throw new AggregateError(result.logs, "Failed to build the CLI");
  }
  cliPath = join(buildDir, "cli.mjs");
});

afterAll(async () => {
  await rm(buildDir, { recursive: true, force: true });
});

beforeEach(async () => {
  projectDir = await mkdtemp(join(tmpdir(), "pnpm-override-prune-cli-"));
  await writeFile(join(projectDir, "package.json"), "{}");
  await writeFile(
    join(projectDir, "pnpm-lock.yaml"),
    "lockfileVersion: '9.0'\nimporters: {}\n",
  );
});

afterEach(async () => {
  await rm(projectDir, { recursive: true, force: true });
});

async function runCli(
  args = [join(projectDir, "package.json")],
  { slow = false, env = {} } = {},
) {
  const node = Bun.which("node");
  if (node === null) {
    throw new Error("CLI integration tests require Node.js on PATH");
  }
  const userconfig = join(projectDir, "user.npmrc");
  const child = Bun.spawn([node, cliPath, ...args], {
    cwd: projectDir,
    env: {
      ...process.env,
      ...env,
      NPM_CONFIG_USERCONFIG: userconfig,
      npm_config_userconfig: userconfig,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = new Response(child.stderr).text();
  if (slow) {
    // Leave enough output pending to exercise the Node pipe's backpressure.
    await sleep(100);
  }
  const stdout = await new Response(child.stdout).text();
  return { code: await child.exited, stdout, stderr: await stderr };
}

describe("CLI without the network", () => {
  it("finishes writing every result before exiting with a slow pipe", async () => {
    const count = 20_000;
    await writeFile(
      join(projectDir, "package.json"),
      JSON.stringify({
        overrides: Object.fromEntries(
          Array.from({ length: count }, (_, i) => [`pkg-${i}`, "workspace:*"]),
        ),
      }),
    );
    const result = await runCli(undefined, { slow: true });
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout.match(/^\[SKIP\]/gm)).toHaveLength(count);
    expect(result.stdout).toEndWith("No prunable entries found.\n");
  });

  it.each(["--help", "--version"])(
    "prints %s without starting an audit",
    async (flag) => {
      await rm(join(projectDir, "package.json"));
      const result = await runCli([flag]);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("pnpm-override-prune");
      expect(result.stderr).toBe("");
    },
  );
});

/** A registry that knows some packages, and notes what each request brings. */
function serveRegistry(answers: Readonly<Record<string, unknown>>) {
  const requests: (readonly [path: string, authorization: string | null])[] =
    [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const path = decodeURIComponent(new URL(request.url).pathname);
      requests.push([path, request.headers.get("authorization")]);
      const answer = answers[path];
      return typeof answer === "string"
        ? Response.redirect(answer)
        : Response.json(answer ?? {}, {
            status: answer === undefined ? 404 : 200,
          });
    },
  });
  return { requests, server, host: `127.0.0.1:${server.port}` };
}

const PACKUMENT = {
  "dist-tags": { latest: "1.2.0" },
  versions: { "1.0.0": {}, "1.2.0": {} },
};

// What a mistake in the wiring could do that no table would show.
describe("CLI with registries of its own", () => {
  it("sends a token to the registry it is for and to no other", async () => {
    const open = serveRegistry({ "/a": PACKUMENT, "/moved": PACKUMENT });
    const own = serveRegistry({
      "/@s/b": PACKUMENT,
      "/@s/c": `http://${open.host}/moved`,
    });
    try {
      await writeFile(
        join(projectDir, ".npmrc"),
        `registry=http://${open.host}/\n@s:registry=http://${own.host}/\n`,
      );
      await writeFile(
        join(projectDir, "user.npmrc"),
        `//${own.host}/:_authToken=\${SECRET}\n`,
      );
      await writeFile(
        join(projectDir, "package.json"),
        JSON.stringify({
          dependencies: { a: "^1.0.0", "@s/b": "^1.0.0", "@s/c": "^1.0.0" },
          overrides: { a: ">=1.1.0", "@s/b": ">=1.1.0", "@s/c": ">=1.1.0" },
        }),
      );
      await writeFile(
        join(projectDir, "pnpm-lock.yaml"),
        "lockfileVersion: '9.0'\nimporters:\n  .: {}\n",
      );
      const result = await runCli(undefined, { env: { SECRET: "s3cret" } });
      expect(result).toEqual({
        code: 1,
        stdout: `=== package.json:overrides (3 entries) ===
Note: Only aube reads this location.
[PRUNE] a >=1.1.0     1.2.0
[PRUNE] @s/b >=1.1.0  1.2.0
[PRUNE] @s/c >=1.1.0  1.2.0

Run with --fix to prune entries marked [PRUNE].
`,
        stderr: "",
      });
      // The full form is asked for too, as nothing tells the age of a version.
      expect(own.requests.toSorted()).toEqual([
        ["/@s/b", "Bearer s3cret"],
        ["/@s/b", "Bearer s3cret"],
        ["/@s/c", "Bearer s3cret"],
        ["/@s/c", "Bearer s3cret"],
      ]);
      expect(open.requests.toSorted()).toEqual([
        ["/a", null],
        ["/a", null],
        ["/moved", null],
        ["/moved", null],
      ]);
    } finally {
      await open.server.stop(true);
      await own.server.stop(true);
    }
  });

  it("writes no file when one of them would lose what it holds", async () => {
    const packageJson = '{"overrides":{"a":"1.0.0"}}';
    // A comment in Latin-1, which is no UTF-8.
    const workspace = Buffer.from(
      "# caf\xe9\noverrides:\n  a: '1.0.0'\n",
      "latin1",
    );
    const { server, host } = serveRegistry({ "/a": PACKUMENT });
    try {
      await writeFile(join(projectDir, ".npmrc"), `registry=http://${host}/\n`);
      await writeFile(join(projectDir, "package.json"), packageJson);
      await writeFile(join(projectDir, "pnpm-workspace.yaml"), workspace);
      const path = join(projectDir, "package.json");
      const result = await runCli([path, "--fix"]);
      expect(result.code).toBe(2);
      expect(result.stderr).toBe(
        `error: cannot write ${join(projectDir, "pnpm-workspace.yaml")}: it has changed since it was read, or is not UTF-8 text\n`,
      );
      expect(await readFile(path, "utf8")).toBe(packageJson);
      expect(await readFile(join(projectDir, "pnpm-workspace.yaml"))).toEqual(
        workspace,
      );
    } finally {
      await server.stop(true);
    }
  });
});

// Everything here is real: the bundled CLI, the files, and the npm registry.
// The parents are pinned and none of these packages has changed what the
// verdicts rest on since 2023. The CLI tries a request again by itself, so a
// failure means either that registry.npmjs.org stayed out of reach (an [ERROR]
// line in the output) or that the CLI no longer works against it.
describe("CLI with the npm registry", () => {
  it("prunes the override that is no longer needed and keeps the other", async () => {
    await writeFile(
      join(projectDir, "package.json"),
      JSON.stringify({
        dependencies: { mkdirp: "0.5.6", string_decoder: "1.1.1" },
      }),
    );
    // mkdirp asks for minimist ^1.2.6, which resolves to 1.2.8 by itself.
    // string_decoder asks for safe-buffer ~5.1.0, which stops at 5.1.2.
    await writeFile(
      join(projectDir, "pnpm-workspace.yaml"),
      `# Settings of the app.
packages:
  - "."

overrides:
  # Prototype pollution in minimist.
  minimist: ">=1.2.6"
  # string_decoder still asks for ~5.1.0.
  safe-buffer: ">=5.2.0" # drop with string_decoder

# Wait a day for new versions.
minimumReleaseAge: 1440
`,
    );
    // What pnpm 12 writes for this project.
    await writeFile(
      join(projectDir, "pnpm-lock.yaml"),
      `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

overrides:
  minimist: '>=1.2.6'
  safe-buffer: '>=5.2.0'

importers:

  .:
    dependencies:
      mkdirp:
        specifier: 0.5.6
        version: 0.5.6
      string_decoder:
        specifier: 1.1.1
        version: 1.1.1

packages:

  minimist@1.2.8:
    resolution: {integrity: sha512-2yyAR8qBkN3YuheJanUpWC5U3bb5osDywNB8RzDVlDwDHbocAJveqqj1u8+SVD7jkWT4yvsHCpWqqWqAxb0zCA==}

  mkdirp@0.5.6:
    resolution: {integrity: sha512-FP+p8RB8OWpF3YZBCrP5gtADmtXApB5AMLn+vdyA+PyxCjrCs00mjyUozssO33cwDeT3wNGdLxJ5M//YqtHAJw==}
    hasBin: true

  safe-buffer@5.2.1:
    resolution: {integrity: sha512-rp3So07KcdmmKbGvgaNxQSJr7bGVSVk5S9Eq1F+ppbRo70+YeaDxkw5Dd8NPN+GD6bjnYm2VuPuCXmpuYvmCXQ==}

  string_decoder@1.1.1:
    resolution: {integrity: sha512-n/ShnvDi6FHbbVfviro+WojiFzv+s8MPMHBczVePfUpDJLwoLT0ht1l4YwBCbi8pJAveEEdnkHyPyTP/mzRfwg==}

snapshots:

  minimist@1.2.8: {}

  mkdirp@0.5.6:
    dependencies:
      minimist: 1.2.8

  safe-buffer@5.2.1: {}

  string_decoder@1.1.1:
    dependencies:
      safe-buffer: 5.2.1
`,
    );

    const path = join(projectDir, "package.json");
    expect(await runCli([path, "--fix"])).toEqual({
      code: 0,
      stdout: `=== pnpm-workspace.yaml (2 entries) ===
[PRUNE] minimist >=1.2.6     1.2.8
[KEEP]  safe-buffer >=5.2.0  5.1.2

Pruned 1 entry.
`,
      stderr: "",
    });
    expect(
      await readFile(join(projectDir, "pnpm-workspace.yaml"), "utf8"),
    ).toBe(`# Settings of the app.
packages:
  - "."

overrides:
  # string_decoder still asks for ~5.1.0.
  safe-buffer: ">=5.2.0" # drop with string_decoder

# Wait a day for new versions.
minimumReleaseAge: 1440
`);
  }, 60_000);
});
