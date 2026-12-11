import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import { buildEveProjectSnapshot, type EveProjectSnapshotOptions } from "../src/eve-packaging.js";
import { runEdenCli } from "../src/index.js";
import { revalidateEveRuntimeCandidate } from "../src/eve-runtime-image.js";
import { DOCKER_SANDBOX_CANARY_METADATA } from "../src/eve-docker-sandbox-canary.js";
import { writeCanaryMetadata } from "./eve-docker-sandbox-canary-fixture.js";

const PACKAGE = "@moinulmoin/eden-sandbox-docker";
const VERSION = "0.17.1";
const POLICY = { target: "docker", dockerProviderVersion: VERSION } as const;
const SOURCE = `import { defineSandbox } from "eve/sandbox";
import { EdenDockerSandbox } from "${PACKAGE}";
export const environment = EdenDockerSandbox.environment({ egress: "registries" });
export default defineSandbox(() => environment.open());
`;
const TEMPLATE_KEY = "a".repeat(64);
const TEMPLATE = `.eve/sandbox-cache/eden-docker/templates/${TEMPLATE_KEY}`;
const ARTIFACT = ".output/.eve/compile/sandbox-prepared-artifacts.json";
const MANIFEST = ".output/.eve/compile/compiled-agent-manifest.json";
const INTEGRITY = `sha512-${Buffer.alloc(64).toString("base64")}`;
const roots: string[] = [];
const beforeStat = vi.hoisted(() => new Map<string, () => Promise<void>>());

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    lstat: new Proxy(fs.lstat, {
      async apply(stat, receiver, args) {
        const fault = beforeStat.get(String(args[0]));
        beforeStat.delete(String(args[0]));
        await fault?.();
        return Reflect.apply(stat, receiver, args);
      },
    }),
  };
});

afterEach(async () => {
  beforeStat.clear();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-docker-sandbox-")));
  roots.push(root);
  const projectRoot = join(root, "project");
  await mkdir(join(projectRoot, "agent"), { recursive: true });
  const dependencies = { eve: "1.7.0", "@workflow/world-postgres": "5.5.2", [PACKAGE]: VERSION };
  await writeFile(join(projectRoot, "package.json"), JSON.stringify({
    name: "eden-docker-sandbox-fixture", dependencies,
  }));
  await writeFile(join(projectRoot, "package-lock.json"), JSON.stringify({
    lockfileVersion: 3, packages: {
      "": { dependencies },
      [`node_modules/${PACKAGE}`]: {
        version: VERSION, resolved: `https://registry.npmjs.org/${PACKAGE}/-/eden-sandbox-docker-${VERSION}.tgz`,
        integrity: INTEGRITY,
      },
    },
  }));
  await writeFile(join(projectRoot, "agent/sandbox.ts"), SOURCE);
  return { projectRoot, artifactRoot: join(root, "generation") };
}

async function usePnpm(root: string, resolution: string) {
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  await put(root, "package.json", { ...manifest, packageManager: "pnpm@11.21.0" });
  await rm(join(root, "package-lock.json"));
  await writeFile(join(root, "pnpm-lock.yaml"), `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      '${PACKAGE}':
        specifier: ${VERSION}
        version: ${VERSION}(eve@1.7.0)

packages:

  '${PACKAGE}@${VERSION}':
    resolution: {${resolution}}

snapshots:

  '${PACKAGE}@${VERSION}(eve@1.7.0)':
    dependencies:
      eve: 1.7.0
`);
}

const seed = (root: string, path: string, text: string) => ({
  root, path, size: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex"),
  data: Buffer.from(text).toString("base64"),
});
const descriptor = () => ({
  provider: "eden-docker", version: 1, templateKey: TEMPLATE_KEY, egress: "registries",
  seeds: [seed("skills", "notes/SKILL.md", "Review notes"), seed("workspace", "hello.txt", "hello\n")],
});
const prepared = (artifact = descriptor()) => ({
  kind: "eve-sandbox-prepared-artifacts", version: 2, entries: [{ nodeId: "__root__", providerName: "eden-docker", artifact }],
});
const child = (sandbox: object, parentNodeId = "__root__") => ({ nodeId: "child", parentNodeId, agent: { sandbox } });

async function put(root: string, path: string, value: unknown) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), JSON.stringify(value));
}

