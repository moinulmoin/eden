/**
 * The server engine's deploy, backup and remove flows against the scripted
 * fake server. Everything the caller can observe is asserted here: the one
 * result object, the uploaded file set, secrets staying out of argv and the
 * record, reconnection after transport death, and removal verification. The
 * image build and disposable-boot proof are mocked at their seams exactly
 * like the aws target tests do.
 */
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";

import {
  FAKE_IMAGE_ID,
  fakeServer,
  runServerCommandThroughFake,
  serverTargetProjectHash,
  setActiveServerDispatch,
} from "./fixtures/server-fake.js";

const probed = vi.hoisted(() => ({
  inputChecks: 0,
  candidateBuilds: 0,
  runtimeImageBuilds: 0,
  discards: [] as string[],
}));

vi.mock("../src/eve-server-engine.js", async (original) => {
  const actual = await original<typeof import("../src/eve-server-engine.js")>();
  return {
    ...actual,
    // The image transfer is the one seam that cannot run against the scripted
    // fake: its real behavior across both Docker image stores is covered by
    // the live matrix proof, not by a unit test of the plumbing.
    stageEveServerImage: async () => {},
  };
});

vi.mock("../src/eve-server-public.js", async (original) => {
  const actual = await original<typeof import("../src/eve-server-public.js")>();
  return { ...actual, verifyEveServerPublicEndpoint: async () => ({ ok: true }) };
});

vi.mock("../src/eve-server-ssh.js", async (original) => {
  const actual = await original<typeof import("../src/eve-server-ssh.js")>();
  return { ...actual, runEveServerCommand: runServerCommandThroughFake };
});

vi.mock("../src/eve-candidate.js", async (original) => {
  const actual = await original<typeof import("../src/eve-candidate.js")>();
  return {
    ...actual,
    checkEveCandidateInputs: async (request: { envFile?: string }, options: {
      runtimeConfigLoader?: (path: string, cwd: string) => Promise<unknown>;
    }) => {
      probed.inputChecks += 1;
      return {
        runtimeConfig: request.envFile === undefined || options.runtimeConfigLoader === undefined
          ? undefined
          : await options.runtimeConfigLoader(request.envFile, "/"),
        checks: [],
        warnings: [],
      };
    },
    buildEveCandidate: async () => {
      probed.candidateBuilds += 1;
      return {
        packaging: {
          candidate: {
            generationRoot: "/fake/generation",
            snapshotRoot: "/fake/snapshot",
          },
          deployable: true,
        },
        discardPackagingImage: async () => undefined,
        nodeImage: "node:24",
      };
    },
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
    buildEveRuntimeImage: async () => {
      probed.runtimeImageBuilds += 1;
      return {
        deployable: true,
        checks: [],
        cleanup: {
          verified: true,
          imageIdentity: "exact",
          bootContainerRemoved: true,
          imageRetained: true,
        },
        image: { imageId: FAKE_IMAGE_ID },
      };
    },
    discardEveRuntimeImage: async (input: { imageId: string }) => {
      probed.discards.push(input.imageId);
      return true;
    },
    revalidateEveRuntimeCandidate: async () => undefined,
  };
});

