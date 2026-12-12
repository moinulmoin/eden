import {
  createHash,
} from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import {
  tmpdir,
} from "node:os";
import {
  dirname,
  join,
} from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import {
  buildEveRuntimeImage,
  discardEveRuntimeImage,
  revalidateEveRuntimeCandidate,
  validateEveHostRequirements,
  type EveRuntimeImageRequest,
} from "../src/eve-runtime-image.js";
import type { EveRuntimeInjection } from "../src/eve-runtime-config.js";
import { writeCanaryMetadata } from "./eve-docker-sandbox-canary-fixture.js";

const roots: string[] = [];

async function createRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

const SANDBOX_TEMPLATE_KEY = "7bc778099a3b436ce4ad98ba";

async function writeCandidate(
  root: string,
  extraOutputFiles: Record<string, string> = {},
  options: { readonly sandboxCache?: boolean } = {},
): Promise<EveRuntimeImageRequest["candidate"]> {
  const generationRoot = join(root, "generation");
  const snapshotRoot = join(generationRoot, "container", "snapshot");
  await mkdir(join(snapshotRoot, ".output/server"), { recursive: true });
  await mkdir(join(snapshotRoot, "node_modules/eve/bin"), { recursive: true });
  await writeFile(
    join(snapshotRoot, ".output/server/index.mjs"),
    "export default {};\n",
    "utf8",
  );
  await writeFile(
    join(snapshotRoot, "node_modules/eve/package.json"),
    JSON.stringify({ name: "eve", version: "0.91.0", bin: "bin/eve.js" }),
    "utf8",
  );
  await writeFile(
    join(snapshotRoot, "node_modules/eve/bin/eve.js"),
    "#!/usr/bin/env node\n",
    { encoding: "utf8", mode: 0o755 },
  );
  await chmod(join(snapshotRoot, "node_modules/eve/bin/eve.js"), 0o755);
  await mkdir(join(snapshotRoot, "node_modules/.bin"), { recursive: true });
  await writeFile(
    join(snapshotRoot, "node_modules/.bin/eve"),
    "#!/usr/bin/env node\n",
    { encoding: "utf8", mode: 0o755 },
  );
  await mkdir(join(snapshotRoot, "agent/tools"), { recursive: true });
  await writeFile(
    join(snapshotRoot, "agent/agent.ts"),
    "export default {};\n",
    "utf8",
  );
  await writeFile(
    join(snapshotRoot, "package.json"),
    JSON.stringify({ name: "eve-fixture", private: true }),
    "utf8",
  );
  for (const [relativePath, contents] of Object.entries(extraOutputFiles)) {
    const outputPath = join(snapshotRoot, ".output", relativePath);
    await mkdir(dirname(outputPath), { recursive: true });
    await writeFile(outputPath, contents, "utf8");
  }

  let sandboxCache: EveRuntimeImageRequest["candidate"]["sandboxCache"] = null;
  if (options.sandboxCache !== false) {
    const templateRoot = join(
      snapshotRoot,
      ".eve/sandbox-cache/just-bash/templates",
      SANDBOX_TEMPLATE_KEY,
    );
    await mkdir(join(templateRoot, "fs/workspace"), { recursive: true });
    const metadata =
      `${JSON.stringify({ templateKey: SANDBOX_TEMPLATE_KEY })}\n`;
    await writeFile(join(templateRoot, "metadata.json"), metadata, "utf8");
    await mkdir(dirname(join(snapshotRoot, ".output/.eve/compile/x")), {
      recursive: true,
    });
    await writeFile(
      join(
        snapshotRoot,
        ".output/.eve/compile/sandbox-prepared-artifacts.json",
      ),
      `${JSON.stringify({
        entries: [
          {
            artifact: {
              templateRootPath: `/workspace/.eve/sandbox-cache/just-bash/templates/${SANDBOX_TEMPLATE_KEY}`,
            },
            nodeId: "__root__",
            providerName: "just-bash",
          },
        ],
        kind: "eve-sandbox-prepared-artifacts",
        version: 2,
      })}\n`,
      "utf8",
    );
    const sandboxFiles: Array<{
      readonly relativePath: string;
      readonly sha256: string;
      readonly byteLength: number;
    }> = [];
    let sandboxTotalBytes = 0;
    const collectSandbox = async (
      directory: string,
      relativeDirectory: string,
    ): Promise<void> => {
      const entries = await readdir(directory, { withFileTypes: true });
      entries.sort((left, right) => left.name.localeCompare(right.name));
      for (const entry of entries) {
        const entryPath = join(directory, entry.name);
        const relativePath = relativeDirectory.length === 0
          ? entry.name
          : `${relativeDirectory}/${entry.name}`;
        if (entry.isDirectory()) {
          await collectSandbox(entryPath, relativePath);
          continue;
        }
        if (!entry.isFile()) continue;
        const bytes = await readFile(entryPath);
        sandboxTotalBytes += bytes.byteLength;
        sandboxFiles.push({
          relativePath: `.eve/sandbox-cache/${relativePath}`,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          byteLength: bytes.byteLength,
        });
      }
    };
    await collectSandbox(join(snapshotRoot, ".eve/sandbox-cache"), "");
    sandboxCache = {
      present: true,
      root: ".eve/sandbox-cache",
      outputDigest: createHash("sha256")
        .update(JSON.stringify(sandboxFiles) + "\n")
        .digest("hex"),
      fileCount: sandboxFiles.length,
      totalBytes: sandboxTotalBytes,
    };
  }


  const outputFiles: Array<{
    readonly relativePath: string;
    readonly sha256: string;
    readonly byteLength: number;
  }> = [];
  const collectOutput = async (directory: string, relativeDirectory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const entryPath = join(directory, entry.name);
      const relativePath = relativeDirectory.length === 0
        ? entry.name
        : `${relativeDirectory}/${entry.name}`;
      if (entry.isDirectory()) {
        await collectOutput(entryPath, relativePath);
        continue;
      }
      if (!entry.isFile()) continue;
      const bytes = await readFile(entryPath);
      outputFiles.push({
        relativePath: `.output/${relativePath}`,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        byteLength: bytes.byteLength,
      });
    }
  };
  await collectOutput(join(snapshotRoot, ".output"), "");
  const entrypoint = await readFile(
    join(snapshotRoot, ".output/server/index.mjs"),
  );
  const outputSha256 = createHash("sha256").update(entrypoint).digest("hex");
  const outputDigest = createHash("sha256")
    .update(JSON.stringify(outputFiles) + "\n")
    .digest("hex");
  return {
    generationId: "generation-one",
    generationRoot,
    snapshotRoot,
    inputManifestPath: join(generationRoot, "input-manifest.json"),
    packageManager: "pnpm",
    packageManagerVersion: "11.21.0",
    installCommand: ["corepack", "pnpm", "install", "--frozen-lockfile"],
    buildCommand: ["./node_modules/.bin/eve", "build"],
    eveExecutable: "node_modules/.bin/eve",
    eveVersion: "0.91.0",
    packageJsonSha256: "a".repeat(64),
    lockfileSha256: "b".repeat(64),
    sourceDigest: "c".repeat(64),
    snapshotDigest: "d".repeat(64),
    generatedOutput: {
      entrypointPath: ".output/server/index.mjs",
      sha256: outputSha256,
      regularFile: true,
      symlinkEscape: false,
      outputDigest,
      fileCount: outputFiles.length,
    },
    sandboxCache,
    runtimeVariableNames: [],
  };
}