async function compiled(snapshotRoot: string, subagents = [child({ inheritsParent: true })]) {
  const source = await readFile(join(snapshotRoot, "agent/sandbox.ts"));
  await put(snapshotRoot, MANIFEST, {
    appRoot: "/app", version: 57,
    config: { experimental: { workflow: { world: "@workflow/world-postgres" } } },
    bindings: { "sandbox.ts": { backing: { kind: "filesystem", sourcePath: "/app/agent/sandbox.ts" } } },
    sandbox: {
      providerName: "eden-docker", environmentExportName: "environment", sourceId: "sandbox.ts",
      revisionHash: createHash("sha256").update("sandbox-source\0").update(source).digest("hex"),
    },
    subagents,
  });
}

function builder(change?: (root: string) => Promise<void>): EveProjectSnapshotOptions["builder"] {
  return { build: vi.fn(async ({ snapshotRoot }) => {
    for (const [name, version] of [[PACKAGE, VERSION], ["@workflow/world-postgres", "5.5.2"], ["eve", "1.7.0"]]) {
      await put(snapshotRoot, `node_modules/${name}/package.json`, { name, version, ...(name === "eve" ? { bin: "bin/eve.js" } : {}) });
    }
    await mkdir(join(snapshotRoot, "node_modules/eve/bin"), { recursive: true });
    await writeFile(join(snapshotRoot, "node_modules/eve/bin/eve.js"), "#!/usr/bin/env node\n", { mode: 0o755 });
    await mkdir(join(snapshotRoot, "node_modules/.bin"));
    await symlink("../eve/bin/eve.js", join(snapshotRoot, "node_modules/.bin/eve"));
    await mkdir(join(snapshotRoot, ".output/server"), { recursive: true });
    await writeFile(join(snapshotRoot, ".output/server/index.mjs"), "export default {};\n");
    await compiled(snapshotRoot);
    await put(snapshotRoot, ARTIFACT, prepared());
    await put(snapshotRoot, `${TEMPLATE}/descriptor.json`, descriptor());
    await change?.(snapshotRoot);
    return {};
  }) };
}

