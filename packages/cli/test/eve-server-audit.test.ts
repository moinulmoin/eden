/**
 * The EDEN-139 audit fixes, asserted at the seams a user or operator observes:
 * one launch runs once even when its answer is lost, a retry of the unread
 * operation settles instead of running again, the public endpoint gates the
 * "deployed"/"restored" report, and ordinary env flags are not credential
 * leaks while a real leak is still caught.
 */
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";

import {
  fakeServer,
  runServerCommandThroughFake,
  serverTargetProjectHash,
  setActiveServerDispatch,
} from "./fixtures/server-fake.js";

vi.mock("../src/eve-server-ssh.js", async (original) => {
  const actual = await original<typeof import("../src/eve-server-ssh.js")>();
  return { ...actual, runEveServerCommand: runServerCommandThroughFake };
});

vi.mock("../src/eve-server-public.js", async (original) => {
  const actual = await original<typeof import("../src/eve-server-public.js")>();
  return { ...actual, verifyEveServerPublicEndpoint: vi.fn(async () => ({ ok: true })) };
});

vi.mock("../src/eve-candidate.js", async (original) => {
  const actual = await original<typeof import("../src/eve-candidate.js")>();
  return {
    ...actual,
    checkEveCandidateInputs: async (request: { envFile?: string }, options: {
      runtimeConfigLoader?: (path: string, cwd: string) => Promise<unknown>;
    }) => ({
      runtimeConfig: request.envFile === undefined || options.runtimeConfigLoader === undefined
        ? undefined
        : await options.runtimeConfigLoader(request.envFile, "/"),
      checks: [],
      warnings: [],
    }),
    buildEveCandidate: async () => ({
      packaging: {
        candidate: {
          generationRoot: "/fake/generation",
          snapshotRoot: "/fake/snapshot",
        },
        deployable: true,
      },
      discardPackagingImage: async () => undefined,
      nodeImage: "node:24",
    }),
    readCompiledAgent: async () => ({ world: "@workflow/world-postgres" }),
    checkEveWorldPairing: async () => ({ status: "passed" }),
    readInstalledManifest: async () => ({ version: "5.9.0" }),
  };
});

vi.mock("../src/eve-docker-postgres.js", async (original) => {
  const actual = await original<typeof import("../src/eve-docker-postgres.js")>();
  return {
    ...actual,
    withEveDockerPostgresProbe: async (
      _socket: unknown, _root: unknown, _evidence: unknown,
      run: (probe: { network: string; postgresUrl: string }) => Promise<unknown>,
    ) => run({ network: "fake", postgresUrl: "postgres://fake" }),
  };
});

vi.mock("../src/eve-runtime-image.js", async (original) => {
  const actual = await original<typeof import("../src/eve-runtime-image.js")>();
  return {
    ...actual,
    buildEveRuntimeImage: async () => ({
      deployable: true,
      checks: [],
      cleanup: {
        verified: true,
        imageIdentity: "exact",
        bootContainerRemoved: true,
        imageRetained: true,
      },
      image: { imageId: "sha256:aa168a16a16b09b4ae6daf5416de7f00a16f0a16a16a16a16a16a16a16a16a16" },
    }),
    discardEveRuntimeImage: async () => true,
    revalidateEveRuntimeCandidate: async () => undefined,
  };
});

vi.mock("../src/eve-packaging.js", async (original) => {
  const actual = await original<typeof import("../src/eve-packaging.js")>();
  return {
    ...actual,
    createDockerEveProjectBuilder: () => ({}),
    eveDockerHostArgs: () => [],
    pinnedEveDockerEnvironment: () => ({}),
    revalidateEveProjectCandidateInputs: async () => undefined,
  };
});

vi.mock("../src/eve-docker-engine.js", async (original) => {
  const actual = await original<typeof import("../src/eve-docker-engine.js")>();
  return {
    ...actual,
    selectDockerEngine: async () => ({
      id: "fake-engine",
      socket: "unix:///fake.sock",
      assertPinned: async () => undefined,
      read: async () => "1048576\n",
    }),
  };
});

const { runEveServerCommand } = await import("../src/eve-server-command.js");
const { verifyEveServerPublicEndpoint } = await import("../src/eve-server-public.js");

let scratch: string | undefined;

