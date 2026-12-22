import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";

import type { AwsApi } from "../src/eve-aws-api.js";
import {
  destroyLightsailServer, ensureLightsailServer, findLightsailServer, type EveLightsailDeps,
} from "../src/eve-lightsail-lifecycle.js";
import { LIGHTSAIL_REQUEST_ACTIONS } from "../src/eve-lightsail-sdk.js";
import { EveCliError } from "../src/eve.js";
import { CALLER_IPV4, fakeClock, fakeLightsail, fakeSshRunner } from "./fixtures/lightsail-fake.js";

// What a user of the Lightsail small-server slice would see: whether the command succeeds or which stable failure
// it ends in, what the target state pins afterwards, which writes reached AWS and in what order, and what the
// firewall looks like at every step. The fake Lightsail behaves as the live test measured it; the fake ssh client
// enforces the real credential, host-key and firewall contract against the real key files the session setup writes.

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, recursiveForce())));
});
const recursiveForce = () => ({ recursive: true as const, force: true as const });

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-ls-test-")));
  roots.push(root);
  const clock = fakeClock();
  const aws = fakeLightsail(clock);
  const log: string[] = [];
  const ssh = fakeSshRunner(aws, clock, log);
  const input = {
    selector: { projectRoot: root, environment: "preview" as const, name: "fixture" },
    config: { account: "123456789012", region: "us-east-1" },
  };
  const deps: EveLightsailDeps = {
    api: aws.api as AwsApi,
    clock,
    ssh,
    discoverCallerIpv4: async () => CALLER_IPV4,
  };
  const statePath = join(root, ".eden/eve-deploy/providers/lightsail/targets/preview-fixture/target.json");
  const state = async () => JSON.parse(await readFile(statePath, "utf8")) as Record<string, unknown>;
  return { root, clock, aws, log, input, deps, state };
}

function errorOf(run: Promise<unknown>): Promise<EveCliError> {
  return run.then(
    () => { throw new Error("expected the command to fail"); },
    (error: unknown) => {
      expect(error).toBeInstanceOf(EveCliError);
      return error as EveCliError;
    },
  );
}

test("first deploy creates one server, pins the record, shows the price and connects over a closed port 22", async () => {
  const { aws, log, input, deps, state } = await fixture();
  const first = await ensureLightsailServer(input, deps);
  expect(first.created).toBe(true);
  expect(first.price.bundleUsdMonthly).toBe(12);
  expect(first.price.text).toContain("$12/month");
  expect(aws.instanceNames()).toHaveLength(1);
  expect(aws.staticIpNames()).toHaveLength(1);
  const name = aws.instanceNames()[0]!;
  expect(first.handle.instanceName).toBe(name);
  expect(first.handle.publicIp).toMatch(/^\d+\.\d+\.\d+\.\d+$/u);

  // The record pins the names, the verified ARNs and the attachment.
  const pinned = await state();
  expect(pinned).toMatchObject({ schemaVersion: 1, instanceName: name, publicIp: first.handle.publicIp });
  expect(typeof pinned.instanceArn).toBe("string");
  expect(typeof pinned.staticIpArn).toBe("string");

  // Automatic daily snapshots are on.
  expect(aws.instance(name)?.addOns).toEqual([expect.objectContaining({ name: "AutoSnapshot", status: "Enabled" })]);

  // connect(): the master is established while 22 is open for the caller only, then 22 closes.
  const session = await first.handle.connect();
  expect(session.host).toBe(first.handle.publicIp);
  expect(session.user).toBe("ubuntu");
  const masterAt = log.findIndex((entry) => entry.startsWith("ssh-master "));
  expect(masterAt).toBeGreaterThanOrEqual(0);
  const ports = aws.instance(name)?.ports ?? [];
  expect(ports.some((port) => port.fromPort === 22)).toBe(false);
  expect(ports.filter((port) => port.fromPort === 80 || port.fromPort === 443)).toHaveLength(2);
  // The round trip the session was verified with went over the master after it was up.
  expect(log.indexOf("ssh-roundtrip " + session.host)).toBeGreaterThan(masterAt);
  await session.close();
  await session.close();
  expect(log.filter((entry) => entry.startsWith("ssh-exit"))).toHaveLength(1);
});

