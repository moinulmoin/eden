import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { accessSync, constants, existsSync } from "node:fs";
import { Buffer } from "node:buffer";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { expect, test } from "vitest";
import {
  ownedProcessReservationCount,
  ownedProcessReservationLabels,
  runOwnedProcess,
} from "./owned-process.mjs";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const { version: releaseVersion } = JSON.parse(
  await readFile(join(repositoryRoot, "package.json"), "utf8"),
);
const workspacePackageDirectories = (await readdir(join(repositoryRoot, "packages"), { withFileTypes: true }))
  .filter((entry) => entry.isDirectory())
  .map((entry) => `packages/${entry.name}`);
// Package-local processes run serially. A 300s budget leaves a wide margin
// for the slower assertion while staying scoped to this portability regression
// instead of masking unrelated hangs globally.
const PACKAGE_TEST_SCRIPTS_TIMEOUT_MS =
  Number.parseInt(
    process.env.EDEN_PACKAGE_TEST_SCRIPTS_TIMEOUT_MS ?? "",
    10,
  ) || 300_000;
// Retain a measured cushion for cold starts and serial load while still
// bounding one hung child well inside the enclosing 300s assertion.
const PACKAGE_TEST_PROCESS_TIMEOUT_MS =
  Number.parseInt(process.env.EDEN_PACKAGE_TEST_TIMEOUT_MS ?? "", 10) ||
  150_000;
// Keep child output bounded while leaving a measured margin over the harness
// default for serial package logs. This is intentionally finite; a noisy or
// stuck child must produce an explicit harness failure.
const PACKAGE_TEST_MAX_BUFFER_BYTES = 4 * 1024 * 1024;

function resolveExecutable(name) {
  for (const directory of (process.env.PATH ?? "").split(":")) {
    if (directory.length === 0) continue;
    const candidate = join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Keep looking through PATH.
    }
  }
  return name;
}

function findExecutable(name) {
  const directories = (process.env.PATH ?? "").split(":");
  if (process.env.BUN_INSTALL !== undefined) {
    directories.push(join(process.env.BUN_INSTALL, "bin"));
  }
  if (process.env.HOME !== undefined) {
    directories.push(join(process.env.HOME, ".bun", "bin"));
  }
  for (const directory of directories) {
    if (directory.length === 0) continue;
    const candidate = join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Keep looking through PATH and standard Bun locations.
    }
  }
  return undefined;
}

const tarEntrypoint = resolveExecutable("tar");
const npmEntrypoint = findExecutable("npm");
const bunEntrypoint = findExecutable("bun");

const corepackEntrypoint = resolveExecutable("corepack");

async function runPnpm(args, cwd, options = {}) {
  const result = await runOwnedProcess({
    file: options.file ?? process.execPath,
    args:
      options.file === undefined
        ? [corepackEntrypoint, "pnpm", ...args]
        : args,
    cwd,
    timeoutMs: options.timeoutMs ?? PACKAGE_TEST_PROCESS_TIMEOUT_MS,
    maxBuffer: options.maxBuffer ?? PACKAGE_TEST_MAX_BUFFER_BYTES,
    label: options.label ?? "package-test",
    env: options.env,
  });
  let cleanupRetry;
  let finalResult = result;
  if (result.unresolvedCleanup) {
    cleanupRetry = await result.retryCleanup();
    finalResult = {
      ...result,
      cleanupVerified: cleanupRetry.cleanupVerified,
      unresolvedCleanup: cleanupRetry.unresolvedCleanup,
      cleanupFailure: cleanupRetry.cleanupFailure,
      cleanupStatus: cleanupRetry.cleanupStatus,
      remainingPids: async () => cleanupRetry.remainingPids,
      ok:
        result.code === 0 &&
        result.signal === null &&
        result.error === undefined &&
        !result.timedOut &&
        !result.aborted &&
        !result.outputLimitExceeded &&
        !result.stdoutTruncated &&
        !result.stderrTruncated &&
        cleanupRetry.cleanupVerified,
    };
  }
  return {
    ...finalResult,
    initialCleanupFailure: result.unresolvedCleanup
      ? result.cleanupFailure
      : undefined,
    cleanupRetry,
  };
}