async function workspace(token = "unit-test-secret-token"): Promise<{ cwd: string; projectRoot: string; envFile: string }> {
  scratch = await mkdtemp(join(tmpdir(), "edensrv-audit-"));
  const projectRoot = join(scratch, "project");
  await mkdir(projectRoot, { recursive: true });
  const envFile = join(scratch, "agent.env");
  await writeFile(envFile, `EVE_COMPAT_AUTH_TOKEN=${token}\n`);
  return { cwd: scratch, projectRoot, envFile };
}

afterEach(async () => {
  setActiveServerDispatch(undefined);
  if (scratch !== undefined) {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    scratch = undefined;
  }
});

function deployedFake(ws: { projectRoot: string }, options: Parameters<typeof fakeServer>[0] = {}) {
  return fakeServer({
    ...options,
    target: {
      project: serverTargetProjectHash(ws.projectRoot),
      name: "proof-agent",
      environment: "production",
    },
  });
}

function pendingFileOf(ws: { projectRoot: string }): string {
  return join(ws.projectRoot, ".eden", "eve-deploy", "providers", "server", "targets", "production-proof-agent", "server-pending.json");
}

async function restore(ws: { cwd: string; projectRoot: string; envFile: string }, connect: Parameters<typeof runEveServerCommand>[0]["connect"]) {
  return runEveServerCommand({
    command: "restore",
    connect,
    cwd: ws.cwd,
    projectRoot: ws.projectRoot,
    name: "proof-agent",
    environment: "production",
  });
}

async function deploy(ws: { cwd: string; projectRoot: string; envFile: string }, connect: Parameters<typeof runEveServerCommand>[0]["connect"], tokenlessEnv?: string) {
  return runEveServerCommand({
    command: "deploy",
    connect,
    cwd: ws.cwd,
    projectRoot: ws.projectRoot,
    name: "proof-agent",
    environment: "production",
    envFile: tokenlessEnv ?? ws.envFile,
  });
}

test("a lost launch reply never runs the operation twice: the answer is settled by reading", { timeout: 60_000 }, async () => {
  const ws = await workspace();
  const fake = deployedFake(ws, {
    loseReplyOnInclude: "eden-op-run.sh",
    provenPairs: ["/srv/eden/backups/p1"],
  });
  const result = await restore(ws, fake.connect);
  expect(result.ok).toBe(true);
  expect(result.restore?.pair).toBe("/srv/eden/backups/p1");
  // Exactly one launch left the laptop, and it ran once.
  expect(fake.state.launches.length).toBe(1);
});

test("a retry of the restore whose answer was never read settles it instead of wiping again", { timeout: 60_000 }, async () => {
  const ws = await workspace();
  // The first invocation's restore completed server-side and its answer was
  // read — to simulate a crash after completion but before delivery, the
  // pending file is planted back, exactly as a killed CLI leaves it.
  const fake = deployedFake(ws, { provenPairs: ["/srv/eden/backups/p1"] });
  const first = await restore(ws, fake.connect);
  expect(first.ok).toBe(true);
  const launchesAfterFirst = fake.state.launches.length;
  const nonce = fake.state.launches[launchesAfterFirst - 1] as string;
  const pendingPath = pendingFileOf(ws);
  await mkdir(join(pendingPath, ".."), { recursive: true }).catch(() => undefined);
  await writeFile(pendingPath, JSON.stringify({ operation: "restore", nonce, args: ["/srv/eden/backups/p1"] }) + "\n");

  const retry = await restore(ws, fake.connect);
  expect(retry.ok).toBe(true);
  expect(retry.restore?.pair).toBe("/srv/eden/backups/p1");
  // No new launch: the completed restore was settled from the record, never re-wiped.
  expect(fake.state.launches.length).toBe(launchesAfterFirst);
  // The pending record is consumed.
  await expect(readFile(pendingPath, "utf8")).rejects.toThrow();
});

test("a restore the user asks for anew still runs after the settled one", { timeout: 60_000 }, async () => {
  const ws = await workspace();
  const fake = deployedFake(ws, { provenPairs: ["/srv/eden/backups/p1"] });
  const first = await restore(ws, fake.connect);
  expect(first.ok).toBe(true);
  // No pending file (the first answer was delivered): a fresh restore launches fresh.
  const retry = await restore(ws, fake.connect);
  expect(retry.ok).toBe(true);
  expect(fake.state.launches.length).toBe(2);
});

