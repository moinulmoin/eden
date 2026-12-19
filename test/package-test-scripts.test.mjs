import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { accessSync, constants, existsSync } from "node:fs";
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
      "dist/sandbox-docker/broker.Dockerfile", "dist/sandbox-docker/worker.Dockerfile",
      "dist/sandbox-docker/worker-init.c", "dist/sandbox-docker/relay.mjs", "dist/sandbox-docker/sockets.mjs",
      "dist/docker-sandbox-egress/Dockerfile", "dist/docker-sandbox-egress/policy.mjs",
      "dist/docker-sandbox-egress/proxy.mjs", "dist/docker-sandbox-egress/relay.mjs", "dist/docker-sandbox-egress/sockets.mjs",
    ],
    requiredRootFiles: ["README.md"],
    dependencies: {
      "@moinulmoin/eden-runtime-cloudflare": releaseVersion,
      cf: expect.any(String),
    },
    awsSdkPins: 14,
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
async function writeTarballConsumerManifest(
  root,
  name,
  tarballs,
  {
    npmOverrides = false,
    localOverrides = false,
  } = {},
) {
  const dependencies = localTarballSpecs(root, tarballs);
  const manifest = {
    name,
    private: true,
    type: "module",
    dependencies,
    ...(npmOverrides || localOverrides
      ? {
          overrides: localOverrides
            ? dependencies
            : Object.fromEntries(
                Object.keys(dependencies).map((packageName) => [
                  packageName,
                  `$${packageName}`,
                ]),
              ),
        }
      : {}),
  };
  await writeFile(
    join(root, "package.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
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

test.sequential(
  "workspace package test scripts run from their own directories",
  async () => {
    for (const directory of workspacePackageDirectories) {
      const packageJson = JSON.parse(
        await readFile(join(repositoryRoot, directory, "package.json"), "utf8"),
      );
      expect(packageJson.scripts.test).toContain("--maxWorkers=1");

      const result = await runPnpm(
        ["run", "test"],
        join(repositoryRoot, directory),
      );
      expectSuccessfulPackageChild(result, directory);
    }
  },
  PACKAGE_TEST_SCRIPTS_TIMEOUT_MS,
);

test.sequential(
  "the runtime test script works through a workspace filter",
  async () => {
    const result = await runPnpm(
      ["--filter", "@moinulmoin/eden-runtime-cloudflare", "run", "test"],
      repositoryRoot,
      { timeoutMs: PACKAGE_TEST_PROCESS_TIMEOUT_MS },
    );
    expectSuccessfulPackageChild(result, "@moinulmoin/eden-runtime-cloudflare filter");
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
      let awsSdkPins = [];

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
        if (packageSpec.awsSdkPins !== undefined) {
          expect(packageJson.peerDependencies, `${label} peers`).toBeUndefined();
          expect(packageJson.peerDependenciesMeta, `${label} peer meta`).toBeUndefined();
          const sdk = Object.entries(packageJson.devDependencies).filter(([name]) => name.startsWith("@aws-sdk/"));
          expect(sdk, `${label} tested AWS SDK pins`).toHaveLength(packageSpec.awsSdkPins);
          for (const [name, version] of sdk) expect(version, name).toMatch(/^\d+\.\d+\.\d+$/u);
          awsSdkPins = sdk;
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
        { npmOverrides: true },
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
      expect(existsSync(join(npmConsumer, "node_modules", "@aws-sdk")), "npm installed no AWS SDK").toBe(false);
      const awsHome = await mkdtemp(join(cleanRoom, "aws-home-"));
      const runAwsEntry = async (consumer, label, json = true) => {
        const project = await mkdtemp(join(cleanRoom, "aws-project-"));
        await writeFile(join(project, "aws.json"), JSON.stringify({
          account: "123456789012", region: "us-east-1", vpc: "vpc-11223344", subnets: ["subnet-11223344", "subnet-55667788"],
          hostname: "eve.example.test", certificateArn: "arn:aws:acm:us-east-1:123456789012:certificate/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        }));
        const entry = join(consumer, "node_modules", "@moinulmoin", "eden", "dist", "eve-aws-cli.js");
        const argv = ["destroy", "--target", "aws", "--project", ".", "--env", "preview", "--name", "probe", "--aws-config", "aws.json"];
        const result = await runPnpm(
          ["--input-type=module", "-e", `process.exitCode = await (await import(${JSON.stringify(entry)})).runEveAwsCli(${JSON.stringify([...argv, ...(json ? ["--json"] : [])])});`],
          project,
          { file: process.execPath, label, env: { PATH: process.env.PATH, HOME: awsHome, AWS_EC2_METADATA_DISABLED: "true", EDEN_TELEMETRY: "0" } },
        );
        expectNoReservations(label);
        expect(result.code, outcomeDiagnostic(result, label)).toBe(1);
        if (!json) return result;
        expect(result.stderr, label).toBe("");
        expect(result.stdout.trimEnd().split("\n"), label).toHaveLength(1);
        return JSON.parse(result.stdout);
      };
      const install = `npm install --global @moinulmoin/eden@${releaseVersion} ${awsSdkPins.map((pin) => pin.join("@")).join(" ")},`;
      expect(await runAwsEntry(npmConsumer, "npm installed AWS entry without the SDK")).toMatchObject({
        command: "eden destroy", ok: false, target: "aws", warnings: [],
        checks: [{ id: "AWS-ACCESS", status: "failed" }],
        error: { code: "EVE_AWS_SDK_MISSING", source: "aws", remediation: expect.stringContaining(install) },
      });

      // A project that pins its own AWS SDK still installs Eden; Eden resolves the project's copy.
      const [, testedAcm] = awsSdkPins.find(([name]) => name === "@aws-sdk/client-acm");
      const sdkConsumer = await mkdtemp(join(cleanRoom, "npm-sdk-consumer-"));
      await writeTarballConsumerManifest(sdkConsumer, "eden-distribution-npm-sdk-consumer", tarballs, { npmOverrides: true });
      const sdkManifest = JSON.parse(await readFile(join(sdkConsumer, "package.json"), "utf8"));
      sdkManifest.dependencies["@aws-sdk/client-acm"] = "3.1182.0";
      await writeFile(join(sdkConsumer, "package.json"), JSON.stringify(sdkManifest));
      expectSuccessfulPackageChild(await runNpm(
        ["install", "--ignore-scripts", "--no-audit", "--no-fund"], sdkConsumer, { label: "npm install beside a pinned AWS SDK" },
      ), "npm install beside a pinned AWS SDK");
      const older = await runAwsEntry(sdkConsumer, "AWS entry with an older AWS SDK");
      expect(older.error).toMatchObject({ code: "EVE_AWS_SDK_MISSING", remediation: expect.stringContaining(install) });
      expect(older.error.message).toContain(`@aws-sdk/client-acm 3.1182.0 is older than the tested ${testedAcm}`);

      // A newer SDK runs with a warning; with no credentials the command stops at AWS access.
      expectSuccessfulPackageChild(await runNpm(
        ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--save-exact", `@aws-sdk/client-acm@>${testedAcm} <4`,
          ...awsSdkPins.filter(([name]) => name !== "@aws-sdk/client-acm").map((pin) => pin.join("@"))],
        sdkConsumer, { label: "npm install a newer AWS SDK" },
      ), "npm install a newer AWS SDK");
      const untested = await runAwsEntry(sdkConsumer, "AWS entry with a newer AWS SDK");
      expect(untested).toMatchObject({
        ok: false,
        warnings: [{ id: "EVE_AWS_SDK_UNTESTED", remediation: expect.stringContaining(install.slice(0, -1)) }],
        error: { code: "EVE_AWS_ACCESS_FAILED", diagnostics: [{ code: "AWS-CREDENTIALS-UNAVAILABLE" }] },
      });
      expect(untested.warnings[0].message).toMatch(/^1 of 14 AWS SDK packages are newer than the versions Eden was tested with: @aws-sdk\/client-acm 3\.\d+\.\d+\.$/u);
      const untestedText = await runAwsEntry(sdkConsumer, "AWS entry with a newer AWS SDK, text", false);
      expect(untestedText.stdout).toBe("");
      expect(untestedText.stderr).toContain("! EVE_AWS_SDK_UNTESTED — 1 of 14 AWS SDK packages are newer");
      expect(untestedText.stderr).toContain("EVE_AWS_ACCESS_FAILED");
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
        { localOverrides: true },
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