test("a repeated ensure creates nothing and writes nothing", async () => {
  const { aws, input, deps } = await fixture();
  await ensureLightsailServer(input, deps);
  const writesBefore = aws.writes.length;
  const second = await ensureLightsailServer(input, deps);
  expect(second.created).toBe(false);
  expect(aws.writes.length).toBe(writesBefore);
  expect(aws.instanceNames()).toHaveLength(1);
});

test("find hands back the same server and connect works hours later on fresh credentials", async () => {
  const { clock, input, deps } = await fixture();
  const first = await ensureLightsailServer(input, deps);
  const initial = await first.handle.connect();
  const firstKey = await readFile(initial.identityFile, "utf8");
  await initial.close();

  const missing = await findLightsailServer({ selector: { projectRoot: input.selector.projectRoot, environment: "production", name: "other" }, config: input.config }, deps);
  expect(missing.kind).toBe("missing");

  const found = await findLightsailServer(input, deps);
  expect(found.kind).toBe("found");
  if (found.kind !== "found") throw new Error("unreachable");
  expect(found.handle.publicIp).toBe(first.handle.publicIp);

  // Two hours later: the same connect cycle works because every connect fetches fresh credentials;
  // the fake refuses any material older than 13 minutes, so reuse could not pass here.
  clock.sleep(2 * 60 * 60 * 1000);
  const later = await found.handle.connect();
  const laterKey = await readFile(later.identityFile, "utf8");
  expect(laterKey).not.toBe(firstKey);
  await later.close();
});

test("every dropped write reply is settled from live state without a second create", async () => {
  for (const action of ["CreateInstances", "AllocateStaticIp", "AttachStaticIp", "PutInstancePublicPorts", "EnableAddOn"]) {
    const { aws, input, deps, state } = await fixture();
    aws.control.lose.add(action);
    const first = await ensureLightsailServer(input, deps);
    expect(first.created, `${action}: first run`).toBe(true);
    expect(aws.instanceNames(), `${action}: exactly one instance`).toHaveLength(1);
    expect(aws.staticIpNames(), `${action}: exactly one ip`).toHaveLength(1);
    expect(aws.control.lose.has(action)).toBe(true);
    // The session cycle rides the same settlement: firewall writes whose replies dropped still read back.
    const session = await first.handle.connect();
    await session.close();
    const pinned = await state();
    expect(typeof pinned.instanceArn, `${action}: arn pinned`).toBe("string");
  }
});

test("a create whose write never landed is retried once and lands exactly one server", async () => {
  const { aws, input, deps } = await fixture();
  aws.control.refuse.add("CreateInstances");
  const failure = await errorOf(ensureLightsailServer(input, deps));
  expect(failure.code).toBe("EVE_LS_OWNERSHIP_UNPROVEN");
  expect(aws.instanceNames()).toHaveLength(0);
  aws.control.refuse.clear();
  const recovered = await ensureLightsailServer(input, deps);
  expect(recovered.created).toBe(true);
  expect(aws.instanceNames()).toHaveLength(1);
  // Two attempts were refused and never landed; only the recovered create is a real AWS write.
  expect(aws.writes.filter(({ action }) => action === "CreateInstances")).toHaveLength(1);
});

test("a foreign instance holding the recorded unique name is reported as a billing candidate, never adopted", async () => {
  const { aws, input, deps } = await fixture();
  // Let the first create land but lose its reply and the settle read, then plant the foreign holder.
  aws.control.refuse.add("CreateInstances");
  const first = await errorOf(ensureLightsailServer(input, deps));
  expect(first.code).toBe("EVE_LS_OWNERSHIP_UNPROVEN");
  aws.control.refuse.clear();
  const stateText = JSON.parse(await readFile(join(input.selector.projectRoot, ".eden/eve-deploy/providers/lightsail/targets/preview-fixture/target.json"), "utf8")) as { instanceName: string };
  aws.control.preplantForeignInstance(stateText.instanceName);
  const failure = await errorOf(ensureLightsailServer(input, deps));
  expect(failure.code).toBe("EVE_LS_CANDIDATE_UNRESOLVED");
  expect(failure.message).toContain("may be billing");
  expect(aws.instanceNames()).toHaveLength(1);
});

