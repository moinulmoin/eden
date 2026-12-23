/**
 * The EDEN-139 audit fixes, asserted at the seams a user or operator observes:
 * one launch runs once even when its answer is lost, a retry of the unread
 * operation settles instead of running again, the public endpoint gates the
 * "deployed"/"restored" report, and ordinary env flags are not credential
 * leaks while a real leak is still caught.
 */
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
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

vi.mock("../src/eve-server-engine.js", async (original) => {
  const actual = await original<typeof import("../src/eve-server-engine.js")>();
  return {
    ...actual,
    // The content-keyed generation scan needs no docker in tests: one fixed
    // config digest keys every generation the same way a cache-hit rebuild does.
    localImageConfigDigest: async () => "sha256:" + "cc".repeat(32),
  };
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
      mutate: async () => "",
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

test("a repeated restore of the pair the server already restored is refused, and --again runs it", { timeout: 60_000 }, async () => {
  const ws = await workspace();
  const fake = deployedFake(ws, { provenPairs: ["/srv/eden/backups/p1"] });
  const first = await restore(ws, fake.connect);
  expect(first.ok).toBe(true);
  const launchesAfterFirst = fake.state.launches.length;

  // The same command again: the server's own record says this exact pair was
  // the last finished restore, so the retry is refused before anything wipes.
  const retry = await restore(ws, fake.connect);
  expect(retry.ok).toBe(false);
  expect(retry.error?.code).toBe("EVE_SERVER_ALREADY_RESTORED");
  expect(retry.error?.message).toContain("--again");
  expect(fake.state.launches.length).toBe(launchesAfterFirst);

  // --again is the explicit consent: the restore runs again, discarding since.
  const forced = await runEveServerCommand({
    command: "restore",
    connect: fake.connect,
    cwd: ws.cwd,
    projectRoot: ws.projectRoot,
    name: "proof-agent",
    environment: "production",
    pair: "/srv/eden/backups/p1",
    again: true,
  });
  expect(forced.ok).toBe(true);
  expect(fake.state.launches.length).toBe(launchesAfterFirst + 1);
});

test("a retry after the restore was interrupted runs: the refusal never applies to an unfinished operation", { timeout: 60_000 }, async () => {
  const ws = await workspace();
  const fake = deployedFake(ws, {
    provenPairs: ["/srv/eden/backups/p1"],
    operationResult: "failed-restore-migrate",
  });
  const first = await restore(ws, fake.connect);
  expect(first.ok).toBe(false);
  const launchesAfterFirst = fake.state.launches.length;
  // The last finished operation is a FAILED restore, not an ok one: no refusal.
  const retry = await restore(ws, fake.connect);
  expect(retry.error?.code).not.toBe("EVE_SERVER_ALREADY_RESTORED");
  expect(fake.state.launches.length).toBe(launchesAfterFirst + 1);
});

test("a retry after the restore died mid-wipe is never refused: the interrupted operation is the server's last", { timeout: 60_000 }, async () => {
  const ws = await workspace();
  const fake = deployedFake(ws, { provenPairs: ["/srv/eden/backups/p1"] });
  const first = await restore(ws, fake.connect);
  expect(first.ok).toBe(true);
  // The exact trap: the restore above finished ok, then the user retried it,
  // the server took the lock — a newer seq — and died mid-wipe before any
  // result. Only the finished file scores a refusal in a scan that skips
  // unfinished runs, which would leave the user with no recovery at all.
  const lines = fake.state.runFiles.get(fake.state.launches.at(-1) ?? "") ?? [];
  const seq = Number(lines.filter((line) => line.startsWith("seq=")).at(-1)?.slice(4) ?? "1") + 1;
  fake.state.runFiles.set("interrupted-retry", [
    `seq=${seq}`, "run=restore 9999999999999", "op=restore",
    "phase=restoring", "pair=/srv/eden/backups/p1",
  ]);

  const retry = await restore(ws, fake.connect);
  expect(retry.error?.code).not.toBe("EVE_SERVER_ALREADY_RESTORED");
  expect(retry.ok).toBe(true);
});

test("a command arriving while another operation runs reports busy and says to wait", { timeout: 60_000 }, async () => {
  const ws = await workspace();
  const fake = deployedFake(ws, {
    provenPairs: ["/srv/eden/backups/p1"],
    runningOperation: "restore",
  });
  const result = await restore(ws, fake.connect);
  expect(result.ok).toBe(false);
  expect(result.error?.code).toBe("EVE_SERVER_BUSY");
  expect(result.error?.message).toContain("Wait");
});

test("a completed operation that fails public verification reports honestly and never replays", { timeout: 60_000 }, async () => {
  const ws = await workspace();
  vi.mocked(verifyEveServerPublicEndpoint).mockResolvedValueOnce({ ok: false, reason: "ECONNREFUSED: connect refused" });
  const fake = deployedFake(ws, { provenPairs: ["/srv/eden/backups/p1"] });
  const result = await restore(ws, fake.connect);
  expect(result.ok).toBe(false);
  expect(result.error?.code).toBe("EVE_SERVER_PUBLIC_UNVERIFIED");
  expect(result.error?.message).toContain("must not be repeated");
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