describe("Eve Docker Linux sandbox packaging", () => {
  test.each(["npm", "pnpm"] as const)("admits exact build evidence on Docker with %s", async (manager) => {
    const project = await setup();
    if (manager === "pnpm") await usePnpm(project.projectRoot, `integrity: ${INTEGRITY}`);
    const result = await buildEveProjectSnapshot({ ...project, builder: builder(), sandboxPolicy: POLICY });
    expect(result).toMatchObject({ deployable: true, candidate: {
      eveVersion: "1.7.0",
      dockerSandbox: { provider: "eden-docker", protocol: 1, egress: "registries", templateKeys: [TEMPLATE_KEY] },
      sandboxCache: { present: true, root: ".eve/sandbox-cache", fileCount: 1 },
    } });
    const captured = await readFile(join(result.candidate!.snapshotRoot, TEMPLATE, "descriptor.json"), "utf8");
    expect(JSON.parse(captured)).toEqual(descriptor());
  });

  test("counts a materialized canary descriptor once and carries its exact bytes into runtime validation", async () => {
    const result = await buildEveProjectSnapshot({
      ...await setup(), sandboxPolicy: POLICY,
      builder: builder(async (root) => { await writeCanaryMetadata(root, { providerVersion: VERSION, egress: "registries" }); }),
    });
    expect(result).toMatchObject({ deployable: true, candidate: { dockerSandbox: { canary: { metadata: { nodeId: "__root__" } } } } });
    const candidate = result.candidate!;
    const bytes = await readFile(join(candidate.snapshotRoot, TEMPLATE, "descriptor.json"));
    const files = [{
      relativePath: `${TEMPLATE}/descriptor.json`, sha256: createHash("sha256").update(bytes).digest("hex"), byteLength: bytes.length,
    }];
    expect(candidate.sandboxCache).toEqual({
      present: true, root: ".eve/sandbox-cache", fileCount: 1, totalBytes: bytes.length,
      outputDigest: createHash("sha256").update(`${JSON.stringify(files)}\n`).digest("hex"),
    });
    await expect(revalidateEveRuntimeCandidate(candidate)).resolves.toMatchObject({
      sandboxTemplate: { root: "/workspace/.eve/sandbox-cache" },
    });
  });

  test.each(["size", "digest"] as const)("refuses a descriptor whose %s changes between template and canary capture", async (change) => {
    const result = await buildEveProjectSnapshot({
      ...await setup(), sandboxPolicy: POLICY,
      builder: builder(async (root) => {
        await writeCanaryMetadata(root, { providerVersion: VERSION, egress: "registries" });
        beforeStat.set(join(root, DOCKER_SANDBOX_CANARY_METADATA), async () => {
          const path = join(root, TEMPLATE, "descriptor.json");
          const bytes = await readFile(path, "utf8");
          await writeFile(path, change === "size" ? `${bytes}\n` : bytes.replace('"provider":"eden-docker","version":1', '"version":1,"provider":"eden-docker"'));
          await writeCanaryMetadata(root, { providerVersion: VERSION, egress: "registries" });
        });
      }),
    });
    expect(result).toMatchObject({
      deployable: false, candidate: null, returnCode: "EVE_DOCKER_SANDBOX_POLICY",
      error: { remediation: expect.stringContaining("rerun the internal Docker snapshot build") },
    });
  });

  test.each([undefined, { target: "docker" }, { ...POLICY, target: "cloudflare" }] as const)(
    "refuses the provider before build without the internal Docker opt-in (%j)",
    async (sandboxPolicy) => {
      const build = builder();
      const result = await buildEveProjectSnapshot({
        ...await setup(), builder: build, ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
      });
      expect(result).toMatchObject({
        deployable: false, candidate: null, returnCode: "EVE_SANDBOX_PROVIDER",
        error: { remediation: expect.stringContaining("install just-bash") },
      });
      expect(build.build).not.toHaveBeenCalled();
    },
  );

  test("public Cloudflare preflight returns exactly one JSON refusal and does not build", async () => {
    const { projectRoot } = await setup();
    const lines: string[] = [];
    const build = builder();
    const code = await runEdenCli(["preflight", "--target", "cloudflare", "--project", projectRoot, "--json"], {
      cfVersion: "1.0.0-rc.9",
      stdout: (line) => lines.push(line),
      stderr: () => undefined,
      eveControlPlane: {
        builder: build,
        cloudflareRead: async () => ({
          accountAccess: "available", containerAccess: "available", target: { state: "absent" },
        }),
      },
    });
    expect(code).not.toBe(0);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      ok: false, candidate: null, checks: expect.arrayContaining([
        expect.objectContaining({ id: "EVE_SANDBOX_PROVIDER", remediation: expect.stringContaining("install just-bash") }),
      ]),
    });
    expect(build.build).not.toHaveBeenCalled();
  });

  test.each([
    ["authored prepare", async (root: string) =>
      writeFile(join(root, "agent/sandbox.ts"), SOURCE.replace('egress: "registries"', "prepare() {}"))],
    ["nonliteral egress", async (root: string) =>
      writeFile(join(root, "agent/sandbox.ts"), SOURCE.replace('"registries"', "policy"))],
    ["Dockerfile", async (root: string) => writeFile(join(root, "Dockerfile"), "FROM scratch\n")],
    ["wrong provider pin", async (root: string) => {
      const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
      manifest.dependencies[PACKAGE] = `^${VERSION}`;
      await put(root, "package.json", manifest);
    }],
    ["wrong lock resolution", async (root: string) => {
      const lock = JSON.parse(await readFile(join(root, "package-lock.json"), "utf8"));
      lock.packages[`node_modules/${PACKAGE}`].version = "0.17.0";
      await put(root, "package-lock.json", lock);
    }],
    ["tarball override in pnpm lock", (root: string) =>
      usePnpm(root, `integrity: ${INTEGRITY}, tarball: https://example.invalid/provider.tgz`)],
  ] as const)("refuses %s before running the builder", async (_label, change) => {
    const project = await setup();
    await change(project.projectRoot);
    const build = builder();
    const result = await buildEveProjectSnapshot({ ...project, builder: build, sandboxPolicy: POLICY });
    expect(result).toMatchObject({
      deployable: false, candidate: null, returnCode: "EVE_DOCKER_SANDBOX_POLICY",
      error: { remediation: expect.stringContaining("rerun the internal Docker snapshot build") },
    });
    expect(build.build).not.toHaveBeenCalled();
  });

  test.each([
    ["mixed default child", (root: string) => compiled(root, [child({ providerName: "default" })])],
    ["mixed JustBash child", (root: string) => compiled(root, [child({ providerName: "just-bash" })])],
    ["invalid inherited child", (root: string) => compiled(root, [child({ inheritsParent: true }, "child")])],
    ["wrong installed Eve", (root: string) => put(root, "node_modules/eve/package.json", { name: "eve", version: "0.91.0", bin: "bin/eve.js" })],
    ["wrong installed World", (root: string) => put(root, "node_modules/@workflow/world-postgres/package.json", { name: "@workflow/world-postgres", version: "5.5.1" })],
    ["wrong installed provider", (root: string) => put(root, `node_modules/${PACKAGE}/package.json`, { name: PACKAGE, version: "0.17.0" })],
    ["missing prepared artifact", (root: string) => rm(join(root, ARTIFACT))],
    ["wrong prepared owner", (root: string) => put(root, ARTIFACT, { ...prepared(), entries: [{ ...prepared().entries[0], nodeId: "child" }] })],
    ["wrong prepared egress", (root: string) => put(root, ARTIFACT, prepared({ ...descriptor(), egress: "none" }))],
    ["missing descriptor", (root: string) => rm(join(root, TEMPLATE, "descriptor.json"))],
    ["altered cached seed", (root: string) => put(root, `${TEMPLATE}/descriptor.json`, { ...descriptor(), seeds: [seed("workspace", "hello.txt", "changed\n")] })],
    ["wrong seed hash", (root: string) => put(root, ARTIFACT, prepared({ ...descriptor(), seeds: [{ ...seed("workspace", "hello.txt", "hello\n"), sha256: "f".repeat(64) }] }))],
    ["workspace path traversal", (root: string) => put(root, ARTIFACT, prepared({ ...descriptor(), seeds: [seed("workspace", "../bad", "oops")] }))],
    ["seed used as a directory", (root: string) => put(root, ARTIFACT, prepared({ ...descriptor(), seeds: [seed("workspace", "a", "a"), seed("workspace", "a/b", "b")] }))],
    ["extra provider", (root: string) => mkdir(join(root, ".eve/sandbox-cache/just-bash"))],
    ["extra empty directory", (root: string) => mkdir(join(root, TEMPLATE, "extra"))],
    ["symlinked descriptor", async (root: string) => {
      await rm(join(root, TEMPLATE, "descriptor.json"));
      await symlink(join(root, ARTIFACT), join(root, TEMPLATE, "descriptor.json"));
    }],
    ["hard-linked descriptor", (root: string) => link(join(root, TEMPLATE, "descriptor.json"), join(root, ".output/extra"))],
    ["special descriptor", async (root: string) => {
      await rm(join(root, TEMPLATE, "descriptor.json"));
      execFileSync("mkfifo", [join(root, TEMPLATE, "descriptor.json")]);
    }],
  ] as const)("refuses %s in the build product", async (_label, change) => {
    const result = await buildEveProjectSnapshot({
      ...await setup(), builder: builder(change), sandboxPolicy: POLICY,
    });
    expect(result).toMatchObject({
      deployable: false, candidate: null, returnCode: "EVE_DOCKER_SANDBOX_POLICY",
      error: { remediation: expect.stringContaining("rerun the internal Docker snapshot build") },
    });
  });
});