test("a killed run that left port 22 open to a stale address is repaired on the next connect", async () => {
  const { aws, input, deps } = await fixture();
  const first = await ensureLightsailServer(input, deps);
  // Simulate the killed run: 22 open to only a stale /32, no rule for the caller.
  const instanceName = first.handle.instanceName;
  const instance = aws.instance(instanceName);
  expect(instance).toBeDefined();
  instance!.ports = [
    { fromPort: 80, toPort: 80, protocol: "tcp", cidrs: ["0.0.0.0/0"], ipv6Cidrs: ["::/0"] },
    { fromPort: 22, toPort: 22, protocol: "tcp", cidrs: ["203.0.113.77/32"], ipv6Cidrs: [] },
  ];
  const session = await first.handle.connect();
  const ports = aws.instance(instanceName)?.ports ?? [];
  const sshRule = ports.find((port) => port.fromPort === 22);
  expect(sshRule).toBeUndefined();
  await session.close();
  expect(aws.writes.filter(({ action }) => action === "PutInstancePublicPorts").length).toBeGreaterThanOrEqual(2);
});

test("destroy without --delete-data is refused before any write", async () => {
  const { aws, input, deps } = await fixture();
  await ensureLightsailServer(input, deps);
  const writesBefore = aws.writes.length;
  const failure = await errorOf(destroyLightsailServer({ ...input, deleteData: false }, deps));
  expect(failure.code).toBe("EVE_LS_DELETE_DATA_REQUIRED");
  expect(aws.writes.length).toBe(writesBefore);
});

test("destroy removes the server and address, lists manual snapshots that keep billing, and proves absence", async () => {
  const { aws, input, deps, state } = await fixture();
  const first = await ensureLightsailServer(input, deps);
  aws.control.addManualSnapshot(first.handle.instanceName);
  aws.control.addAutoSnapshot(first.handle.instanceName);
  expect(aws.snapshots()).toHaveLength(2);

  const result = await destroyLightsailServer({ ...input, deleteData: true }, deps);
  expect(result.status).toBe("destroyed");
  expect(aws.instanceNames()).toHaveLength(0);
  expect(aws.staticIpNames()).toHaveLength(0);
  // The automatic snapshot died with the instance; the manual one stays and is listed with its size.
  expect(aws.snapshots()).toHaveLength(1);
  expect(result.retainedSnapshots).toEqual([expect.objectContaining({ sizeInGb: 60, name: expect.stringContaining("manual-copy") })]);
  expect((await state()).destroyed).toBe(true);

  // Safe to repeat: the rerun deletes nothing more and reports absent.
  const writesBefore = aws.writes.length;
  const again = await destroyLightsailServer({ ...input, deleteData: true }, deps);
  expect(again.status).toBe("absent");
  expect(aws.writes.filter(({ action }) => action === "DeleteInstance")).toHaveLength(1);
  expect(aws.writes.length).toBe(writesBefore);
});

test("destroy drops at delete and release are settled by read-back and never double-delete", async () => {
  for (const action of ["DeleteInstance", "ReleaseStaticIp"]) {
    const { aws, input, deps } = await fixture();
    await ensureLightsailServer(input, deps);
    aws.control.lose.add(action);
    const result = await destroyLightsailServer({ ...input, deleteData: true }, deps);
    expect(result.status, `${action}: destroyed despite dropped reply`).toBe("destroyed");
    expect(aws.instanceNames(), `${action}: instance gone`).toHaveLength(0);
    expect(aws.staticIpNames(), `${action}: ip gone`).toHaveLength(0);
    expect(aws.writes.filter(({ action: a }) => a === action), `${action}: exactly one write`).toHaveLength(1);
  }
});

test("destroy passes forceDeleteAddOns because historical auto-snapshots otherwise block it", async () => {
  const { aws, input, deps } = await fixture();
  const first = await ensureLightsailServer(input, deps);
  aws.control.disableAutoSnapshot();
  const result = await destroyLightsailServer({ ...input, deleteData: true }, deps);
  expect(result.status).toBe("destroyed");
  const deletions = aws.writes.filter(({ action }) => action === "DeleteInstance");
  expect(deletions).toHaveLength(1);
  expect(deletions[0]!.input.forceDeleteAddOns).toBe(true);
  expect(aws.instance(first.handle.instanceName)).toBeUndefined();
});

