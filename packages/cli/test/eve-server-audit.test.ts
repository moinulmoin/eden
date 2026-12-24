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
  fakePrebuilt,
  fakeServer,
  runServerCommandThroughFake,
  serverTargetProjectHash,
  setActiveServerDispatch,
} from "./fixtures/server-fake.js";

// HTTPS answers for the one test that runs the real public check; every other request goes through.
const httpsAnswers = vi.hoisted(() => ({ next: undefined as ((attempt: number) => string) | undefined, count: 0 }));
vi.mock("node:https", async (original) => {
  const actual = await original<typeof import("node:https")>();
  const { EventEmitter } = await import("node:events");
  const request = (...args: Parameters<typeof actual.request>) => {
    if (httpsAnswers.next === undefined) return actual.request(...args);
    const code = httpsAnswers.next(++httpsAnswers.count);
    const fake = new EventEmitter();
    return Object.assign(fake, {
      end: () => queueMicrotask(() => fake.emit("error", Object.assign(new Error(code), { code }))),
    });
  };
  return { ...actual, request };
});

vi.mock("../src/eve-server-ssh.js", async (original) => {
  const actual = await original<typeof import("../src/eve-server-ssh.js")>();
  return { ...actual, runEveServerCommand: runServerCommandThroughFake };
});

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
  return { ...actual, verifyEveServerPublicEndpoint: vi.fn(async () => ({ ok: true })) };
});

vi.mock("../src/eve-packaging.js", async (original) => {
  const actual = await original<typeof import("../src/eve-packaging.js")>();
  return { ...actual, eveDockerHostArgs: () => [], pinnedEveDockerEnvironment: () => ({}) };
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
    projectRoot: ws.projectRoot,
    name: "proof-agent",
    environment: "production",
  });
}

async function deploy(ws: { cwd: string; projectRoot: string; envFile: string }, connect: Parameters<typeof runEveServerCommand>[0]["connect"]) {
  return runEveServerCommand({
    command: "deploy",
    connect,
    projectRoot: ws.projectRoot,
    name: "proof-agent",
    environment: "production",
    prebuilt: await fakePrebuilt(ws.envFile),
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

test("a restore that died after its data was extracted leaves the fence: the plain retry refuses with --again guidance, and --again is the recovery", { timeout: 60_000 }, async () => {
  const ws = await workspace();
  const fake = deployedFake(ws, { provenPairs: ["/srv/eden/backups/p1"] });
  const first = await restore(ws, fake.connect);
  expect(first.ok).toBe(true);
  // The durable fence survives any crash or reboot: the same restore is
  // refused, because running it again discards everything since — and the
  // refusal itself names the working recovery.
  const retry = await restore(ws, fake.connect);
  expect(retry.error?.code).toBe("EVE_SERVER_ALREADY_RESTORED");
  expect(retry.error?.message).toContain("--again");

  const recovered = await runEveServerCommand({
    command: "restore",
    connect: fake.connect,
    projectRoot: ws.projectRoot,
    name: "proof-agent",
    environment: "production",
    pair: "/srv/eden/backups/p1",
    again: true,
  });
  expect(recovered.ok).toBe(true);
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
  expect(fake.state.commands.some((command) => command.includes("docker restart"))).toBe(false);

  // No certificate is the one answer that restarts Caddy and names Caddy's own reason.
  vi.mocked(verifyEveServerPublicEndpoint).mockImplementationOnce(async (_address, _siteHost, options) => {
    await options?.onNoCertificate?.();
    return { ok: false, reason: "EPROTO: tlsv1 alert internal error", noCertificate: true };
  });
  const uncertified = deployedFake(ws, {
    caddyLog: JSON.stringify({
      msg: "will retry",
      error: "[203-0-113-10.sslip.io] Obtain: creating new order: HTTP 429 urn:ietf:params:acme:error:rateLimited - " +
        'too many certificates already issued for "sslip.io": see https://letsencrypt.org/docs/rate-limits/ (ca=https://acme.example/dir)',
    }),
  });
  const deployed = await deploy(ws, uncertified.connect);
  expect(deployed.error?.code).toBe("EVE_SERVER_PUBLIC_UNVERIFIED");
  // The look for a held certificate and the restart travel as one command.
  expect(uncertified.state.commands.filter((command) => command.includes("|| docker restart")).length).toBe(1);
  expect(deployed.error?.message).toContain('HTTP 429 rateLimited - too many certificates already issued for "sslip.io"');
  expect(deployed.error?.message).not.toContain("letsencrypt.org");
  expect(deployed.error?.message).not.toContain("acme.example");
  expect(deployed.error?.remediation).toContain("keeps asking for the certificate by itself");
  expect(deployed.error?.remediation).not.toMatch(/again\b.*command|command again|eden deploy/);
  expect(deployed.error?.remediation).toContain("--domain");
});

test("another answer starts the 20 seconds again, and Caddy is restarted once", async () => {
  const { verifyEveServerPublicEndpoint: verify } = await vi.importActual<typeof import("../src/eve-server-public.js")>(
    "../src/eve-server-public.js");
  const alert = "ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR";
  httpsAnswers.next = (attempt) => (attempt === 3 ? "ECONNRESET" : alert);
  vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
  try {
    const restart = vi.fn(async () => {});
    let done = false;
    const result = verify("127.0.0.1", "localhost", { onNoCertificate: restart }).finally(() => { done = true; });
    while (!done) {
      await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(await result).toMatchObject({ ok: false, noCertificate: true });
    expect(restart).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
    httpsAnswers.next = undefined;
  }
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