async function runNpm(args, cwd, options = {}) {
  return runPnpm(
    [
      "-e",
      [
        'const { spawnSync } = require("node:child_process");',
        "const result = spawnSync(process.argv[1], process.argv.slice(2), { stdio: \"inherit\" });",
        "if (result.error !== undefined) throw result.error;",
        "if (result.signal !== null) process.kill(process.pid, result.signal);",
        "process.exitCode = result.status ?? 1;",
      ].join("\n"),
      npmEntrypoint,
      ...args,
    ],
    cwd,
    { ...options, file: process.execPath },
  );
}

function outcomeDiagnostic(result, label) {
  return [
    `${label} failed`,
    `timedOut=${result.timedOut}`,
    `aborted=${result.aborted}`,
    `code=${result.code ?? "null"}`,
    `signal=${result.signal ?? "null"}`,
    `cleanupFailure=${result.cleanupFailure ?? "none"}`,
    `initialCleanupFailure=${result.initialCleanupFailure ?? "none"}`,
    `cleanupStatus=${result.cleanupStatus}`,
    `stdoutTruncated=${result.stdoutTruncated}`,
    `stderrTruncated=${result.stderrTruncated}`,
    `outputLimitExceeded=${result.outputLimitExceeded}`,
    `terminationReason=${result.terminationReason ?? "none"}`,
    `reservations=${JSON.stringify(ownedProcessReservationLabels())}`,
    `stdout=${result.stdout}`,
    `stderr=${result.stderr}`,
    `error=${result.error?.message ?? "none"}`,
  ].join(" ");
}

function expectNoReservations(label) {
  expect(
    ownedProcessReservationCount(),
    `${label} reservations=${JSON.stringify(ownedProcessReservationLabels())}`,
  ).toBe(0);
}

function expectSuccessfulPackageChild(result, label) {
  try {
    expect(result.ok, outcomeDiagnostic(result, label)).toBe(true);
    expect(result.timedOut, outcomeDiagnostic(result, label)).toBe(false);
    expect(result.cleanupFailure, outcomeDiagnostic(result, label)).toBeUndefined();
    expect(result.unresolvedCleanup, outcomeDiagnostic(result, label)).toBe(false);
    expect(result.stdoutTruncated, outcomeDiagnostic(result, label)).toBe(false);
    expect(result.stderrTruncated, outcomeDiagnostic(result, label)).toBe(false);
    expect(result.outputLimitExceeded, outcomeDiagnostic(result, label)).toBe(false);
  } finally {
    expectNoReservations(label);
  }
}

const distributionPackages = [
  {
    directory: "packages/world-cloudflare",
    name: "@moinulmoin/eden-world-cloudflare",
    requiredDistFiles: ["dist/index.js", "dist/index.d.ts", "dist/core/index.js", "dist/core/index.d.ts"],
  },
  {
    directory: "packages/runtime-cloudflare",
    name: "@moinulmoin/eden-runtime-cloudflare",
    requiredDistFiles: [
      "dist/index.js",
      "dist/index.d.ts",
      "dist/eden-eve-host-worker.mjs",
    ],
  },
  {
    directory: "packages/cli",
    name: "@moinulmoin/eden",
    requiredDistFiles: [
      "dist/index.js", "dist/index.d.ts",
    ],
    requiredRootFiles: ["README.md"],
    dependencies: {
      "@aws-sdk/client-lightsail": expect.any(String),
      "@aws-sdk/client-sts": expect.any(String),
      "@aws-sdk/credential-provider-ini": expect.any(String),
      "@aws-sdk/credential-provider-node": expect.any(String),
      "@moinulmoin/eden-runtime-cloudflare": releaseVersion,
      "@smithy/core": expect.any(String),
      cf: expect.any(String),
    },
    awsRuntimeClients: true,
    bin: {
      eden: "./dist/index.js",
    },
  },
];

async function tarEntries(tarball, cwd, label) {
  const result = await runPnpm(
    ["-tzf", tarball],
    cwd,
    { file: tarEntrypoint, label },
  );
  expectSuccessfulPackageChild(result, label);
  return result.stdout.split(/\r?\n/u).filter((entry) => entry.length > 0);
}