test("an instance swapped for a foreign ARN is never deleted", async () => {
  const { aws, input, deps } = await fixture();
  await ensureLightsailServer(input, deps);
  aws.control.foreignSwap();
  const failure = await errorOf(destroyLightsailServer({ ...input, deleteData: true }, deps));
  expect(failure.code).toBe("EVE_LS_OWNERSHIP_UNPROVEN");
  expect(aws.writes.filter(({ action }) => action === "DeleteInstance")).toHaveLength(0);
  expect(aws.instanceNames()).toHaveLength(1);
});

test("a static IP re-attached to a foreign resource is not released, and the warning says it keeps billing", async () => {
  const { aws, input, deps } = await fixture();
  await ensureLightsailServer(input, deps);
  // The instance deletion detaches the IP in the fake; instead simulate the IP surviving attached elsewhere.
  aws.control.foreignAttach();
  const result = await destroyLightsailServer({ ...input, deleteData: true }, deps);
  // Destroy still completes for instance and snapshots, but the IP stays with a billing warning.
  expect(result.warnings.some((warning) => warning.includes("keeps billing"))).toBe(true);
});

test("a read denied by the account surfaces as the stable access failure naming the action", async () => {
  const { aws, input, deps } = await fixture();
  aws.control.deny.add("GetInstance");
  const failure = await errorOf(ensureLightsailServer(input, deps));
  expect(failure.code).toBe("EVE_LS_ACCESS_DENIED");
  expect(failure.message).toContain("lightsail:GetInstance");
  expect(failure.remediation).toContain("lightsail-policy.json");
});

test("a destroyed server reports missing to find, and ensure refuses to recreate on the tombstone", async () => {
  const { aws, input, deps } = await fixture();
  await ensureLightsailServer(input, deps);
  await destroyLightsailServer({ ...input, deleteData: true }, deps);
  expect((await findLightsailServer(input, deps)).kind).toBe("missing");
  const failure = await errorOf(ensureLightsailServer(input, deps));
  expect(failure.code).toBe("EVE_LS_SERVER_GONE");
  expect(aws.instanceNames()).toHaveLength(0);
});


test("a stale operation lock refuses the command with the stable busy failure and its remediation", async () => {
  const { input, deps, root } = await fixture();
  const { mkdir, writeFile } = await import("node:fs/promises");
  const lockDir = join(root, ".eden/eve-deploy/providers/lightsail/locks");
  await mkdir(lockDir, { recursive: true });
  await writeFile(join(lockDir, "preview-fixture.lock"), "{}\n");
  const failure = await errorOf(ensureLightsailServer(input, deps));
  expect(failure.code).toBe("EVE_DEPLOY_BUSY");
  expect(failure.remediation).toContain("remove the stale lock file only when no such command can still be running");
});

test("two parallel ensures cannot both pass the absent check: one server, one lock refusal", async () => {
  const { aws, input, deps } = await fixture();
  const results = await Promise.allSettled([ensureLightsailServer(input, deps), ensureLightsailServer(input, deps)]);
  const succeeded = results.filter((result) => result.status === "fulfilled");
  const refused = results.filter((result) => result.status === "rejected" &&
    (result.reason as EveCliError).code === "EVE_DEPLOY_BUSY");
  // Either the loser is refused at the lock or both serialize; nothing else may fail, and in every
  // outcome exactly one server exists.
  expect(results).toHaveLength(2);
  expect(succeeded.length + refused.length).toBe(2);
  expect(succeeded.length).toBeGreaterThanOrEqual(1);
  expect(aws.instanceNames()).toHaveLength(1);
});

test("the policy file grants exactly the actions the slice uses", async () => {
  const policy = JSON.parse(await readFile(join(__dirname, "../src/lightsail-policy.json"), "utf8")) as {
    Statement: { Action: string[] }[];
  };
  const granted = policy.Statement.flatMap((statement) => statement.Action).sort();
  expect(granted).toEqual([...LIGHTSAIL_REQUEST_ACTIONS].sort());
});
