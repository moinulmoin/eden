/**
 * The server engine's deploy, backup and restore flows against the scripted
 * fake server. Everything the caller can observe is asserted here: the one
 * result object, the uploaded file set, secrets staying out of argv and the
 * record, and reconnection after transport death. The
 * built candidate a deploy takes is handed in, as the aws target does.
 */
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";

import {
  FAKE_IMAGE_ID,
  fakePrebuilt,
  fakeServer,
  runServerCommandThroughFake,
  serverTargetProjectHash,
  setActiveServerDispatch,
} from "./fixtures/server-fake.js";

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
    projectRoot: ws.projectRoot,
    name: "proof-agent",
    environment: "production",
    prebuilt: await fakePrebuilt(ws.envFile),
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
  expect(result.deployment?.generationId).toBe("server-prebuilt-proof");
  expect(result.deployment?.origin).toContain("203.0.113.10.sslip.io");
  expect(result.checks.some((item) => item.id === "SERVER-DEPLOY" && item.status === "passed")).toBe(true);
});

test("a deploy ships its exact generation and image and leaves the local image to the caller", { timeout: 60_000 }, async () => {
  const ws = await workspace();
  const fake = fakeServer();
  const mutations: string[][] = [];
  const result = await runEveServerCommand({
    command: "deploy",
    connect: fake.connect,
    projectRoot: ws.projectRoot,
    name: "proof-agent",
    environment: "production",
    prebuilt: await fakePrebuilt(ws.envFile, mutations),
  });
  expect(result.error).toBeUndefined();
  expect(result.ok).toBe(true);
  // The image reaches the server under the exact generation the caller built
  // and named, and the exact image id is preserved.
  const generationId = "server-prebuilt-proof";
  expect(result.deployment?.generationId).toBe(generationId);
  expect(result.deployment?.imageId).toBe(FAKE_IMAGE_ID);
  const generations = [...fake.state.uploads.keys()].filter((path) => path.includes("gen/eve-gen-"));
  expect(generations).toEqual([expect.stringContaining(`gen/eve-gen-${generationId}.sh`)]);
  const contents = fake.state.uploads.get(generations[0] as string) ?? "";
  expect(contents).toContain(`eden-runtime:${generationId}`);
  // Only the transfer tag leaves the local engine; the image is never removed here.
  expect(mutations).toEqual([
    ["tag", FAKE_IMAGE_ID, `eden-runtime:${generationId}`],
    ["image", "rm", `eden-runtime:${generationId}`],
  ]);
});

test("an update to another Eve version warns before anything is uploaded; the same version says nothing", { timeout: 60_000 }, async () => {
  const ws = await workspace();
  const older = fakeServer({ servingEve: "1.27.0" });
  let uploadsWhenWarned = -1;
  const changed = await runEveServerCommand({
    command: "deploy", connect: older.connect, projectRoot: ws.projectRoot, name: "proof-agent", environment: "production",
    prebuilt: await fakePrebuilt(ws.envFile),
    onWarning: () => { uploadsWhenWarned = older.state.uploads.size; },
  });
  expect(changed.ok).toBe(true);
  expect(uploadsWhenWarned).toBe(0);
  expect(changed.warnings.map(({ id }) => id)).toEqual(["EVE_VERSION_CHANGE_ENDS_SESSIONS"]);
  expect(changed.warnings[0]?.message).toContain("from 1.27.0 to 1.28.0");
  const same = await deploy(fakeServer({ servingEve: "1.28.0" }).connect, ws);
  expect(same.ok).toBe(true);
  expect(same.warnings).toEqual([]);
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

  // A server that refuses the login is told apart from one that does not answer: the remedy is a reboot.
  const refused = await runEveServerCommand({
    command: "backup",
    connect: async () => { throw new Error("ssh exited 255: Permission denied (publickey)."); },
    projectRoot: ws.projectRoot,
    name: "proof-agent",
    environment: "production",
  });
  expect(refused.error?.code).toBe("EVE_SERVER_UNREACHABLE");
  expect(refused.error?.remediation).toContain("reboot it once in the Lightsail console");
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
    projectRoot: ws.projectRoot,
    name: "proof-agent",
    environment: "production",
  });
  expect(result.ok).toBe(false);
  expect(result.error?.message).toContain("Nothing was wiped");
  expect(result.error?.remediation).toContain("Fix the cause");
  expect(result.error?.remediation).not.toContain("Deploy again");
});