async function tarMember(tarball, member, cwd, label) {
  const result = await runPnpm(
    ["-xOf", tarball, member],
    cwd,
    { file: tarEntrypoint, label },
  );
  expectSuccessfulPackageChild(result, label);
  return result.stdout;
}

async function packageBin(consumerRoot, label) {
  const binPath = join(consumerRoot, "node_modules", ".bin", "eden");
  const packageEntryPath = join(
    consumerRoot,
    "node_modules",
    "@moinulmoin",
    "eden",
    "dist",
    "index.js",
  );
  accessSync(binPath, constants.X_OK);
  accessSync(packageEntryPath, constants.R_OK);
  return { binPath, packageEntryPath, label };
}

async function runInstalledEden(
  consumerRoot,
  args,
  label,
  { nodeOwned = false } = {},
) {
  const { binPath, packageEntryPath } = await packageBin(consumerRoot, label);
  const result = await runPnpm(
    nodeOwned ? [packageEntryPath, ...args] : args,
    consumerRoot,
    {
      file: nodeOwned ? process.execPath : binPath,
      label,
    },
  );
  expectSuccessfulPackageChild(result, label);
  return result;
}
function localTarballSpecs(root, tarballs) {
  return Object.fromEntries(
    distributionPackages.map(({ name: packageName }) => [
      packageName,
      `file:${relative(root, tarballs.get(packageName)).replaceAll("\\", "/")}`,
    ]),
  );
}
async function writeTarballConsumerManifest(root, name, tarballs) {
  // A user installs the CLI alone; the overrides only say where its own dependencies come from.
  const { "@moinulmoin/eden": cli, ...overrides } = localTarballSpecs(root, tarballs);
  const manifest = {
    name,
    private: true,
    type: "module",
    dependencies: { "@moinulmoin/eden": cli },
    overrides,
  };
  await writeFile(
    join(root, "package.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
}

// Calls the installed runtime the way the CLI does when a deploy asks old versions for their state and retires them.
async function expectInstalledControlCalls(consumerRoot) {
  const { decode, encode } = createRequire(join(repositoryRoot, "packages/world-cloudflare/package.json"))("cbor-x");
  const received = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = decode(Buffer.concat(chunks));
    received.push({ url: request.url, authorization: request.headers.authorization, body });
    response.end(encode({ ok: true, result: { answered: body.op } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const script = [
      'import { callDeploymentControlRpc } from "@moinulmoin/eden-runtime-cloudflare";',
      "const answers = [];",
      'for (const operation of ["deployments.drainState", "deployments.retire"]) {',
      `  answers.push(await callDeploymentControlRpc({ origin: "http://127.0.0.1:${server.address().port}", token: "t", operation, args: [{ deploymentIds: ["a"] }] }));`,
      "}",
      "process.stdout.write(JSON.stringify(answers));",
    ].join("\n");
    const result = await runPnpm(
      ["--input-type=module", "-e", script],
      consumerRoot,
      { file: process.execPath, label: "installed control calls" },
    );
    expectSuccessfulPackageChild(result, "installed control calls");
    expect(JSON.parse(result.stdout)).toEqual([{ answered: "deployments.drainState" }, { answered: "deployments.retire" }]);
    expect(received).toEqual(["deployments.drainState", "deployments.retire"].map((op) => ({
      url: "/__eden/world/rpc",
      authorization: "Bearer t",
      body: { op, args: [{ deploymentIds: ["a"] }] },
    })));
  } finally {
    server.close();
  }
}

async function writePnpmOverrides(root, tarballs) {
  const overrides = Object.entries(localTarballSpecs(root, tarballs))
    .map(([name, spec]) => `  ${JSON.stringify(name)}: ${JSON.stringify(spec)}`)
    .join("\n");
  await writeFile(
    join(root, "pnpm-workspace.yaml"),
    `packages: []\noverrides:\n${overrides}\n`,
    "utf8",
  );
}

// The root run already covers every package suite. One named case each proves a package's own test script
// still finds and runs its tests; --passWithNoTests would otherwise let an empty run pass.
const PACKAGE_SMOKE_CASES = {
  "packages/cli": "parses the small opaque UTF-8",
  "packages/runtime-cloudflare": "a container of any other release is answered as before",
  "packages/world-cloudflare": "streams.get stops polling after cancel",
};

async function expectPackageSmokeCase(directory, args, cwd, label) {
  const reportRoot = await mkdtemp(join(tmpdir(), "eden-package-test-"));
  try {
    const report = join(reportRoot, "report.json");
    const result = await runPnpm(
      [...args, "-t", PACKAGE_SMOKE_CASES[directory], "--reporter=default", "--reporter=json", `--outputFile.json=${report}`],
      cwd,
      { label },
    );
    expectSuccessfulPackageChild(result, label);
    expect(JSON.parse(await readFile(report, "utf8")).numPassedTests, `${label} passed tests`).toBeGreaterThan(0);
  } finally {
    await rm(reportRoot, { recursive: true, force: true });
  }
}

test.sequential(
  "workspace package test scripts run from their own directories",
  async () => {
    for (const directory of workspacePackageDirectories) {
      const packageJson = JSON.parse(
        await readFile(join(repositoryRoot, directory, "package.json"), "utf8"),
      );
      expect(packageJson.scripts.test).toContain("--maxWorkers=1");
      expect(PACKAGE_SMOKE_CASES[directory], `${directory} needs a smoke case`).toBeDefined();

      await expectPackageSmokeCase(directory, ["run", "test"], join(repositoryRoot, directory), directory);
    }
  },
  PACKAGE_TEST_SCRIPTS_TIMEOUT_MS,
);

test.sequential(
  "the runtime test script works through a workspace filter",
  async () => {
    await expectPackageSmokeCase(
      "packages/runtime-cloudflare",
      ["--filter", "@moinulmoin/eden-runtime-cloudflare", "run", "test"],
      repositoryRoot,
      "@moinulmoin/eden-runtime-cloudflare filter",
    );
  },
  PACKAGE_TEST_SCRIPTS_TIMEOUT_MS,
);

test("aborts a hung package child tree before the next package script", async () => {
  const result = await runPnpm(
    [
      "-e",
      [
        'const { spawn } = await import("node:child_process");',
        'process.on("SIGTERM", () => {});',
        'spawn(process.execPath, ["-e", "process.on(\\"SIGTERM\\", () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    ],
    repositoryRoot,
    {
      file: process.execPath,
      timeoutMs: 150,
      label: "package-hung-fixture",
    },
  );

  try {
    expect(result.ok, outcomeDiagnostic(result, "package hung fixture")).toBe(
      false,
    );
    expect(result.code).toBeNull();
    expect(result.signal).not.toBeNull();
    expect(result.timedOut).toBe(true);
    expect(result.cleanupVerified).toBe(true);
    await expect(result.remainingPids()).resolves.toEqual([]);
  } finally {
    expectNoReservations("package hung fixture");
  }

  const followUp = await runPnpm(
    [
      "-e",
      'setTimeout(() => process.stdout.write("after-hung-package"), 100)',
    ],
    repositoryRoot,
    {
      file: process.execPath,
      timeoutMs: 2_000,
      label: "package-follow-up",
    },
  );
  expectSuccessfulPackageChild(followUp, "package follow-up");
  expect(followUp.stdout).toBe("after-hung-package");
});

test("treats a signal or null-code package child as a failure", async () => {
  const result = await runPnpm(
    [
      "-e",
      'setTimeout(() => process.kill(process.pid, "SIGTERM"), 500)',
    ],
    repositoryRoot,
    {
      file: process.execPath,
      timeoutMs: 2_000,
      label: "package-signal-fixture",
    },
  );

  try {
    expect(result.code).toBeNull();
    expect(result.signal).toBe("SIGTERM");
    expect(result.ok, outcomeDiagnostic(result, "package signal fixture")).toBe(
      false,
    );
    expect(result.cleanupVerified).toBe(true);
    await expect(result.remainingPids()).resolves.toEqual([]);
  } finally {
    expectNoReservations("package signal fixture");
  }
});

test.sequential(
  "release package tarballs install cleanly outside the workspace",
  async () => {
    const cleanRoom = await mkdtemp(join(tmpdir(), "eden-distribution-"));
    try {
      const tarballDirectory = join(cleanRoom, "tarballs");
      await mkdir(tarballDirectory);
      const tarballs = new Map();

      for (const packageSpec of distributionPackages) {
        const packageRoot = join(repositoryRoot, packageSpec.directory);
        const before = new Set(await readdir(tarballDirectory));
        const result = await runPnpm(
          ["pack", "--pack-destination", tarballDirectory],
          packageRoot,
          { label: `pack ${packageSpec.name}` },
        );
        expectSuccessfulPackageChild(result, `pack ${packageSpec.name}`);
        const newTarballs = (await readdir(tarballDirectory)).filter(
          (entry) => !before.has(entry) && entry.endsWith(".tgz"),
        );
        expect(newTarballs, `one tarball for ${packageSpec.name}`).toHaveLength(1);
        tarballs.set(packageSpec.name, join(tarballDirectory, newTarballs[0]));
      }

      const repositoryLicense = await readFile(
        join(repositoryRoot, "LICENSE"),
        "utf8",
      );
      const repositoryNotice = await readFile(
        join(repositoryRoot, "NOTICE"),
        "utf8",
      );
      for (const packageSpec of distributionPackages) {
        const tarball = tarballs.get(packageSpec.name);
        const label = `inspect ${packageSpec.name}`;
        const entries = await tarEntries(tarball, cleanRoom, `${label} manifest`);
        expect(new Set(entries).size, `${label} duplicate entries`).toBe(
          entries.length,
        );
        expect(entries).toEqual(
          expect.arrayContaining([
            "package/package.json",
            "package/LICENSE",
            "package/NOTICE",
            ...packageSpec.requiredDistFiles.map((file) => `package/${file}`),
            ...(packageSpec.requiredRootFiles ?? []).map(
              (file) => `package/${file}`,
            ),
          ]),
        );
        const unexpectedEntries = entries.filter((entry) => {
          if (
            entry === "package/" ||
            entry === "package/dist" ||
            entry === "package/LICENSE" ||
            entry === "package/NOTICE" ||
            entry === "package/README.md" ||
            entry === "package/package.json"
          ) {
            return false;
          }
          return !entry.startsWith("package/dist/");
        });
        expect(unexpectedEntries, `${label} package file allowlist`).toEqual([]);
        expect(
          entries.some((entry) =>
            /(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|\.eden|\.wrangler)/u.test(
              entry,
            ),
          ),
          `${label} generated project files`,
        ).toBe(false);
        expect(
          entries.filter((entry) =>
            /\.map$|\.tsbuildinfo$|^package\/(?:src|test|node_modules)\//u.test(
              entry,
            ),
          ),
          `${label} generated/source exclusions`,
        ).toEqual([]);
        for (const file of packageSpec.requiredDistFiles) {
          const content = await tarMember(
            tarball,
            `package/${file}`,
            cleanRoom,
            `${label} ${file}`,
          );
          expect(content.length, `${label} ${file} content`).toBeGreaterThan(0);
        }

        const packageJson = JSON.parse(
          await tarMember(tarball, "package/package.json", cleanRoom, label),
        );
        expect(packageJson.name).toBe(packageSpec.name);
        expect(packageJson.version).toBe(releaseVersion);
        expect(packageJson.private ?? false).toBe(false);
        expect(packageJson.license).toBe("Apache-2.0");
        expect(packageJson.bin).toEqual(packageSpec.bin);
        if (packageSpec.dependencies !== undefined) {
          expect(packageJson.dependencies).toEqual(packageSpec.dependencies);
        }
        if (packageSpec.awsRuntimeClients === true) {
          expect(packageJson.peerDependencies, `${label} peers`).toBeUndefined();
          expect(packageJson.peerDependenciesMeta, `${label} peer meta`).toBeUndefined();
          const sdkDev = Object.keys(packageJson.devDependencies ?? {}).filter((name) => name.startsWith("@aws-sdk/"));
          expect(sdkDev, `${label} AWS clients are runtime dependencies, never development ones`).toEqual([]);
          for (const [name, version] of Object.entries(packageJson.dependencies)) {
            if (name.startsWith("@aws-sdk/") || name.startsWith("@smithy/")) {
              expect(version, `${label} exact pin ${name}`).toMatch(/^\d+\.\d+\.\d+$/u);
            }
          }
        }
        for (const section of [
          "dependencies",
          "optionalDependencies",
          "peerDependencies",
          "devDependencies",
        ]) {
          for (const [dependency, spec] of Object.entries(
            packageJson[section] ?? {},
          )) {
            expect(spec, `${label} ${section}.${dependency}`).toEqual(
              expect.any(String),
            );
            expect(
              spec,
              `${label} ${section}.${dependency} npm closure`,
            ).not.toMatch(/^(?:workspace:|file:|link:|\.{1,2}\/|\/)/u);
          }
        }
        await expect(
          tarMember(tarball, "package/LICENSE", cleanRoom, `${label} LICENSE`),
        ).resolves.toBe(repositoryLicense);
        await expect(
          tarMember(tarball, "package/NOTICE", cleanRoom, `${label} NOTICE`),
        ).resolves.toBe(repositoryNotice);
      }

      expect(npmEntrypoint, "npm is required for the installer proof").toBeDefined();
      const npmConsumer = await mkdtemp(join(cleanRoom, "npm-consumer-"));
      await writeTarballConsumerManifest(
        npmConsumer,
        "eden-distribution-npm-consumer",
        tarballs,
      );
      const npmInstall = await runNpm(
        ["install", "--ignore-scripts", "--no-audit", "--no-fund"],
        npmConsumer,
        { label: "npm local tarball install" },
      );
      expectSuccessfulPackageChild(npmInstall, "npm local tarball install");
      const npmHelp = await runInstalledEden(
        npmConsumer,
        ["--help"],
        "npm installed eden help",
      );
      expect(npmHelp.stdout).toContain("Usage: eden <command>");
      expect(existsSync(join(npmConsumer, "node_modules", "@moinulmoin", "eden-world-cloudflare"))).toBe(false);
      await expectInstalledControlCalls(npmConsumer);
      const awsHome = await mkdtemp(join(cleanRoom, "aws-home-"));
      // The small-server AWS target ships its STS and Lightsail clients as normal runtime dependencies: the
      // install carries them, nothing else has to be installed, and no AWS SDK directory may be missing.
      for (const client of ["client-lightsail", "client-sts", "credential-provider-ini", "credential-provider-node"]) {
        expect(
          existsSync(join(npmConsumer, "node_modules", "@aws-sdk", client, "package.json")),
          `npm installed @aws-sdk/${client}`,
        ).toBe(true);
      }
      const runAwsCli = async (consumer, args, label, { inConsumer = false } = {}) => {
        const project = inConsumer ? consumer : await mkdtemp(join(cleanRoom, "aws-project-"));
        const { packageEntryPath } = await packageBin(consumer, label);
        const result = await runPnpm(
          [packageEntryPath, ...args],
          project,
          { file: process.execPath, label, env: { PATH: process.env.PATH, HOME: awsHome, AWS_EC2_METADATA_DISABLED: "true", EDEN_TELEMETRY: "0" } },
        );
        expectNoReservations(label);
        expect(result.code, outcomeDiagnostic(result, label)).toBe(1);
        expect(result.stderr, label).toBe("");
        expect(result.stdout.trimEnd().split("\n"), label).toHaveLength(1);
        return JSON.parse(result.stdout);
      };

      // The retired Fargate target is refused before anything is built or created: the --aws-config flag fires the
      // refusal with the exact replacement command, even in a project with no state at all.
      const legacyFlag = await runAwsCli(npmConsumer,
        ["destroy", "--target", "aws", "--project", ".", "--env", "preview", "--name", "probe", "--aws-config", "aws.json", "--json"],
        "npm installed AWS --aws-config refusal");
      expect(legacyFlag).toMatchObject({
        command: "eden destroy", ok: false,
        error: { code: "EVE_AWS_LEGACY_TARGET", source: "aws" },
      });
      // The replacement command is a 0.18.0 invocation with every value left to the caller, plus the
      // immutable 0.18.0 documentation link.
      expect(legacyFlag.error.remediation).toContain(
        "npx @moinulmoin/eden@0.18.0 destroy --target aws --aws-config <aws-config> --project <project> --env <env> --name <name>");
      expect(legacyFlag.error.remediation).toContain("https://github.com/moinulmoin/eden/blob/v0.18.0/docs/aws.md");
      expect(legacyFlag.error.message).toContain("billing");

      // Legacy Fargate state in the project is refused the same way before any credential lookup or AWS call.
      const legacyProject = await mkdtemp(join(cleanRoom, "aws-legacy-project-"));
      await mkdir(join(legacyProject, ".eden", "eve-deploy", "providers", "aws"), { recursive: true });
      await writeFile(join(legacyProject, ".eden", "eve-deploy", "providers", "aws", "target.json"), "{}");
      const legacyState = await runPnpm(
        [join(npmConsumer, "node_modules", "@moinulmoin", "eden", "dist", "index.js"),
          "destroy", "--target", "aws", "--env", "preview", "--name", "probe", "--json"],
        legacyProject,
        { file: process.execPath, label: "npm installed AWS legacy-state refusal",
          env: { PATH: process.env.PATH, HOME: awsHome, AWS_EC2_METADATA_DISABLED: "true", EDEN_TELEMETRY: "0" } },
      );
      expectNoReservations("npm installed AWS legacy-state refusal");
      expect(legacyState.code, outcomeDiagnostic(legacyState, "npm installed AWS legacy-state refusal")).toBe(1);
      expect(JSON.parse(legacyState.stdout)).toMatchObject({ ok: false, error: { code: "EVE_AWS_LEGACY_TARGET" } });

      // Without credentials the command stops at AWS access after loading the shipped clients — proof the import
      // chain works in the installed package. Nothing reaches AWS, and the command never asks for an SDK install.
      // --delete-data is present because input validation precedes the credential lookup by design.
      const access = await runAwsCli(npmConsumer,
        ["destroy", "--target", "aws", "--project", ".", "--env", "preview", "--name", "probe", "--region", "us-east-1", "--delete-data", "--json"],
        "npm installed AWS entry without credentials");
      expect(access.error?.code, JSON.stringify(access.error)).toMatch(/^EVE_LS_ACCESS_FAILED$/u);
      expect(JSON.stringify(access)).not.toContain("EVE_AWS_SDK_MISSING");
      expect(JSON.stringify(access)).not.toContain("npm install");
      const pnpmConsumer = await mkdtemp(join(cleanRoom, "pnpm-consumer-"));
      await writeTarballConsumerManifest(
        pnpmConsumer,
        "eden-distribution-pnpm-consumer",
        tarballs,
      );
      await writePnpmOverrides(pnpmConsumer, tarballs);
      const pnpmInstall = await runPnpm(
        ["install", "--prefer-offline", "--ignore-scripts"],
        pnpmConsumer,
        { label: "pnpm tarball install" },
      );
      expectSuccessfulPackageChild(pnpmInstall, "pnpm tarball install");
      const pnpmHelp = await runInstalledEden(
        pnpmConsumer,
        ["--help"],
        "pnpm installed eden help",
      );
      expect(pnpmHelp.stdout).toContain("Usage: eden <command>");
      expect(bunEntrypoint, "Bun is required for the installer proof").toBeDefined();
      const bunConsumer = await mkdtemp(join(cleanRoom, "bun-consumer-"));
      await writeTarballConsumerManifest(
        bunConsumer,
        "eden-distribution-bun-consumer",
        tarballs,
      );
      const bunInstall = await runPnpm(
        ["install", "--no-progress", "--ignore-scripts"],
        bunConsumer,
        {
          file: bunEntrypoint,
          label: "bun local tarball install",
        },
      );
      expectSuccessfulPackageChild(bunInstall, "bun local tarball install");
      const bunHelp = await runInstalledEden(
        bunConsumer,
        ["--help"],
        "bun installed eden help",
      );
      expect(bunHelp.stdout).toContain("Usage: eden <command>");
    } finally {
      await rm(cleanRoom, { recursive: true, force: true });
      expectNoReservations("release package distribution");
    }
  },
  PACKAGE_TEST_SCRIPTS_TIMEOUT_MS,
);