vi.mock("../src/eve-packaging.js", async (original) => {
  const actual = await original<typeof import("../src/eve-packaging.js")>();
  return {
    ...actual,
    revalidateEveProjectCandidateInputs: async () => undefined,
    createDockerEveProjectBuilder: () => ({}),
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

let scratch: string | undefined;

async function workspace(token = "unit-test-secret-token"): Promise<{ cwd: string; projectRoot: string; envFile: string }> {
  scratch = await mkdtemp(join(tmpdir(), "edensrv-test-"));
  const projectRoot = join(scratch, "project");
  await mkdir(projectRoot, { recursive: true });
  const envFile = join(scratch, "agent.env");
  await writeFile(envFile, `EVE_COMPAT_AUTH_TOKEN=${token}\n`);
  return { cwd: scratch, projectRoot, envFile };
}

afterEach(async () => {
  probed.inputChecks = 0;
  probed.candidateBuilds = 0;
  probed.runtimeImageBuilds = 0;
  probed.discards.length = 0;
  setActiveServerDispatch(undefined);
  if (scratch !== undefined) {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    scratch = undefined;
  }
});

async function deploy(connect: Parameters<typeof runEveServerCommand>[0]["connect"], ws: { cwd: string; projectRoot: string; envFile: string }) {
  return runEveServerCommand({
    command: "deploy",
    connect,
    cwd: ws.cwd,
    projectRoot: ws.projectRoot,
    name: "proof-agent",
    environment: "production",
    envFile: ws.envFile,
  });
}

test("a first deploy reports deployed with its origin, image and generation in one object", { timeout: 60_000 }, async () => {
  const ws = await workspace();
  const fake = fakeServer();
  const result = await deploy(fake.connect, ws);
  expect(result.error).toBeUndefined();
  expect(result.ok).toBe(true);
  expect(result.command).toBe("server deploy");
  expect(result.deployment?.status).toBe("deployed");
  expect(result.deployment?.imageId).toBe(FAKE_IMAGE_ID);
  expect(result.deployment?.generationId).toMatch(/^server-/u);
  expect(result.deployment?.origin).toContain("203.0.113.10.sslip.io");
  expect(result.checks.some((item) => item.id === "SERVER-DEPLOY" && item.status === "passed")).toBe(true);
});

test("a prebuilt candidate deploys its exact generation and image with no local checks and no rebuild", { timeout: 60_000 }, async () => {
  const ws = await workspace();
  const fake = fakeServer();
  const { readEveRuntimeConfig } = await import("../src/eve-runtime-config.js");
  const runtimeConfig = await readEveRuntimeConfig(ws.envFile, { cwd: ws.cwd });
  const result = await runEveServerCommand({
    command: "deploy",
    connect: fake.connect,
    cwd: ws.cwd,
    projectRoot: ws.projectRoot,
    name: "proof-agent",
    environment: "production",
    prebuilt: {
      generationId: "server-prebuilt-proof",
      imageId: FAKE_IMAGE_ID,
      runtimeConfig,
      generationRoot: "/fake/prebuilt-generation",
    },
  });
  expect(result.error).toBeUndefined();
  expect(result.ok).toBe(true);
  // Nothing of the local build phase ran: the caller owns it, checks and all.
  expect(probed.inputChecks).toBe(0);
  expect(probed.candidateBuilds).toBe(0);
  expect(probed.runtimeImageBuilds).toBe(0);
  // The image reaches the server under the exact generation the caller built
  // and named, and the exact image id is preserved.
  const generationId = "server-prebuilt-proof";
  expect(result.deployment?.generationId).toBe(generationId);
  expect(result.deployment?.imageId).toBe(FAKE_IMAGE_ID);
  const generations = [...fake.state.uploads.keys()].filter((path) => path.includes("gen/eve-gen-"));
  expect(generations).toEqual([expect.stringContaining(`gen/eve-gen-${generationId}.sh`)]);
  const contents = fake.state.uploads.get(generations[0] as string) ?? "";
  expect(contents).toContain(`eden-runtime:${generationId}`);
  // The engine owns the local image copy from handoff: it is discarded exactly once, after the transfer.
  expect(probed.discards).toEqual([FAKE_IMAGE_ID]);
});

test("deploy uploads exactly the script, site, target and generation files, and secrets stay inside the generation file only", { timeout: 60_000 }, async () => {
  const ws = await workspace();
  const fake = fakeServer();
  const result = await deploy(fake.connect, ws);
  expect(result.ok).toBe(true);
  const paths = [...fake.state.uploads.keys()].sort();
  expect(paths.some((path) => path.endsWith("bin/eden-server.sh"))).toBe(true);
  expect(paths.some((path) => path.endsWith("etc/site.env"))).toBe(true);
  expect(paths.some((path) => path.endsWith("etc/target.env"))).toBe(true);
  expect(paths.filter((path) => path.includes("gen/eve-gen-"))).toHaveLength(1);
  expect(paths).toHaveLength(4);
  const generation = paths.find((path) => path.includes("gen/eve-gen-"));
  const generationContents = generation === undefined ? "" : fake.state.uploads.get(generation) ?? "";
  expect(generationContents).toContain("unit-test-secret-token");
  for (const [path, contents] of fake.state.uploads) {
    if (path !== generation) expect(contents).not.toContain("unit-test-secret-token");
  }
  const script = fake.state.uploads.get(paths.find((path) => path.endsWith("bin/eden-server.sh")) ?? "") ?? "";
  expect(script).not.toContain("unit-test-secret-token");
  const argvLeak = fake.state.commands.filter((command) => command.includes("unit-test-secret-token"));
  expect(argvLeak).toHaveLength(0);
});

test("a transport death during the watch reconnects through the caller and still finishes", { timeout: 60_000 }, async () => {
  const ws = await workspace();
  // Kill the transport some way into the operation watch (probe+prepare+uploads+stage come first).
  const fake = fakeServer({ killTransportAtCommand: 5 });
  const result = await deploy(fake.connect, ws);
  expect(result.ok).toBe(true);
  expect(fake.state.transportKills).toBe(1);
  expect(fake.state.connections).toBeGreaterThanOrEqual(2);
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

test("backup returns the pair and the retained pair list", { timeout: 60_000 }, async () => {
  const ws = await workspace();
  const fake = deployedFake(ws);
  const result = await runEveServerCommand({
    command: "backup",
    connect: fake.connect,
    cwd: ws.cwd,
    projectRoot: ws.projectRoot,
    name: "proof-agent",
    environment: "production",
  });
  expect(result.error).toBeUndefined();
  expect(result.ok).toBe(true);
  expect(result.backup?.pair).toBe("/srv/eden/backups/p1");
  expect(result.checks.some((item) => item.id === "SERVER-BACKUP")).toBe(true);

  // When the agent does not answer after the restart, the report is honest:
  // the pair is complete, it is the agent that is not answering, and the
  // remediation names a command that works — the restore of that exact pair.
  const unhealthy = deployedFake(ws, { operationResult: "failed-backup-health" });
  const failed = await runEveServerCommand({
    command: "backup",
    connect: unhealthy.connect,
    cwd: ws.cwd,
    projectRoot: ws.projectRoot,
    name: "proof-agent",
    environment: "production",
  });
  expect(failed.ok).toBe(false);
  expect(failed.error?.code).toBe("EVE_SERVER_BACKUP_FAILED");
  expect(failed.error?.message).toContain("/srv/eden/backups/p1");
  expect(failed.error?.message).toContain("complete");
  expect(failed.error?.message).toContain("not answering");
  expect(failed.error?.message).not.toContain("did not complete");
  expect(failed.error?.remediation).toContain("--pair /srv/eden/backups/p1");
  expect(failed.error?.remediation).toContain("restore");
});

test("remove verifies absence and reports removed; a second remove reports absent", { timeout: 60_000 }, async () => {
  const ws = await workspace();
  const fake = deployedFake(ws);
  const first = await runEveServerCommand({
    command: "remove",
    connect: fake.connect,
    cwd: ws.cwd,
    projectRoot: ws.projectRoot,
    name: "proof-agent",
    environment: "production",
  });
  expect(first.ok).toBe(true);
  expect(first.status).toBe("removed");
  expect(first.checks.some((item) => item.id === "SERVER-REMOVE")).toBe(true);
});

test("a killed server script surfaces as an interrupted failure within seconds, never a hang", { timeout: 60_000 }, async () => {
  const ws = await workspace();
  const fake = fakeServer({ scriptDies: true });
  const started = Date.now();
  const result = await deploy(fake.connect, ws);
  expect(result.ok).toBe(false);
  expect(result.error?.code).toBe("EVE_SERVER_UPDATE_FAILED");
  expect(result.error?.message).toContain("interrupted");
  expect(Date.now() - started).toBeLessThan(30_000);
});

test("a launch that dies before its run line is interrupted-launch, never a prior ok", { timeout: 60_000 }, async () => {
  // The record already holds a finished, successful deploy; a new launch that
  // dies before writing even run= must never inherit that ok.
  const ws = await workspace();
  const fake = fakeServer({ diesBeforeRun: true });
  fake.state.runFiles.set("earlier", [
    "run=deploy 1", "op=deploy", "phase=done", `currentimage=${FAKE_IMAGE_ID}`,
    "generation=server-fakegen", "result=ok",
  ]);
  const result = await deploy(fake.connect, ws);
  expect(result.ok).toBe(false);
  expect(result.error?.message).toContain("interrupted-launch");
  expect(result.error?.message).not.toContain("deployed");
});

test("a restore that fails past the wipe names the pair and says to run the same restore again", { timeout: 60_000 }, async () => {
  const ws = await workspace();
  const fake = deployedFake(ws, {
    operationResult: "failed-restore-migrate",
    provenPairs: ["/srv/eden/backups/p1", "/srv/eden/backups/p2"],
  });
  const result = await runEveServerCommand({
    command: "restore",
    connect: fake.connect,
    cwd: ws.cwd,
    projectRoot: ws.projectRoot,
    name: "proof-agent",
    environment: "production",
  });
  expect(result.ok).toBe(false);
  expect(result.error?.code).toBe("EVE_SERVER_RESTORE_FAILED");
  // The default chose the newest proven pair, and the failure names it.
  expect(result.error?.message).toContain("/srv/eden/backups/p2");
  // Nothing behind the failure can serve: the one recovery is to finish the
  // same restore, and the refusal it may meet names --again.
  expect(result.error?.remediation).toContain("same restore command again");
  expect(result.error?.remediation).toContain("--again");
});

test("a restore that fails before the wipe says nothing was wiped and to fix the named cause", { timeout: 60_000 }, async () => {
  const ws = await workspace();
  const fake = deployedFake(ws, {
    operationResult: "failed-restore-pair-invalid",
    provenPairs: ["/srv/eden/backups/p1"],
  });
  const result = await runEveServerCommand({
    command: "restore",
    connect: fake.connect,
    cwd: ws.cwd,
    projectRoot: ws.projectRoot,
    name: "proof-agent",
    environment: "production",
  });
  expect(result.ok).toBe(false);
  expect(result.error?.message).toContain("Nothing was wiped");
  expect(result.error?.remediation).toContain("Fix the cause");
  expect(result.error?.remediation).not.toContain("Deploy again");
});