async function writeFakeDocker(root: string, options: {
  readonly imageId?: string;
  readonly suppressImageIdentity?: boolean;
  readonly healthReady?: boolean;
  readonly captureContextFile?: string;
  readonly containerId?: string;
  readonly changeContextFile?: string;
} = {}): Promise<{ readonly command: string; readonly log: string }> {
  const command = join(root, "fake-docker.cjs");
  const log = join(root, "docker-args.jsonl");
  const imageId = options.imageId ?? `sha256:${"1".repeat(64)}`;
  await writeFile(
    command,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const log = ${JSON.stringify(log)};
fs.appendFileSync(log, JSON.stringify(args) + "\\n");
const imageId = ${JSON.stringify(imageId)};
const containerId = ${JSON.stringify(options.containerId ?? "boot-container-1")};
const suppressImageIdentity = ${JSON.stringify(options.suppressImageIdentity ?? false)};
const removedImage = ${JSON.stringify(`${log}.image-removed`)};
const removedContainer = ${JSON.stringify(`${log}.container-removed`)};
if (args[0] === "version") {
  process.stdout.write("29.4.0\\n");
} else if (args[0] === "build") {
  const iidfile = args[args.indexOf("--iidfile") + 1];
  const captureContextFile = ${JSON.stringify(options.captureContextFile ?? null)};
  if (captureContextFile !== null) {
    fs.copyFileSync(path.join(args.at(-1), captureContextFile), log + ".context-file");
  }
  const changeContextFile = ${JSON.stringify(options.changeContextFile ?? null)};
  if (changeContextFile !== null) fs.appendFileSync(path.join(args.at(-1), changeContextFile), "\\n");
  if (!suppressImageIdentity && iidfile !== undefined) {
    fs.writeFileSync(iidfile, imageId + "\\n");
  }
} else if (args[0] === "image" && args[1] === "inspect") {
  if (fs.existsSync(removedImage)) {
    process.stderr.write("No such object: image\\n");
    process.exitCode = 1;
  }
  else {
    const format = args[args.indexOf("--format") + 1] ?? "";
    if (format.includes(".Config.Entrypoint")) {
      process.stdout.write(JSON.stringify(["./node_modules/.bin/eve", "start", "--host", "0.0.0.0", "--port", "8080"]) + "\\n");
    } else if (format.includes(".Config.WorkingDir")) {
      process.stdout.write("/workspace\\n");
    } else if (format.includes(".Config.Env")) {
      process.stdout.write(JSON.stringify(["HOST=0.0.0.0", "NITRO_HOST=0.0.0.0", "PORT=8080", "NITRO_PORT=8080", "NODE_ENV=production"]) + "\\n");
    } else if (format.includes("eden.eve.generation")) {
      process.stdout.write(imageId + " generation-one\\n");
    } else {
      process.stdout.write(imageId + " linux amd64\\n");
    }
  }
} else if (args[0] === "image" && args[1] === "ls") {
  if (!suppressImageIdentity && !fs.existsSync(removedImage)) process.stdout.write(imageId + "\\n");
} else if (args[0] === "image" && args[1] === "rm") {
  fs.writeFileSync(removedImage, "removed\\n");
} else if (args[0] === "create") {
  process.stdout.write(containerId + "\\n");
} else if (args[0] === "port") {
  process.stdout.write("127.0.0.1:49321\\n");
} else if (args[0] === "inspect") {
  const format = args[args.indexOf("--format") + 1] ?? "";
  if (fs.existsSync(removedContainer)) {
    process.stderr.write("No such object: container\\n");
    process.exitCode = 1;
  }
  else if (format.includes(".Config.Entrypoint")) {
    process.stdout.write(JSON.stringify(["./node_modules/.bin/eve", "start", "--host", "0.0.0.0", "--port", "8080"]) + "\\n");
  } else if (format.includes(".Config.WorkingDir")) {
    process.stdout.write("/workspace\\n");
  } else if (format.includes(".Config.Env")) {
    process.stdout.write(JSON.stringify(["HOST=0.0.0.0", "NITRO_HOST=0.0.0.0", "PORT=8080", "NITRO_PORT=8080", "NODE_ENV=production"]) + "\\n");
  } else if (format.includes(".Config.Labels")) {
    process.stdout.write("generation-one\\n");
  } else {
    process.stdout.write(containerId + "\\n");
  }
} else if (args[0] === "top") {
  process.stdout.write("PID COMMAND\\n1 ./node_modules/.bin/eve start --host 0.0.0.0 --port 8080\\n");
} else if (args[0] === "exec") {
  process.stdout.write("runtime closure verified\\n");
} else if (args[0] === "history") {
  process.stdout.write("COPY --from=candidate /candidate/.output /app/.output\\nCOPY --from=candidate /candidate/node_modules /app/node_modules\\n");
} else if (args[0] === "cp") {
  const destination = args[2];
  if (destination !== undefined) fs.mkdirSync(destination, { recursive: true });
} else if (args[0] === "stop") {
  process.stdout.write(containerId + "\\n");
} else if (args[0] === "rm") {
  fs.writeFileSync(removedContainer, "removed\\n");
} else if (args[0] === "container" && args[1] === "inspect") {
  if (!fs.existsSync(removedContainer)) process.stdout.write(containerId + "\\n");
  else {
    process.stderr.write("No such object: container\\n");
    process.exitCode = 1;
  }
}
`,
    { encoding: "utf8", mode: 0o700 },
  );
  await chmod(command, 0o700);
  return { command, log };
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("Eve runtime image boundary", () => {
  test("rejects unsupported World, sandbox, privilege, device, and durable-state requirements", () => {
    expect(() => validateEveHostRequirements({
      architecture: "linux/amd64",
      world: "unsupported",
      sandbox: "supported",
      privileged: false,
      devices: "none",
      kernel: "supported",
      network: "supported",
      durableLocalFilesystem: false,
    })).toThrow(/Workflow World/u);

    expect(() => validateEveHostRequirements({
      architecture: "linux/amd64",
      world: "supported",
      sandbox: "unknown",
      privileged: false,
      devices: "none",
      kernel: "supported",
      network: "supported",
      durableLocalFilesystem: false,
    })).toThrow(/sandbox/u);

    expect(() => validateEveHostRequirements({
      architecture: "linux/amd64",
      world: "supported",
      sandbox: "supported",
      privileged: true,
      devices: "none",
      kernel: "supported",
      network: "supported",
      durableLocalFilesystem: false,
    })).toThrow(/privileged/u);

    expect(() => validateEveHostRequirements({
      architecture: "linux/amd64",
      world: "supported",
      sandbox: "supported",
      privileged: false,
      devices: "required",
      kernel: "supported",
      network: "supported",
      durableLocalFilesystem: false,
    })).toThrow(/device/u);

    expect(() => validateEveHostRequirements({
      architecture: "linux/amd64",
      world: "supported",
      sandbox: "supported",
      privileged: false,
      devices: "none",
      kernel: "supported",
      network: "unknown",
      durableLocalFilesystem: false,
    })).toThrow(/network/u);

    expect(() => validateEveHostRequirements({
      architecture: "linux/amd64",
      world: "supported",
      sandbox: "supported",
      privileged: false,
      devices: "none",
      kernel: "supported",
      network: "supported",
      durableLocalFilesystem: true,
    })).toThrow(/durable/u);
  });

  test("boots the exact project-local Eve launcher and accepts only real ready health", async () => {
    const root = await createRoot("eden-eve-runtime-image-");
    const candidate = await writeCandidate(root);
    const fakeDocker = await writeFakeDocker(root);
    const healthUrls: string[] = [];
    let healthCalls = 0;

    const result = await buildEveRuntimeImage({
      candidate,
      nodeImage: {
        reference: "node:24.17.0-bookworm-slim",
        digest: `sha256:${"0".repeat(64)}`,
      },
      dockerCommand: fakeDocker.command,
      healthTimeoutMs: 200,
      fetchHealth: async (url) => {
        healthUrls.push(url);
        healthCalls += 1;
        return new Response(
          healthCalls === 1
            ? JSON.stringify({ status: "starting" })
            : JSON.stringify({ status: "ready" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
      hostRequirements: {
        architecture: "linux/amd64",
        world: "supported",
        sandbox: "supported",
        privileged: false,
        devices: "none",
        kernel: "supported",
        network: "supported",
        durableLocalFilesystem: false,
      },
    });
    expect(result).toMatchObject({
      status: "ready",
      returnCode: "EVE_PACKAGE_READY",
      image: {
        platform: "linux/amd64",
        launchCommand: [
          "./node_modules/.bin/eve",
          "start",
          "--host",
          "0.0.0.0",
          "--port",
          "8080",
        ],
      },
      runtime: {
        listenHost: "0.0.0.0",
        listenPort: 8080,
        healthPath: "/eve/v1/health",
        healthStatus: "ready",
        healthVerified: true,
        durableLocalFilesystemClaim: false,
      },
      cleanup: {
        bootContainerRemoved: true,
        imageRetained: true,
        verified: true,
      },
    });
    expect(healthUrls).toEqual(["http://127.0.0.1:49321/eve/v1/health", "http://127.0.0.1:49321/eve/v1/health"]);
    const dockerArgs = (await readFile(fakeDocker.log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(dockerArgs.find((args) => args[0] === "build")).toEqual(
      expect.arrayContaining(["--load", "--platform=linux/amd64", "--iidfile"]),
    );
    expect(dockerArgs.find((args) => args[0] === "create")).toEqual(
      expect.arrayContaining(["--publish", "127.0.0.1::8080"]),
    );
    expect(dockerArgs).toContainEqual(
      expect.arrayContaining(["top", "boot-container-1"]),
    );
    await expect(
      readFile(join(candidate.generationRoot, "container/runtime-context")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("removes the disposable runtime image when retention is disabled", async () => {
    const root = await createRoot("eden-eve-runtime-image-disposable-");
    const candidate = await writeCandidate(root);
    const fakeDocker = await writeFakeDocker(root);

    const result = await buildEveRuntimeImage({
      candidate,
      nodeImage: {
        reference: "node:24.17.0-bookworm-slim",
        digest: `sha256:${"0".repeat(64)}`,
      },
      dockerCommand: fakeDocker.command,
      retainImage: false,
      fetchHealth: async () => new Response(
        JSON.stringify({ status: "ready" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
      hostRequirements: {
        architecture: "linux/amd64",
        world: "supported",
        sandbox: "supported",
        privileged: false,
        devices: "none",
        kernel: "supported",
        network: "supported",
        durableLocalFilesystem: false,
      },
    });

    expect(result).toMatchObject({
      status: "ready",
      candidateImageRetainedLocally: false,
      cleanup: {
        bootContainerRemoved: true,
        imageIdentity: "exact",
        imageRetained: false,
        verified: true,
      },
    });
    const dockerArgs = (await readFile(fakeDocker.log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(dockerArgs.some((args) =>
      args[0] === "image" && args[1] === "rm"
    )).toBe(true);
  });

  test("discards a retained runtime image only after exact generation-label proof", async () => {
    const root = await createRoot("eden-eve-runtime-image-discard-");
    const candidate = await writeCandidate(root);
    const fakeDocker = await writeFakeDocker(root);
    const imageId = `sha256:${"1".repeat(64)}`;

    await expect(discardEveRuntimeImage({
      imageId,
      generationId: candidate.generationId,
      generationRoot: candidate.generationRoot,
      dockerCommand: fakeDocker.command,
    })).resolves.toBe(true);

    const dockerArgs = (await readFile(fakeDocker.log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(dockerArgs).toContainEqual([
      "image",
      "inspect",
      imageId,
      "--format",
      "{{.Id}} {{index .Config.Labels \"eden.eve.generation\"}}",
    ]);
    expect(dockerArgs).toContainEqual(["image", "rm", "--force", imageId]);
  });

  test("refuses to discard a retained runtime image with a different generation label", async () => {
    const root = await createRoot("eden-eve-runtime-image-discard-mismatch-");
    const candidate = await writeCandidate(root);
    const fakeDocker = await writeFakeDocker(root);
    const imageId = `sha256:${"1".repeat(64)}`;

    await expect(discardEveRuntimeImage({
      imageId,
      generationId: "generation-two",
      generationRoot: candidate.generationRoot,
      dockerCommand: fakeDocker.command,
    })).resolves.toBe(false);

    const dockerArgs = (await readFile(fakeDocker.log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(dockerArgs.some((args) =>
      args[0] === "image" && args[1] === "rm"
    )).toBe(false);
  });

  test("treats an already absent retained runtime image as verified cleanup", async () => {
    const root = await createRoot("eden-eve-runtime-image-discard-absent-");
    const candidate = await writeCandidate(root);
    const fakeDocker = await writeFakeDocker(root);
    const imageId = `sha256:${"1".repeat(64)}`;
    await writeFile(`${fakeDocker.log}.image-removed`, "removed\n", "utf8");

    await expect(discardEveRuntimeImage({
      imageId,
      generationId: candidate.generationId,
      generationRoot: candidate.generationRoot,
      dockerCommand: fakeDocker.command,
    })).resolves.toBe(true);

    const dockerArgs = (await readFile(fakeDocker.log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(dockerArgs).toEqual([[
      "image",
      "inspect",
      imageId,
      "--format",
      "{{.Id}} {{index .Config.Labels \"eden.eve.generation\"}}",
    ]]);
  });

  test("fails when the real Eve health route never reports ready", async () => {
    const root = await createRoot("eden-eve-runtime-image-health-");
    const candidate = await writeCandidate(root);
    const fakeDocker = await writeFakeDocker(root);

    const result = await buildEveRuntimeImage({
      candidate,
      nodeImage: {
        reference: "node:24.17.0-bookworm-slim",
        digest: `sha256:${"0".repeat(64)}`,
      },
      dockerCommand: fakeDocker.command,
      healthTimeoutMs: 20,
      healthPollIntervalMs: 1,
      fetchHealth: async () => new Response("tcp-listener-only", { status: 200 }),
      hostRequirements: {
        architecture: "linux/amd64",
        world: "supported",
        sandbox: "supported",
        privileged: false,
        devices: "none",
        kernel: "supported",
        network: "supported",
        durableLocalFilesystem: false,
      },
    });

    expect(result).toMatchObject({
      status: "blocked",
      returnCode: "EVE_HEALTH_FAILED",
      cleanup: {
        bootContainerRemoved: true,
        imageRetained: false,
        verified: true,
      },
    });
    const dockerArgs = (await readFile(fakeDocker.log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(dockerArgs.some((args) => args[0] === "image" && args[1] === "rm")).toBe(true);
  });

  test("reports indeterminate cleanup when the image identity cannot be recovered", async () => {
    const root = await createRoot("eden-eve-runtime-image-indeterminate-");
    const candidate = await writeCandidate(root);
    const fakeDocker = await writeFakeDocker(root, { suppressImageIdentity: true });

    const result = await buildEveRuntimeImage({
      candidate,
      nodeImage: {
        reference: "node:24.17.0-bookworm-slim",
        digest: `sha256:${"0".repeat(64)}`,
      },
      dockerCommand: fakeDocker.command,
      hostRequirements: {
        architecture: "linux/amd64",
        world: "supported",
        sandbox: "supported",
        privileged: false,
        devices: "none",
        kernel: "supported",
        network: "supported",
        durableLocalFilesystem: false,
      },
    });
    expect(result).toMatchObject({
      status: "blocked",
      returnCode: "CLEANUP_UNVERIFIED",
      candidateImageId: null,
      cleanup: {
        verified: false,
        imageIdentity: "indeterminate",
      },
    });
    const dockerArgs = (await readFile(fakeDocker.log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(dockerArgs.some((args) => args[0] === "image" && args[1] === "rm")).toBe(false);
  });

  test("carries every validated authored source entry into the runtime image", async () => {
    const root = await createRoot("eden-eve-runtime-image-source-");
    const candidate = await writeCandidate(root);
    const fakeDocker = await writeFakeDocker(root);
    await mkdir(join(candidate.snapshotRoot, "agents/worker"), { recursive: true });
    await writeFile(
      join(candidate.snapshotRoot, "agents/worker/agent.ts"),
      "export default {};\n",
      "utf8",
    );
    await writeFile(
      join(candidate.snapshotRoot, "pnpm-workspace.yaml"),
      "minimumReleaseAgeExclude:\n  - eve@0.91.0\n",
      "utf8",
    );
    await writeFile(
      join(candidate.snapshotRoot, ".env"),
      "RUNTIME_SECRET=do-not-copy\n",
      "utf8",
    );

    const result = await buildEveRuntimeImage({
      candidate,
      nodeImage: {
        reference: "node:24.17.0-bookworm-slim",
        digest: `sha256:${"0".repeat(64)}`,
      },
      dockerCommand: fakeDocker.command,
      retainImage: false,
      fetchHealth: async () => new Response(
        JSON.stringify({ status: "ready" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
      hostRequirements: {
        architecture: "linux/amd64",
        world: "supported",
        sandbox: "supported",
        privileged: false,
        devices: "none",
        kernel: "supported",
        network: "supported",
        durableLocalFilesystem: false,
      },
    });

    expect(result.status).toBe("ready");
    const dockerfile = await readFile(
      join(candidate.generationRoot, "container/runtime.Dockerfile"),
      "utf8",
    );
    for (const entry of ["agent", "agents", "package.json", "pnpm-workspace.yaml"]) {
      expect(dockerfile).toContain(
        `COPY --from=candidate ["/candidate/${entry}","/workspace/${entry}"]`,
      );
    }
    expect(dockerfile).not.toContain(".env");
    expect(dockerfile).not.toContain("RUNTIME_SECRET");
    expect(dockerfile).not.toContain("do-not-copy");
    expect(dockerfile).toContain(".eve/sandbox-cache");
  });

  test("ships the prepared sandbox template at /workspace/.eve/sandbox-cache", async () => {
    const root = await createRoot("eden-eve-runtime-image-sandbox-");
    const candidate = await writeCandidate(root);
    const fakeDocker = await writeFakeDocker(root);

    const result = await buildEveRuntimeImage({
      candidate,
      nodeImage: {
        reference: "node:24.17.0-bookworm-slim",
        digest: `sha256:${"0".repeat(64)}`,
      },
      dockerCommand: fakeDocker.command,
      retainImage: false,
      fetchHealth: async () => new Response(
        JSON.stringify({ status: "ready" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
      hostRequirements: {
        architecture: "linux/amd64",
        world: "supported",
        sandbox: "supported",
        privileged: false,
        devices: "none",
        kernel: "supported",
        network: "supported",
        durableLocalFilesystem: false,
      },
    });

    expect(result.status).toBe("ready");
    const dockerfile = await readFile(
      join(candidate.generationRoot, "container/runtime.Dockerfile"),
      "utf8",
    );
    expect(dockerfile).toContain(
      'COPY [".eve/sandbox-cache","/candidate/.eve/sandbox-cache"]',
    );
    expect(dockerfile).toContain(
      'COPY --from=candidate ["/candidate/.eve/sandbox-cache","/workspace/.eve/sandbox-cache"]',
    );
    expect(result.image?.runtimeClosure.sandboxTemplate).toMatchObject({
      root: "/workspace/.eve/sandbox-cache",
    });
    expect(result.image?.runtimeClosure.sandboxTemplate?.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: ".eve/sandbox-cache/just-bash/templates/7bc778099a3b436ce4ad98ba/metadata.json",
          symbolicLink: false,
        }),
      ]),
    );
    // The sandbox-template files stay out of the output/dependency closure.
    expect(
      result.image?.runtimeClosure.files.some((file) =>
        file.path.startsWith(".eve/")
      ),
    ).toBe(false);
    const runtimeManifest = JSON.parse(
      await readFile(
        join(candidate.generationRoot, "runtime-image-manifest.json"),
        "utf8",
      ),
    ) as {
      readonly runtimeClosure?: {
        readonly sandboxTemplate?: { readonly root?: unknown };
      };
    };
    expect(runtimeManifest.runtimeClosure?.sandboxTemplate?.root).toBe(
      "/workspace/.eve/sandbox-cache",
    );
    const dockerArgs = (await readFile(fakeDocker.log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    const templateProbe = dockerArgs.find((args) =>
      args[0] === "exec" &&
      args.some((arg) =>
        arg.includes(
          `test -d '/workspace/.eve/sandbox-cache/just-bash/templates/${SANDBOX_TEMPLATE_KEY}'`,
        )
      )
    );
    expect(templateProbe).toBeDefined();
  });

  test.each(["docker", "cloudflare", "changed", "extra"] as const)(
    "checks the Docker descriptor through runtime image assembly (%s)",
    async (mode) => {
      const root = await createRoot("eden-eve-runtime-docker-descriptor-");
      const plain = await writeCandidate(root, {}, { sandboxCache: false });
      const key = "a".repeat(64);
      const descriptorPath = `.eve/sandbox-cache/eden-docker/templates/${key}/descriptor.json`;
      const descriptor = JSON.stringify({ provider: "eden-docker", version: 1, templateKey: key, egress: "none", seeds: [] });
      const sha256 = createHash("sha256").update(descriptor).digest("hex");
      const byteLength = Buffer.byteLength(descriptor);
      await mkdir(dirname(join(plain.snapshotRoot, descriptorPath)), { recursive: true });
      await writeFile(join(plain.snapshotRoot, descriptorPath), descriptor);
      const candidate: EveRuntimeImageRequest["candidate"] = {
        ...plain,
        dockerSandbox: { provider: "eden-docker", protocol: 1, egress: "none", templateKeys: [key] },
        sandboxCache: {
          present: true, root: ".eve/sandbox-cache", fileCount: 1, totalBytes: byteLength,
          outputDigest: createHash("sha256").update(JSON.stringify([{ relativePath: descriptorPath, sha256, byteLength }]) + "\n").digest("hex"),
        },
      };
      if (mode === "changed") await writeFile(join(plain.snapshotRoot, descriptorPath), "{}");
      if (mode === "extra") await mkdir(join(plain.snapshotRoot, ".eve/sandbox-cache/extra"));
      const fakeDocker = await writeFakeDocker(root, { captureContextFile: descriptorPath });
      const result = await buildEveRuntimeImage({
        candidate, target: mode === "cloudflare" ? "cloudflare" : "docker",
        nodeImage: { reference: "node:24.17.0-bookworm-slim", digest: `sha256:${"0".repeat(64)}` },
        dockerCommand: fakeDocker.command,
        retainImage: false,
        fetchHealth: async () => Response.json({ status: "ready" }),
        hostRequirements: {
          architecture: "linux/amd64", world: "supported", sandbox: "supported", privileged: false,
          devices: "none", kernel: "supported", network: "supported", durableLocalFilesystem: false,
        },
      });
      if (mode === "docker") {
        expect(result.status).toBe("ready");
        expect(await readFile(`${fakeDocker.log}.context-file`, "utf8")).toBe(descriptor);
        expect(await readFile(result.image!.dockerfilePath, "utf8")).toContain(
          'COPY --from=candidate ["/candidate/.eve/sandbox-cache","/workspace/.eve/sandbox-cache"]',
        );
        const commands = (await readFile(fakeDocker.log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
        expect(commands).toContainEqual(["exec", "boot-container-1", "sh", "-ceu",
          `printf '%s  %s\\n' '${sha256}' '/workspace/${descriptorPath}' | sha256sum -c --status`,
        ]);
      } else {
        expect(result).toMatchObject({
          deployable: false, image: null,
          returnCode: { cloudflare: "EVE_SANDBOX_PROVIDER", changed: "SOURCE_RACE", extra: "EVE_DOCKER_SANDBOX_POLICY" }[mode],
          error: { remediation: expect.any(String) },
        });
        await expect(readFile(fakeDocker.log)).rejects.toMatchObject({ code: "ENOENT" });
      }
    },
  );

  test.each(["unchanged", "snapshot-source", "context-source"] as const)(
    "assembles the compiled canary only with its captured authored source (%s)", async (mode) => {
      const root = await realpath(await createRoot("eden-eve-runtime-compiled-canary-"));
      const snapshotRoot = join(root, "generation/container/snapshot");
      const sourcePath = "agent/compiler-selected.ts";
      const source = 'export const environment = {};\nexport default {};\n';
      const key = "a".repeat(64);
      const descriptorPath = `.eve/sandbox-cache/eden-docker/templates/${key}/descriptor.json`;
      const descriptor = JSON.stringify({ provider: "eden-docker", version: 1, templateKey: key, egress: "none", seeds: [] });
      const sha256 = createHash("sha256").update(descriptor).digest("hex");
      const byteLength = Buffer.byteLength(descriptor);
      const compile = ".output/.eve/compile";
      const files = {
        [sourcePath]: source,
        [descriptorPath]: descriptor,
        [`${compile}/compiled-agent-manifest.json`]: JSON.stringify({
          appRoot: "/workspace", version: 57,
          bindings: { captured: { backing: { kind: "filesystem", sourcePath: `/workspace/${sourcePath}` } } },
          sandbox: {
            sourceId: "captured", providerName: "eden-docker", environmentExportName: "environment",
            revisionHash: createHash("sha256").update("sandbox-source\0").update(source).digest("hex"),
          },
        }),
        [`${compile}/sandbox-prepared-artifacts.json`]: JSON.stringify({
          kind: "eve-sandbox-prepared-artifacts", version: 2,
          entries: [{ nodeId: "__root__", providerName: "eden-docker", artifact: JSON.parse(descriptor) }],
        }),
      };
      for (const [path, bytes] of Object.entries(files)) {
        await mkdir(dirname(join(snapshotRoot, path)), { recursive: true });
        await writeFile(join(snapshotRoot, path), bytes);
      }
      const canary = await writeCanaryMetadata(snapshotRoot, { egress: "none", providerVersion: "0.17.1" });
      const candidate: EveRuntimeImageRequest["candidate"] = {
        ...await writeCandidate(root, {}, { sandboxCache: false }),
        dockerSandbox: { provider: "eden-docker", protocol: 1, egress: "none", templateKeys: [key], canary },
        sandboxCache: {
          present: true, root: ".eve/sandbox-cache", fileCount: 1, totalBytes: byteLength,
          outputDigest: createHash("sha256").update(`${JSON.stringify([{ relativePath: descriptorPath, sha256, byteLength }])}\n`).digest("hex"),
        },
      };
      if (mode === "snapshot-source") await writeFile(join(snapshotRoot, sourcePath), `${source}\n`);
      const fakeDocker = await writeFakeDocker(root, {
        containerId: "c".repeat(64), captureContextFile: sourcePath,
        ...(mode === "context-source" ? { changeContextFile: sourcePath } : {}),
      });
      const result = await buildEveRuntimeImage({
        candidate, target: "docker",
        nodeImage: { reference: "node:24.17.0-bookworm-slim", digest: `sha256:${"0".repeat(64)}` },
        dockerCommand: fakeDocker.command, retainImage: false,
        sandboxCanaryExec: async () => ({
          stdout: '{"version":1,"ok":true,"code":"EVE_DOCKER_SANDBOX_CANARY_READY","stage":"complete","cleanup":"not-opened"}\n',
          exitCode: 0,
        }),
        fetchHealth: async () => Response.json({ status: "ready" }),
        hostRequirements: {
          architecture: "linux/amd64", world: "supported", sandbox: "supported", privileged: false,
          devices: "none", kernel: "supported", network: "supported", durableLocalFilesystem: false,
        },
      });
      if (mode === "unchanged") {
        expect(result).toMatchObject({ status: "ready", deployable: true, returnCode: "EVE_PACKAGE_READY" });
        expect(await readFile(`${fakeDocker.log}.context-file`, "utf8")).toBe(source);
        expect(await readFile(result.image!.dockerfilePath, "utf8")).toContain('COPY --from=candidate ["/candidate/agent","/workspace/agent"]');
      } else {
        expect(result).toMatchObject({
          deployable: false, image: null, returnCode: "EVE_DOCKER_SANDBOX_POLICY", error: { remediation: expect.any(String) },
        });
        if (mode === "snapshot-source") await expect(readFile(fakeDocker.log)).rejects.toMatchObject({ code: "ENOENT" });
        else expect(await readFile(`${fakeDocker.log}.context-file`, "utf8")).toBe(source);
      }
    },
  );

  test("rejects an extracted sandbox template that escapes its runtime root", async () => {
    const root = await createRoot("eden-eve-runtime-image-sandbox-link-");
    const candidate = await writeCandidate(root);
    await symlink(
      "/etc/hostname",
      join(
        candidate.snapshotRoot,
        ".eve/sandbox-cache/just-bash/templates/7bc778099a3b436ce4ad98ba/fs/escape",
      ),
    );
    const fakeDocker = await writeFakeDocker(root);

    const result = await buildEveRuntimeImage({
      candidate,
      nodeImage: {
        reference: "node:24.17.0-bookworm-slim",
        digest: `sha256:${"0".repeat(64)}`,
      },
      dockerCommand: fakeDocker.command,
      hostRequirements: {
        architecture: "linux/amd64",
        world: "supported",
        sandbox: "supported",
        privileged: false,
        devices: "none",
        kernel: "supported",
        network: "supported",
        durableLocalFilesystem: false,
      },
    });

    expect(result).toMatchObject({
      status: "blocked",
      returnCode: "RUNTIME_CLOSURE_INCOMPLETE",
      deployable: false,
      image: null,
    });
    expect(result.error?.subject).toContain(".eve/sandbox-cache");
  });

  test("rejects a sandbox template that no longer matches the candidate evidence", async () => {
    const root = await createRoot("eden-eve-runtime-image-sandbox-drift-");
    const candidate = await writeCandidate(root);
    await writeFile(
      join(
        candidate.snapshotRoot,
        ".eve/sandbox-cache/just-bash/templates/7bc778099a3b436ce4ad98ba/metadata.json",
      ),
      '{"templateKey":"tampered"}\n',
      "utf8",
    );
    const fakeDocker = await writeFakeDocker(root);

    const result = await buildEveRuntimeImage({
      candidate,
      nodeImage: {
        reference: "node:24.17.0-bookworm-slim",
        digest: `sha256:${"0".repeat(64)}`,
      },
      dockerCommand: fakeDocker.command,
      hostRequirements: {
        architecture: "linux/amd64",
        world: "supported",
        sandbox: "supported",
        privileged: false,
        devices: "none",
        kernel: "supported",
        network: "supported",
        durableLocalFilesystem: false,
      },
    });

    expect(result).toMatchObject({
      status: "blocked",
      returnCode: "SOURCE_RACE",
      deployable: false,
      image: null,
    });
  });

  test("rejects a sandbox template present without candidate evidence", async () => {
    const root = await createRoot("eden-eve-runtime-image-sandbox-unevidenced-");
    const candidate = await writeCandidate(root, {}, { sandboxCache: false });
    await mkdir(
      join(
        candidate.snapshotRoot,
        ".eve/sandbox-cache/just-bash/templates/7bc778099a3b436ce4ad98ba",
      ),
      { recursive: true },
    );
    const fakeDocker = await writeFakeDocker(root);

    const result = await buildEveRuntimeImage({
      candidate,
      nodeImage: {
        reference: "node:24.17.0-bookworm-slim",
        digest: `sha256:${"0".repeat(64)}`,
      },
      dockerCommand: fakeDocker.command,
      hostRequirements: {
        architecture: "linux/amd64",
        world: "supported",
        sandbox: "supported",
        privileged: false,
        devices: "none",
        kernel: "supported",
        network: "supported",
        durableLocalFilesystem: false,
      },
    });

    expect(result).toMatchObject({
      status: "blocked",
      returnCode: "SOURCE_RACE",
      deployable: false,
      image: null,
    });
  });

  test("disables the cbor native addon and exempts its musl binary from the ldd check", async () => {
    const root = await createRoot("eden-eve-runtime-image-cbor-");
    const candidate = await writeCandidate(root);
    const fakeDocker = await writeFakeDocker(root);

    const result = await buildEveRuntimeImage({
      candidate,
      nodeImage: {
        reference: "node:24.17.0-bookworm-slim",
        digest: `sha256:${"0".repeat(64)}`,
      },
      dockerCommand: fakeDocker.command,
      retainImage: false,
      fetchHealth: async () => new Response(
        JSON.stringify({ status: "ready" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
      hostRequirements: {
        architecture: "linux/amd64",
        world: "supported",
        sandbox: "supported",
        privileged: false,
        devices: "none",
        kernel: "supported",
        network: "supported",
        durableLocalFilesystem: false,
      },
    });

    expect(result.status).toBe("ready");
    const dockerfile = await readFile(
      join(candidate.generationRoot, "container/runtime.Dockerfile"),
      "utf8",
    );
    expect(dockerfile).toContain("CBOR_NATIVE_ACCELERATION_DISABLED=true");
    expect(dockerfile).toContain("apt-get install -y --no-install-recommends python3");
    const dockerArgs = (await readFile(fakeDocker.log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    const ldd = dockerArgs.find((args) =>
      args[0] === "exec" && args.some((arg) => arg.includes("ldd"))
    );
    expect(ldd).toBeDefined();
    expect(ldd?.some((arg) => arg.includes("-not -path '*cbor-extract*'")))
      .toBe(true);
  });

  test("runs the Postgres World migration inside the boot container", async () => {
    const root = await createRoot("eden-eve-runtime-image-migration-");
    const candidate = await writeCandidate(root);
    const fakeDocker = await writeFakeDocker(root);

    const result = await buildEveRuntimeImage({
      candidate,
      nodeImage: {
        reference: "node:24.17.0-bookworm-slim",
        digest: `sha256:${"0".repeat(64)}`,
      },
      dockerCommand: fakeDocker.command,
      retainImage: false,
      workflowWorld: "@workflow/world-postgres",
      fetchHealth: async () => new Response(
        JSON.stringify({ status: "ready" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
      hostRequirements: {
        architecture: "linux/amd64",
        world: "supported",
        sandbox: "supported",
        privileged: false,
        devices: "none",
        kernel: "supported",
        network: "supported",
        durableLocalFilesystem: false,
      },
    });

    expect(result.status).toBe("ready");

    const dockerArgs = (await readFile(fakeDocker.log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    const bootstrap = dockerArgs.find((args) =>
      args[0] === "exec" &&
      args.includes("./node_modules/.bin/bootstrap")
    );
    expect(bootstrap).toBeDefined();
    expect(
      bootstrap?.some((arg) => arg.includes("WORKFLOW_POSTGRES_URL")),
    ).toBe(false);
    const lddIndex = dockerArgs.findIndex((args) =>
      args[0] === "exec" && args.some((arg) => arg.includes("ldd"))
    );
    expect(dockerArgs.indexOf(bootstrap as string[])).toBeGreaterThan(lddIndex);
    const cborProbe = dockerArgs.find((args) =>
      args[0] === "exec" && args.includes("sh") &&
      args.some((arg) => arg.includes("cbor-x"))
    );
    expect(cborProbe).toBeDefined();
  });

  test("forwards env-file values to the boot container by name, never through argv or stdin", async () => {
    const root = await createRoot("eden-eve-runtime-image-env-");
    const candidate = await writeCandidate(root);
    const fakeDocker = await writeFakeDocker(root);
    const envLog = join(root, "docker-env.jsonl");
    const command = join(root, "env-docker.cjs");
    const base = await readFile(fakeDocker.command, "utf8");
    await writeFile(
      command,
      base.replace(
        'const imageId =',
        `fs.appendFileSync(${JSON.stringify(envLog)}, JSON.stringify(process.env.OPAQUE_RUNTIME ?? null) + "\\n");\nconst imageId =`,
      ),
      { encoding: "utf8", mode: 0o700 },
    );
    await chmod(command, 0o700);
    const marker = "env-passthrough-secret-5d1c";
    const runtimeInjection = {
      runLocal: async ({ hostEnvironment, run }) =>
        run({ env: { ...hostEnvironment, OPAQUE_RUNTIME: marker } }),
    } as Pick<EveRuntimeInjection, "runLocal"> as EveRuntimeInjection;

    const result = await buildEveRuntimeImage({
      candidate,
      nodeImage: {
        reference: "node:24.17.0-bookworm-slim",
        digest: `sha256:${"0".repeat(64)}`,
      },
      dockerCommand: command,
      retainImage: false,
      runtimeInjection,
      fetchHealth: async () => new Response(
        JSON.stringify({ status: "ready" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
      hostRequirements: {
        architecture: "linux/amd64",
        world: "supported",
        sandbox: "supported",
        privileged: false,
        devices: "none",
        kernel: "supported",
        network: "supported",
        durableLocalFilesystem: false,
      },
    });

    expect(result.status).toBe("ready");
    const dockerArgs = (await readFile(fakeDocker.log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    const envValues = (await readFile(envLog, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string | null);
    const bootIndex = dockerArgs.findIndex((args) => args[0] === "create");
    expect(dockerArgs[bootIndex]).toEqual(
      expect.arrayContaining(["--env", "OPAQUE_RUNTIME"]),
    );
    expect(envValues[bootIndex]).toBe(marker);
    expect(dockerArgs.flat().join(" ")).not.toContain(marker);
    expect(dockerArgs.flat()).not.toContain("/dev/stdin");
  });

  test("fails with WORLD_MIGRATION_FAILED when the Postgres World setup fails", async () => {
    const root = await createRoot("eden-eve-runtime-image-migration-fail-");
    const candidate = await writeCandidate(root);
    const fakeDocker = await writeFakeDocker(root);
    const command = join(root, "fail-docker.cjs");
    const base = await readFile(fakeDocker.command, "utf8");
    await writeFile(
      command,
      base.replace(
        'if (args[0] === "exec") {',
        'if (args[0] === "exec" && args.includes("./node_modules/.bin/bootstrap")) { process.stderr.write("migration refused\\n"); process.exit(1); } if (args[0] === "exec") {',
      ),
      { encoding: "utf8", mode: 0o700 },
    );
    await chmod(command, 0o700);

    const result = await buildEveRuntimeImage({
      candidate,
      nodeImage: {
        reference: "node:24.17.0-bookworm-slim",
        digest: `sha256:${"0".repeat(64)}`,
      },
      dockerCommand: command,
      retainImage: false,
      workflowWorld: "@workflow/world-postgres",
      fetchHealth: async () => new Response(
        JSON.stringify({ status: "ready" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
      hostRequirements: {
        architecture: "linux/amd64",
        world: "supported",
        sandbox: "supported",
        privileged: false,
        devices: "none",
        kernel: "supported",
        network: "supported",
        durableLocalFilesystem: false,
      },
    });

    expect(result).toMatchObject({
      status: "blocked",
      returnCode: "WORLD_MIGRATION_FAILED",
      deployable: false,
    });
    expect(result.checks.map((value) => value.id)).toContain(
      "WORLD_MIGRATION_FAILED",
    );
  });

  test("validates the output closure when sibling package names collide under locale ordering", async () => {
    const root = await createRoot("eden-eve-runtime-image-ordering-");
    const candidate = await writeCandidate(root, {
      "server/node_modules/quickjs-emscripten/dist/chunk-a.mjs": "export const a = 1;\n",
      "server/node_modules/quickjs-emscripten-core/dist/chunk-b.mjs": "export const b = 1;\n",
    });

    const closure = await revalidateEveRuntimeCandidate(candidate);

    expect(closure.eveStartClosureRetained).toBe(true);
    expect(closure.files).toHaveLength(7);
  });
});
