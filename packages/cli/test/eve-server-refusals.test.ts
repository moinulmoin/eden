/**
 * The server engine's refusals, seen from the caller's side: every rejection
 * is one stable code plus a remediation, before any mutation happens. The
 * fake server answers the probe; the engine itself decides.
 */
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";

import { fakePrebuilt, fakeServer, runServerCommandThroughFake, serverTargetProjectHash, setActiveServerDispatch } from "./fixtures/server-fake.js";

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

async function workspace(): Promise<{ cwd: string; projectRoot: string; envFile: string }> {
  scratch = await mkdtemp(join(tmpdir(), "edensrv-test-"));
  const projectRoot = join(scratch, "project");
  await mkdir(projectRoot, { recursive: true });
  const envFile = join(scratch, "agent.env");
  await writeFile(envFile, "EVE_COMPAT_AUTH_TOKEN=test-token\n");
  return { cwd: scratch, projectRoot, envFile };
}

afterEach(async () => {
  setActiveServerDispatch(undefined);
  if (scratch !== undefined) {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    scratch = undefined;
  }
});

async function runCommand(
  connect: Awaited<ReturnType<typeof fakeServer>>["connect"],
  command: "deploy" | "backup" | "restore",
  ws: { cwd: string; projectRoot: string; envFile: string },
) {
  const input = {
    connect,
    projectRoot: ws.projectRoot,
    name: "proof-agent",
    environment: "production",
  } as const;
  return runEveServerCommand(command === "deploy"
    ? { ...input, command, prebuilt: await fakePrebuilt(ws.envFile) }
    : { ...input, command });
}

test("a non-Ubuntu server is refused with EVE_SERVER_PROBE_FAILED before any mutation", async () => {
  const fake = fakeServer({ os: "debian" });
  const ws = await workspace();
  const result = await runCommand(fake.connect, "deploy", ws);
  expect(result.ok).toBe(false);
  expect(result.error?.code).toBe("EVE_SERVER_PROBE_FAILED");
  expect(result.error?.message).toContain("os=debian");
  expect(result.error?.remediation.length).toBeGreaterThan(0);
  expect(fake.state.uploads.size).toBe(0);
});

test("a non-amd64 server is refused with EVE_SERVER_PROBE_FAILED", async () => {
  const fake = fakeServer({ arch: "aarch64" });
  const ws = await workspace();
  const result = await runCommand(fake.connect, "deploy", ws);
  expect(result.ok).toBe(false);
  expect(result.error?.code).toBe("EVE_SERVER_PROBE_FAILED");
  expect(result.error?.message).toContain("arch=aarch64");
});

test("a server already serving a different target is refused with EVE_SERVER_OCCUPIED", async () => {
  const fake = fakeServer({
    target: { project: "some-other-project", name: "other-agent", environment: "production" },
  });
  const ws = await workspace();
  const result = await runCommand(fake.connect, "deploy", ws);
  expect(result.ok).toBe(false);
  expect(result.error?.code).toBe("EVE_SERVER_OCCUPIED");
  expect(result.error?.message).toContain("other-agent");
  expect(fake.state.uploads.size).toBe(0);
});

test("a foreign listener on 80 or 443 without Eden's Caddy is refused with EVE_SERVER_OCCUPIED", async () => {
  const fake = fakeServer({ portsOccupied: true });
  const ws = await workspace();
  const result = await runCommand(fake.connect, "deploy", ws);
  expect(result.ok).toBe(false);
  expect(result.error?.code).toBe("EVE_SERVER_OCCUPIED");
  expect(result.error?.message).toContain("80 or 443");
});

test("the same project, name and environment is accepted past the probe", async () => {
  const ws = await workspace();
  const fake = fakeServer({
    target: {
      project: serverTargetProjectHash(ws.projectRoot),
      name: "proof-agent",
      environment: "production",
    },
    lockBusy: true,
  });
  setActiveServerDispatch(undefined);
  // lockBusy short-circuits before the build; the point is the target check passed.
  const result = await runEveServerCommand({
    command: "backup",
    connect: fake.connect,
    projectRoot: ws.projectRoot,
    name: "proof-agent",
    environment: "production",
  });
  expect(result.error?.code).not.toBe("EVE_SERVER_OCCUPIED");
});

test("a moved project folder keeps its server; a copy is refused", async () => {
  const ws = await workspace();
  const original = join(ws.projectRoot, "..", "original");
  // What every deploy, 0.19.1 and 0.20.0 included, leaves behind: the folder it ran from.
  const generation = join(ws.projectRoot, ".eden", "eve-deploy", "providers", "server", "targets",
    "production-proof-agent", "generations", "server-1");
  await mkdir(generation, { recursive: true });
  await writeFile(join(generation, "input-manifest.json"), JSON.stringify({ canonicalRoot: original }));
  const target = { project: serverTargetProjectHash(original), name: "proof-agent", environment: "production" };

  // Moved, or brought to a new machine: nothing is at the recorded path.
  expect((await runCommand(fakeServer({ target, lockBusy: true }).connect, "backup", ws)).error?.code).toBe("EVE_SERVER_BUSY");

  // Copied: the original still has its records.
  await mkdir(join(original, ".eden"), { recursive: true });
  const fake = fakeServer({ target });
  const copy = await runCommand(fake.connect, "deploy", ws);
  expect(copy.error?.code).toBe("EVE_SERVER_OCCUPIED");
  expect(copy.error?.message).toContain("use another --name");
  expect(fake.state.uploads.size).toBe(0);
});

test("backup on a server with nothing deployed fails with EVE_SERVER_NOT_DEPLOYED", async () => {
  const fake = fakeServer();
  const ws = await workspace();
  const result = await runCommand(fake.connect, "backup", ws);
  expect(result.ok).toBe(false);
  expect(result.error?.code).toBe("EVE_SERVER_NOT_DEPLOYED");
});

test("restore on a server with nothing deployed fails with EVE_SERVER_NOT_DEPLOYED", async () => {
  const fake = fakeServer();
  const ws = await workspace();
  const result = await runCommand(fake.connect, "restore", ws);
  expect(result.ok).toBe(false);
  expect(result.error?.code).toBe("EVE_SERVER_NOT_DEPLOYED");
});

test("an interrupted restore blocks every command except restore with EVE_SERVER_BLOCKED_RESTORE", async () => {
  const ws = await workspace();
  const fake = fakeServer({
    phase: "restoring",
    target: {
      project: serverTargetProjectHash(ws.projectRoot),
      name: "proof-agent",
      environment: "production",
    },
  });
  const result = await runCommand(fake.connect, "backup", ws);
  expect(result.ok).toBe(false);
  expect(result.error?.code).toBe("EVE_SERVER_BLOCKED_RESTORE");
  expect(result.error?.remediation).toContain("restore");
});

test("a busy server lock fails with EVE_SERVER_BUSY and its remediation names the next step", async () => {
  const ws = await workspace();
  const fake = fakeServer({
    target: {
      project: serverTargetProjectHash(ws.projectRoot),
      name: "proof-agent",
      environment: "production",
    },
    lockBusy: true,
  });
  const result = await runEveServerCommand({
    command: "backup",
    connect: fake.connect,
    projectRoot: ws.projectRoot,
    name: "proof-agent",
    environment: "production",
  });
  expect(result.ok).toBe(false);
  expect(result.error?.code).toBe("EVE_SERVER_BUSY");
  expect(result.error?.remediation).toContain("retry");
});