test("a retry attaches to the restore still running on the server", { timeout: 60_000 }, async () => {
  const ws = await workspace();
  const fake = deployedFake(ws, { provenPairs: ["/srv/eden/backups/p1"] });
  const first = await restore(ws, fake.connect);
  expect(first.ok).toBe(true);
  const launchesAfterFirst = fake.state.launches.length;
  const nonce = fake.state.launches[launchesAfterFirst - 1] as string;
  // This time the operation is planted mid-flight: no result in the record.
  const resultLines = fake.state.recordLines.filter((line) => line.startsWith("result="));
  fake.state.recordLines.splice(0, fake.state.recordLines.length,
    ...fake.state.recordLines.filter((line) => !line.startsWith("result=")));
  void resultLines;
  const pendingPath = pendingFileOf(ws);
  await mkdir(join(pendingPath, ".."), { recursive: true }).catch(() => undefined);
  await writeFile(pendingPath, JSON.stringify({ operation: "restore", nonce, args: ["/srv/eden/backups/p1"] }) + "\n");

  const retry = await restore(ws, fake.connect);
  expect(retry.ok).toBe(true);
  // The retry attached and watched the same nonce to its terminal result.
  expect(fake.state.launches.length).toBe(launchesAfterFirst);
});

test("a completed operation that fails public verification reports honestly and never replays", { timeout: 60_000 }, async () => {
  const ws = await workspace();
  vi.mocked(verifyEveServerPublicEndpoint).mockResolvedValueOnce({ ok: false, reason: "ECONNREFUSED: connect refused" });
  const fake = deployedFake(ws, { provenPairs: ["/srv/eden/backups/p1"] });
  const result = await restore(ws, fake.connect);
  expect(result.ok).toBe(false);
  expect(result.error?.code).toBe("EVE_SERVER_PUBLIC_UNVERIFIED");
  expect(result.error?.message).toContain("completed");
  expect(result.error?.message).toContain("ECONNREFUSED");
  // The operation itself ran exactly once and is settled: the failure added no launch.
  expect(fake.state.launches.length).toBe(1);
});

test("the deploy report carries the public proof check", { timeout: 60_000 }, async () => {
  const ws = await workspace();
  const fake = deployedFake(ws);
  const result = await deploy(ws, fake.connect);
  if (!result.ok) console.log("DEPLOY-FAIL:", result.error?.code, result.error?.message, "| remediation:", result.error?.remediation);
  expect(result.ok).toBe(true);
  expect(result.checks.some((item) => item.id === "SERVER-PUBLIC")).toBe(true);
  expect(vi.mocked(verifyEveServerPublicEndpoint)).toHaveBeenCalled();
});

test("FEATURE_ENABLED=1 is not a credential leak on a successful deploy", { timeout: 60_000 }, async () => {
  const scratchRoot = await mkdtemp(join(tmpdir(), "edensrv-audit-env-"));
  const projectRoot = join(scratchRoot, "project");
  await mkdir(projectRoot, { recursive: true });
  const envFile = join(scratchRoot, "agent.env");
  await writeFile(envFile, "EVE_COMPAT_AUTH_TOKEN=unit-test-secret-token\nFEATURE_ENABLED=1\n");
  scratch = scratchRoot;
  const ws = { cwd: scratchRoot, projectRoot, envFile };
  const fake = fakeServer({
    target: {
      project: serverTargetProjectHash(ws.projectRoot),
      name: "proof-agent",
      environment: "production",
    },
    // The record carries typed counters and statuses, exactly like a real run.
    recordExtra: ["eve-containers=1", "phase=done"],
  });
  const result = await deploy(ws, fake.connect);
  expect(result.ok).toBe(true);
  expect(result.error?.code ?? "").not.toBe("EVE_SERVER_SECRET_LEAK");
});

test("a real secret inside free text is still caught", { timeout: 60_000 }, async () => {
  const token = "unit-test-secret-token";
  const ws = await workspace(token);
  const fake = deployedFake(ws, {
    // A docker error detail echoes a runtime value: free text, the only place
    // a leak can appear, and the one place the check scans.
    recordExtra: [`failure-detail=create: ${token} rejected`],
  });
  const result = await deploy(ws, fake.connect);
  expect(result.ok).toBe(false);
  expect(result.error?.code).toBe("EVE_SERVER_SECRET_LEAK");
});
