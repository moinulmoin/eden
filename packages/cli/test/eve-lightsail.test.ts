import { execFileSync } from "node:child_process";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test } from "vitest";

import type { AwsApi } from "../src/eve-aws-api.js";
import {
  destroyLightsailServer, ensureLightsailServer, findLightsailServer, type EveLightsailDeps,
} from "../src/eve-lightsail-lifecycle.js";
import { LIGHTSAIL_REQUEST_ACTIONS } from "../src/eve-lightsail-sdk.js";
import { EveCliError } from "../src/eve.js";
import {
  CALLER_IPV4, fakeClock, fakeLightsail, fakeSshRunner, hostKeysOf, serviceError, transportError,
} from "./fixtures/lightsail-fake.js";

// What a user of the Lightsail small-server slice would see: whether the command succeeds or which stable failure
// it ends in, what the target state pins afterwards, which writes reached AWS and in what order, and what the
// firewall looks like at every step. The fake Lightsail behaves as the live test measured it; the fake ssh client
// enforces the real credential, host-key and firewall contract against the real key files the session setup writes.
// The fixture's fixed names: instance eden-fixture-preview, static IP eden-fixture-preview-ip.

const INSTANCE = "eden-fixture-preview";
const STATIC_IP = "eden-fixture-preview-ip";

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
  return { root, clock, aws, log, input, deps, state, statePath };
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
  // The fixed names are the claim: one server, one address, derived from the selectors alone.
  expect(aws.instanceNames()).toEqual([INSTANCE]);
  expect(aws.staticIpNames()).toEqual([STATIC_IP]);
  expect(first.handle.instanceName).toBe(INSTANCE);
  expect(first.handle.publicIp).toMatch(/^\d+\.\d+\.\d+\.\d+$/u);

  // The record pins the birth value, the verified ARNs and the attachment — never the names, which are fixed.
  const pinned = await state();
  expect(Object.keys(pinned).sort()).toEqual([
    "account", "birth", "instanceArn", "publicIp", "region", "schemaVersion", "staticIpArn",
  ]);
  expect(pinned).toMatchObject({ schemaVersion: 1, publicIp: first.handle.publicIp });
  expect(pinned.instanceArn).toBe(aws.instance(INSTANCE)?.arn);
  expect(pinned.staticIpArn).toBe(aws.staticIp(STATIC_IP)?.arn);
  expect(pinned.birth).toMatch(/^[a-f0-9]{16}$/u);
  // The server carries exactly the recorded birth value in its birth tag: the proof after a lost reply.
  expect(aws.instance(INSTANCE)?.tags).toEqual([{ key: "eden-birth", value: pinned.birth }]);

  // Automatic daily snapshots are on.
  expect(aws.instance(INSTANCE)?.addOns).toEqual([expect.objectContaining({ name: "AutoSnapshot", status: "Enabled" })]);

  // The firewall writes port 22 asks AWS for, in order. The first write after the server exists narrows the
  // boot default to the lightsail-connect alias with no cidr at all: Lightsail witnesses the host keys over
  // port 22 itself, and the caller's ssh never gets an opening outside a session cycle.
  const portInfoOf = (index: number) =>
    (aws.writes.filter(({ action }) => action === "PutInstancePublicPorts")[index]?.input.portInfos ?? []) as {
      fromPort: number; cidrs?: string[]; cidrListAliases?: string[];
    }[];
  const first22 = portInfoOf(0).find((info) => info.fromPort === 22);
  expect(first22?.cidrListAliases).toEqual(["lightsail-connect"]);
  expect(first22?.cidrs).toBeUndefined();

  // connect(): the master is established while 22 is open for the caller only, then 22 closes.
  const session = await first.handle.connect();
  expect(session.host).toBe(first.handle.publicIp);
  expect(session.user).toBe("ubuntu");
  const masterAt = log.findIndex((entry) => entry.startsWith("ssh-master "));
  expect(masterAt).toBeGreaterThanOrEqual(0);
  const ports = aws.instance(INSTANCE)?.ports ?? [];
  expect(ports.some((port) => port.fromPort === 22)).toBe(false);
  expect(ports.filter((port) => port.fromPort === 80 || port.fromPort === 443)).toHaveLength(2);
  // The session write opened 22 for exactly the caller's /32 plus the alias — the caller's ssh needs the first
  // and the key witness still in flight needs the second — and the close removed the whole rule.
  const session22 = portInfoOf(1).find((info) => info.fromPort === 22);
  expect(session22?.cidrs).toEqual([`${CALLER_IPV4}/32`]);
  expect(session22?.cidrListAliases).toEqual(["lightsail-connect"]);
  expect(portInfoOf(2).some((info) => info.fromPort === 22)).toBe(false);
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
  const { aws, clock, input, deps } = await fixture();
  const first = await ensureLightsailServer(input, deps);
  const initial = await first.handle.connect();
  // The key and certificate are deleted as soon as the session stands: the path stays in the contract for the
  // engine's argv, but nothing sensitive is on disk for the session's lifetime.
  await expect(readFile(initial.identityFile, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  const detailsReads = () => aws.reads.filter((action) => action === "GetInstanceAccessDetails").length;
  const readsAfterFirst = detailsReads();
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
  expect(detailsReads()).toBeGreaterThan(readsAfterFirst);
  await later.close();
});

test("every dropped write reply is settled from live state without a second create", async () => {
  // AllocateStaticIp is not in this loop: the address carries no tag, so a lost allocate reply is unprovable
  // and refuses instead of settling — covered by the candidacy tests below.
  for (const action of ["CreateInstances", "AttachStaticIp", "PutInstancePublicPorts", "EnableAddOn"]) {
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

test("a lost allocate reply refuses the unprovable address by name; after the user releases it the retry allocates one confirmed address", async () => {
  const { aws, input, deps, state } = await fixture();
  aws.control.lose.add("AllocateStaticIp");
  // The write landed but its reply was lost: the retry hits the occupied name, nothing can tie the address to
  // this command, and the refusal names it, says it may be billing, and names the console action.
  const failure = await errorOf(ensureLightsailServer(input, deps));
  expect(failure.code).toBe("EVE_LS_CANDIDATE_UNRESOLVED");
  expect(failure.message).toContain(STATIC_IP);
  expect(failure.message).toContain("billing");
  expect(failure.message).toContain("Lightsail console");
  // It was never pinned, never attached.
  expect((await state()).staticIpArn).toBeNull();
  expect(aws.writes.filter(({ action }) => action === "AttachStaticIp")).toHaveLength(0);
  expect(aws.staticIpNames()).toHaveLength(1);

  // A retry without the console step hits the same unresolved candidate: nothing is ever adopted.
  aws.control.lose.clear();
  const again = await errorOf(ensureLightsailServer(input, deps));
  expect(again.code).toBe("EVE_LS_CANDIDATE_UNRESOLVED");
  expect(aws.writes.filter(({ action }) => action === "AllocateStaticIp")).toHaveLength(2);

  // The user releases the address in the console: the retry allocates exactly one confirmed address and completes.
  await aws.api.write("ReleaseStaticIp", { staticIpName: STATIC_IP });
  const recovered = await ensureLightsailServer(input, deps);
  expect(recovered.created).toBe(false);
  expect(aws.staticIpNames()).toHaveLength(1);
  expect(typeof (await state()).staticIpArn).toBe("string");
});

test("an allocate write error that never landed is retried once in the run, and the retry's success is the confirmed allocation", async () => {
  const { aws, input, deps, state } = await fixture();
  // A one-shot transport error before the write reaches the service: nothing lands, the reply is lost either way.
  let broken = true;
  const api = {
    assertScope: () => deps.api!.assertScope(),
    read: (action: string, inputData: Readonly<Record<string, unknown>>) => deps.api!.read(action, inputData),
    write: async (action: string, inputData: Readonly<Record<string, unknown>>) => {
      if (action === "AllocateStaticIp" && broken) {
        broken = false;
        throw transportError();
      }
      return deps.api!.write(action, inputData);
    },
  };
  const first = await ensureLightsailServer(input, { ...deps, api: api as never });
  expect(first.created).toBe(true);
  // The retry's success reply proves the first write never landed, so the address it names is tied to this run.
  expect(aws.writes.filter(({ action }) => action === "AllocateStaticIp")).toHaveLength(1);
  expect(aws.staticIpNames()).toHaveLength(1);
  expect(typeof (await state()).staticIpArn).toBe("string");
});

test("a persistently refused allocate write fails the run with the address named as a possible bill, never adopted", async () => {
  const { aws, input, deps, state } = await fixture();
  aws.control.refuse.add("AllocateStaticIp");
  const failure = await errorOf(ensureLightsailServer(input, deps));
  expect(failure.code).toBe("EVE_LS_OWNERSHIP_UNPROVEN");
  expect(aws.staticIpNames()).toHaveLength(0);
  expect((await state()).staticIpArn).toBeNull();
  // Once the network answers, the retry allocates fresh: nothing was left to adopt.
  aws.control.refuse.clear();
  const recovered = await ensureLightsailServer(input, deps);
  expect(recovered.created).toBe(false);
  expect(aws.staticIpNames()).toHaveLength(1);
});

test("a foreign instance after a denied create is refused on retry, never adopted", async () => {
  const { aws, input, deps } = await fixture();
  aws.control.deny.add("CreateInstances");
  await errorOf(ensureLightsailServer(input, deps));
  aws.control.deny.clear();
  // Someone else's server appears under the fixed name: the birth tag is the only tie, and it is absent.
  aws.control.preplantForeignInstance(INSTANCE);
  const failure = await errorOf(ensureLightsailServer(input, deps));
  expect(failure.code).toBe("EVE_LS_CANDIDATE_UNRESOLVED");
  expect(failure.message).toContain(INSTANCE);
  expect(failure.message).toContain("Lightsail console");
  expect(aws.writes.filter(({ action }) => action === "DeleteInstance")).toHaveLength(0);
  expect(aws.instance(INSTANCE)?.arn).toContain("foreign");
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

test("a foreign instance holding the fixed name is reported as a billing candidate, never adopted", async () => {
  const { aws, input, deps } = await fixture();
  // Let no create land, so the record stands with both ARNs unpinned, then plant the foreign holder.
  aws.control.refuse.add("CreateInstances");
  const first = await errorOf(ensureLightsailServer(input, deps));
  expect(first.code).toBe("EVE_LS_OWNERSHIP_UNPROVEN");
  aws.control.refuse.clear();
  aws.control.preplantForeignInstance(INSTANCE);
  const failure = await errorOf(ensureLightsailServer(input, deps));
  expect(failure.code).toBe("EVE_LS_CANDIDATE_UNRESOLVED");
  expect(failure.message).toContain("may be billing");
  expect(aws.instanceNames()).toHaveLength(1);
});

test("a killed run that left port 22 open to a stale address is repaired on the next connect", async () => {
  const { aws, input, deps } = await fixture();
  const first = await ensureLightsailServer(input, deps);
  // Simulate the killed run: 22 open to only a stale /32, no rule for the caller.
  const instance = aws.instance(INSTANCE);
  expect(instance).toBeDefined();
  instance!.ports = [
    { fromPort: 80, toPort: 80, protocol: "tcp", cidrs: ["0.0.0.0/0"], ipv6Cidrs: ["::/0"] },
    { fromPort: 22, toPort: 22, protocol: "tcp", cidrs: ["203.0.113.77/32"], ipv6Cidrs: [] },
  ];
  const session = await first.handle.connect();
  const ports = aws.instance(INSTANCE)?.ports ?? [];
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
  await ensureLightsailServer(input, deps);
  aws.control.addManualSnapshot(INSTANCE);
  aws.control.addAutoSnapshot(INSTANCE);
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
  await ensureLightsailServer(input, deps);
  aws.control.disableAutoSnapshot();
  const result = await destroyLightsailServer({ ...input, deleteData: true }, deps);
  expect(result.status).toBe("destroyed");
  const deletions = aws.writes.filter(({ action }) => action === "DeleteInstance");
  expect(deletions).toHaveLength(1);
  expect(deletions[0]!.input.forceDeleteAddOns).toBe(true);
  expect(aws.instance(INSTANCE)).toBeUndefined();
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

test("a static IP attached to a foreign resource fails the destroy, is never released, and the run never reports destroyed", async () => {
  const { aws, input, deps, state } = await fixture();
  await ensureLightsailServer(input, deps);
  // The IP survives attached elsewhere: releasing it would mutate the other resource's networking, and
  // warn-and-continue would report a target destroyed while its address still exists — both are refused.
  aws.control.foreignAttach();
  const failure = await errorOf(destroyLightsailServer({ ...input, deleteData: true }, deps));
  expect(failure.code).toBe("EVE_LS_OWNERSHIP_UNPROVEN");
  expect(failure.message).toContain("keeps billing");
  expect(failure.message).toContain("Lightsail console");
  expect(failure.message).toContain("someone-elses-server");
  expect(aws.writes.filter(({ action }) => action === "ReleaseStaticIp")).toHaveLength(0);
  expect(aws.staticIpNames()).toHaveLength(1);
  expect((await state()).destroyed).not.toBe(true);

  // The user detaches it in the console: the repeated destroy releases the address and completes.
  delete (aws.staticIp(STATIC_IP) as { attachedTo?: string }).attachedTo;
  const result = await destroyLightsailServer({ ...input, deleteData: true }, deps);
  expect(result.status).toBe("destroyed");
  expect(aws.staticIpNames()).toHaveLength(0);
  expect(aws.instanceNames()).toHaveLength(0);
});

test("a read denied by the account surfaces as the stable access failure naming the action", async () => {
  const { aws, input, deps } = await fixture();
  aws.control.deny.add("GetInstance");
  const failure = await errorOf(ensureLightsailServer(input, deps));
  expect(failure.code).toBe("EVE_LS_ACCESS_DENIED");
  expect(failure.message).toContain("lightsail:GetInstance");
  expect(failure.remediation).toContain("aws-policy/lightsail.json");
});

test("a destroyed server reports missing to find, and ensure starts fresh on the tombstone when nothing remains", async () => {
  const { aws, input, deps, state } = await fixture();
  await ensureLightsailServer(input, deps);
  await destroyLightsailServer({ ...input, deleteData: true }, deps);
  expect((await findLightsailServer(input, deps)).kind).toBe("missing");
  const destroyedBirth = (await state())?.birth;
  // The destroy proved the server gone: the same name deploys fresh without touching the record by hand.
  const fresh = await ensureLightsailServer(input, deps);
  expect(fresh.created).toBe(true);
  expect(aws.instanceNames()).toEqual(["eden-fixture-preview"]);
  // The fresh server is a new birth: it never adopts the destroyed record's pinned identity.
  expect((await state())?.birth).not.toBe(destroyedBirth);
});

test("a destroyed record with resources still on the fixed names refuses rather than recreating over them", async () => {
  const { aws, input, deps } = await fixture();
  await ensureLightsailServer(input, deps);
  await destroyLightsailServer({ ...input, deleteData: true }, deps);
  aws.control.preplantForeignInstance("eden-fixture-preview");
  const failure = await errorOf(ensureLightsailServer(input, deps));
  expect(failure.code).toBe("EVE_LS_CANDIDATE_UNRESOLVED");
  expect(aws.instanceNames()).toEqual(["eden-fixture-preview"]);
});

test("a stale operation lock refuses the command with the stable busy failure and its remediation", async () => {
  const { input, deps, root } = await fixture();
  const lockDir = join(root, ".eden/eve-deploy/providers/lightsail/locks");
  await mkdir(lockDir, { recursive: true });
  await writeFile(join(lockDir, "preview-fixture.lock"), "{}\n");
  const failure = await errorOf(ensureLightsailServer(input, deps));
  expect(failure.code).toBe("EVE_DEPLOY_BUSY");
  // An unparseable lock file names no process, so nothing proves it stale: it stays busy with the manual path.
  expect(failure.remediation).toContain("only when no such command can still be running anywhere");
  expect(failure.remediation).toContain("preview-fixture.lock");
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

test("destroy never treats a failed confirmation read as absence: the command fails and a clean retry finishes", async () => {
  for (const mode of ["drop-delete", "deny-read"] as const) {
    const { aws, input, deps } = await fixture();
    await ensureLightsailServer(input, deps);
    // After the delete write is observed, either the delete reply itself never lands and the reads that would
    // confirm absence fail, or the confirming read is denied outright. Neither may be reported as absence.
    let deleting = false;
    const api = {
      assertScope: () => deps.api!.assertScope(),
      read: async (action: string, inputData: Readonly<Record<string, unknown>>) => {
        if (deleting && action === "GetInstance") {
          if (mode === "deny-read") throw serviceError("AccessDeniedException", 403);
          throw transportError();
        }
        return deps.api!.read(action, inputData);
      },
      write: async (action: string, inputData: Readonly<Record<string, unknown>>) => {
        if (action === "DeleteInstance") deleting = true;
        return deps.api!.write(action, inputData);
      },
    };
    const failure = await errorOf(destroyLightsailServer({ ...input, deleteData: true }, { ...deps, api: api as never }));
    expect(["EVE_LS_OWNERSHIP_UNPROVEN", "EVE_LS_ACCESS_DENIED"], mode).toContain(failure.code);
    // The failure says nothing is gone: no tombstone was written, and a clean retry completes the destroy.
    expect((await errorlessState(input))?.destroyed).not.toBe(true);
    deleting = false;
    const retry = await destroyLightsailServer({ ...input, deleteData: true }, { ...deps, api: api as never });
    expect(retry.status, `${mode}: clean retry destroys`).toBe("destroyed");
    expect(aws.instanceNames()).toHaveLength(0);
  }
});

async function errorlessState(input: { selector: { projectRoot: string; environment: string; name: string } }) {
  const path = join(input.selector.projectRoot, ".eden/eve-deploy/providers/lightsail/targets/preview-fixture/target.json");
  return JSON.parse(await readFile(path, "utf8").catch(() => "null")) as { destroyed?: boolean } | null;
}

test("without its record, deploy refuses a fixed name that exists and changes nothing — and creates when nothing does", async () => {
  const { aws, input, deps, statePath } = await fixture();
  await ensureLightsailServer(input, deps);
  await rm(statePath);
  const writesBefore = aws.writes.length;

  // The record is gone, so the birth value that would prove ownership is gone with it: the deploy refuses,
  // names both resources, says they are billing, and never adopts them. find reports missing: a server the
  // record cannot prove is never handed out.
  const failure = await errorOf(ensureLightsailServer(input, deps));
  expect(failure.code).toBe("EVE_LS_CANDIDATE_UNRESOLVED");
  expect(failure.message).toContain(INSTANCE);
  expect(failure.message).toContain(STATIC_IP);
  expect(failure.message).toContain("billing");
  expect(failure.message).toContain(".eden/");
  expect(failure.message).toContain("--name");
  expect(failure.message).toContain("Lightsail console");
  expect(aws.writes.length).toBe(writesBefore);
  expect(aws.instanceNames()).toHaveLength(1);
  expect((await findLightsailServer(input, deps)).kind).toBe("missing");

  // When neither fixed name exists, deploy creates fresh.
  await aws.api.write("DeleteInstance", { instanceName: INSTANCE, forceDeleteAddOns: true });
  await aws.api.write("ReleaseStaticIp", { staticIpName: STATIC_IP });
  const fresh = await ensureLightsailServer(input, deps);
  expect(fresh.created).toBe(true);
  expect(aws.instanceNames()).toEqual([INSTANCE]);
  expect(aws.instance(INSTANCE)?.arn).not.toBe(undefined);
});

test("without its record, destroy names what exists, says it is billing, writes nothing — and answers absent when nothing exists", async () => {
  const { aws, input, deps, statePath } = await fixture();
  await ensureLightsailServer(input, deps);
  await rm(statePath);
  const writesBefore = aws.writes.length;

  const failure = await errorOf(destroyLightsailServer({ ...input, deleteData: true }, deps));
  expect(failure.code).toBe("EVE_LS_CANDIDATE_UNRESOLVED");
  expect(failure.message).toContain(INSTANCE);
  expect(failure.message).toContain("billing");
  expect(failure.message).toContain("Lightsail console");
  expect(aws.writes.length).toBe(writesBefore);
  expect(aws.instanceNames()).toHaveLength(1);
  expect(aws.staticIpNames()).toHaveLength(1);

  // With neither record nor live resources, destroy is genuinely absent.
  await aws.api.write("DeleteInstance", { instanceName: INSTANCE, forceDeleteAddOns: true });
  await aws.api.write("ReleaseStaticIp", { staticIpName: STATIC_IP });
  const result = await destroyLightsailServer({ ...input, deleteData: true }, deps);
  expect(result.status).toBe("absent");
});

test("the fake refuses a second resource with the same name, so the create itself is the shared claim", async () => {
  const { aws, clock, log, input, deps, root } = await fixture();
  await ensureLightsailServer(input, deps);
  // The service-side refusal the design builds on: a duplicate name is AlreadyExists, for either resource.
  await expect(aws.api.write("CreateInstances", {
    instanceNames: [INSTANCE], availabilityZone: "us-east-1a", blueprintId: "ubuntu_24_04", bundleId: "small_3_0", tags: [],
  })).rejects.toMatchObject({ response: expect.objectContaining({ code: "AlreadyExistsException" }) });
  await expect(aws.api.write("AllocateStaticIp", { staticIpName: STATIC_IP }))
    .rejects.toMatchObject({ response: expect.objectContaining({ code: "AlreadyExistsException" }) });

  // A second folder holding no record cannot create a second server: its deploy is refused at the fixed names.
  const otherRoot = await realpath(await mkdtemp(join(tmpdir(), "eden-ls-other-")));
  roots.push(otherRoot);
  const otherDeps: EveLightsailDeps = {
    api: aws.api as AwsApi, clock, ssh: fakeSshRunner(aws, clock, log), discoverCallerIpv4: async () => CALLER_IPV4,
  };
  const failure = await errorOf(ensureLightsailServer(
    { selector: { projectRoot: otherRoot, environment: "preview", name: "fixture" }, config: input.config }, otherDeps));
  expect(failure.code).toBe("EVE_LS_CANDIDATE_UNRESOLVED");
  expect(aws.instanceNames()).toHaveLength(1);
  expect(root).not.toBe(otherRoot);
});

test("a replaced server has different host keys, so its pin never authenticates the replacement", async () => {
  const { aws, input, deps } = await fixture();
  await ensureLightsailServer(input, deps);
  const before = aws.instance(INSTANCE);
  expect(before).toBeDefined();
  const keysBefore = hostKeysOf(before!.arn);
  aws.control.restoreInstance(INSTANCE);
  const after = aws.instance(INSTANCE);
  expect(after!.arn).not.toBe(before!.arn);
  const keysAfter = hostKeysOf(after!.arn);
  expect(keysAfter).not.toEqual(keysBefore);
  expect(keysAfter.map((key) => key.publicKey)).not.toEqual(keysBefore.map((key) => key.publicKey));
});

test("a pinned instance that is gone stops the deploy before any create and says what remains", async () => {
  const { aws, input, deps } = await fixture();
  await ensureLightsailServer(input, deps);
  await aws.api.write("DeleteInstance", { instanceName: INSTANCE, forceDeleteAddOns: true });
  const writesBefore = aws.writes.length;
  const failure = await errorOf(ensureLightsailServer(input, deps));
  expect(failure.code).toBe("EVE_LS_SERVER_GONE");
  expect(failure.message).toContain("bills");
  // Nothing was created or allocated: the stop happened before the first write.
  expect(aws.writes.length).toBe(writesBefore);
  expect(aws.instanceNames()).toHaveLength(0);

  // Destroy still completes for what is left: the detached static IP is released.
  const result = await destroyLightsailServer({ ...input, deleteData: true }, deps);
  expect(result.status).toBe("destroyed");
  expect(aws.staticIpNames()).toHaveLength(0);
});

test("a pinned static IP that is gone stops the deploy before any allocation", async () => {
  const { aws, input, deps } = await fixture();
  await ensureLightsailServer(input, deps);
  // The address vanishes while the server lives: no replacement is allocated, because the record pinned its ARN.
  await aws.api.write("ReleaseStaticIp", { staticIpName: STATIC_IP });
  const writesBefore = aws.writes.length;
  const failure = await errorOf(ensureLightsailServer(input, deps));
  expect(failure.code).toBe("EVE_LS_SERVER_GONE");
  expect(failure.message).toContain(STATIC_IP);
  expect(aws.writes.length).toBe(writesBefore);
  expect(aws.instanceNames()).toHaveLength(1);
  expect(aws.staticIpNames()).toHaveLength(0);
});

test("the ssh master argv isolates host trust to the API pin and bounds the persistent connection", async () => {
  const { input, deps } = await fixture();
  const argvLog: string[][] = [];
  const baseSsh = deps.ssh!;
  const spying = { run: async (argv: readonly string[]) => { argvLog.push([...argv]); return baseSsh.run(argv); } };
  const first = await ensureLightsailServer(input, { ...deps, ssh: spying });
  const session = await first.handle.connect();
  const masterArgv = argvLog.find((argv) => argv.includes("-M"));
  expect(masterArgv).toBeDefined();
  expect(masterArgv).toContain("GlobalKnownHostsFile=/dev/null");
  expect(masterArgv).toContain("KnownHostsCommand=none");
  expect(masterArgv).toContain("ControlPersist=600");
  await session.close();
});

test("a temp folder too long for the ssh control socket puts the private session folder under /tmp", async () => {
  const { root, input, deps } = await fixture();
  const sessionRoot = join(root, "x".repeat(100));
  await mkdir(sessionRoot);
  const first = await ensureLightsailServer(input, { ...deps, sessionRoot });
  const session = await first.handle.connect();
  const dir = dirname(session.controlPath);
  expect(dirname(dir)).toBe("/tmp");
  expect((await stat(dir)).mode & 0o777).toBe(0o700);
  await session.close();
  await expect(stat(dir)).rejects.toThrow("ENOENT");
});

test("a handle made before a restore never touches the replacement: connect refuses before the first firewall write and reports the exposure", async () => {
  const { aws, input, deps } = await fixture();
  const first = await ensureLightsailServer(input, deps);
  aws.control.restoreInstance(INSTANCE);
  const writesBefore = aws.writes.length;
  const failure = await errorOf(first.handle.connect());
  expect(failure.code).toBe("EVE_LS_OWNERSHIP_UNPROVEN");
  expect(aws.writes.length).toBe(writesBefore);
  // The untouched replacement keeps its boot-default world-open firewall, and the refusal says so.
  const exposure = failure.diagnostics.find((diagnostic) => diagnostic.code === "AWS-EXPOSURE");
  expect(exposure).toBeDefined();
  expect(exposure!.message).toContain("open to the world");
  // The replacement keeps its boot-default world-open firewall: Eden never modified it.
  const ports = aws.instance(INSTANCE)?.ports ?? [];
  expect(ports.some((port) => port.fromPort === 22)).toBe(true);
});

test("a failure after the create landed names the billing server and the recovery action", async () => {
  const { aws, input, deps } = await fixture();
  aws.control.deny.add("AllocateStaticIp");
  const failure = await errorOf(ensureLightsailServer(input, deps));
  expect(failure.code).toBe("EVE_LS_ACCESS_DENIED");
  // Both the server and the just-attempted address are named: the server certainly bills, the address may.
  const serverBilling = failure.diagnostics.find((diagnostic) => diagnostic.code === "AWS-BILLING" && diagnostic.message.includes("$12/month"));
  expect(serverBilling).toBeDefined();
  expect(serverBilling!.message).toContain(INSTANCE);
  expect(serverBilling!.message).toContain("--delete-data");
  expect(aws.instanceNames()).toHaveLength(1);
});

test("two parallel connects cannot interleave their firewall writes: one is refused busy and the winner's session works", async () => {
  const { input, deps } = await fixture();
  const first = await ensureLightsailServer(input, deps);
  const results = await Promise.allSettled([first.handle.connect(), first.handle.connect()]);
  const succeeded = results.filter((result) => result.status === "fulfilled");
  const busy = results.filter((result) => result.status === "rejected" && (result.reason as EveCliError).code === "EVE_DEPLOY_BUSY");
  expect(succeeded.length + busy.length).toBe(2);
  expect(succeeded.length).toBe(1);
  expect(busy.length).toBe(1);
  const session = (succeeded[0] as PromiseFulfilledResult<{ close(): Promise<void> }>).value;
  await session.close();
});

test("a denied access-details read after opening 22 closes it again, and a denied closure is surfaced, not hidden", async () => {
  const { aws, input, deps } = await fixture();
  const first = await ensureLightsailServer(input, deps);
  aws.control.deny.add("GetInstanceAccessDetails");
  const failure = await errorOf(first.handle.connect());
  expect(failure.code).toBe("EVE_LS_ACCESS_DENIED");
  // The cleanup path ran: 22 is closed again.
  const ports = aws.instance(INSTANCE)?.ports ?? [];
  expect(ports.some((port) => port.fromPort === 22)).toBe(false);

  // Now the closing firewall write itself is denied while the firewall genuinely stays open: the write never
  // reaches the fake, so port 22 stands, and the failure must surface both problems instead of hiding the exposure.
  aws.control.deny.delete("GetInstanceAccessDetails");
  const firewall = { denyClose: true };
  const api = {
    assertScope: () => deps.api!.assertScope(),
    read: (action: string, inputData: Readonly<Record<string, unknown>>) => deps.api!.read(action, inputData),
    write: async (action: string, inputData: Readonly<Record<string, unknown>>) => {
      if (action === "PutInstancePublicPorts" && firewall.denyClose &&
          !(inputData.portInfos as { fromPort: number }[]).some((info) => info.fromPort === 22)) {
        throw serviceError("AccessDeniedException", 403);
      }
      return deps.api!.write(action, inputData);
    },
  };
  // Break the session establishment so the cleanup path runs: the ssh runner is healthy, so deny access details again.
  aws.control.deny.add("GetInstanceAccessDetails");
  const wrapped = await findLightsailServer(input, { ...deps, api: api as never });
  if (wrapped.kind !== "found") throw new Error("unreachable");
  const second = await errorOf(wrapped.handle.connect());
  expect(second.code).toBe("EVE_LS_ACCESS_DENIED");
  expect(second.diagnostics.some((diagnostic) => diagnostic.code === "EVE_LS_FIREWALL_UNPROVEN")).toBe(true);
  // Port 22 is left open for the caller — reported, not hidden — and the next healthy command repairs it.
  const openPorts = aws.instance(INSTANCE)?.ports ?? [];
  expect(openPorts.some((port) => port.fromPort === 22)).toBe(true);
  aws.control.deny.clear();
  firewall.denyClose = false;
  const found = await findLightsailServer(input, { ...deps, api: api as never });
  expect(found.kind).toBe("found");
  const repaired = aws.instance(INSTANCE)?.ports ?? [];
  expect(repaired.some((port) => port.fromPort === 22)).toBe(false);
});

test("host keys that never witness fail the connect with the stable session failure naming the firewall cause", async () => {
  const { aws, input, deps } = await fixture();
  const first = await ensureLightsailServer(input, deps);
  // sshd never comes up for Lightsail's own witness probe: hostKeys stay empty no matter how long the read waits.
  aws.control.sshdUpMs = Number.MAX_SAFE_INTEGER;
  const failure = await errorOf(first.handle.connect());
  expect(failure.code).toBe("EVE_LS_SESSION_FAILED");
  expect(failure.message).toContain("no host keys");
  expect(failure.message).toContain("lightsail-connect");
  // The connect cycle still closed port 22 after the failure.
  const ports = aws.instance(INSTANCE)?.ports ?? [];
  expect(ports.some((port) => port.fromPort === 22)).toBe(false);
});

test("the start of a command sweeps a dead session directory while a live session stands", async () => {
  const { input, deps } = await fixture();
  const first = await ensureLightsailServer(input, deps);
  // Sweep: an old directory with no live master is removed; the live session's directory is not.
  const session = await first.handle.connect();
  const liveDir = session.identityFile.split("/").slice(0, -1).join("/");
  const tmp = liveDir.split("/").slice(0, -1).join("/");
  const stale = join(tmp, "edl-stale1");
  await mkdir(stale, { recursive: true });
  await writeFile(join(stale, "key"), "dead material");
  const past = new Date(Date.now() - 30 * 60 * 1000);
  const { utimes } = await import("node:fs/promises");
  await utimes(stale, past, past);
  const foreign = join(tmp, "edl-notes1");
  await mkdir(foreign, { recursive: true });
  await writeFile(join(foreign, "notes.txt"), "not Eden's");
  await utimes(foreign, past, past);
  roots.push(foreign);
  // The next connect runs the sweep.
  const second = await first.handle.connect();
  expect(await readdir(tmp).then((entries) => entries.includes("edl-stale1"))).toBe(false);
  expect(await readFile(join(foreign, "notes.txt"), "utf8")).toBe("not Eden's");
  const liveName = liveDir.split("/").pop()!;
  expect(await readdir(tmp).then((entries) => entries.includes(liveName))).toBe(true);
  await session.close();
  await second.close();
});

test("destroy never deletes an unpinned foreign candidate however it carries the fixed name", async () => {
  for (const plant of ["instance", "ip"] as const) {
    const { aws, input, deps } = await fixture();
    // Create the record without any live resource: the create write is refused, so both ARNs stay unpinned.
    aws.control.refuse.add("CreateInstances");
    await errorOf(ensureLightsailServer(input, deps));
    aws.control.refuse.clear();
    // A foreign resource appears under the fixed name: no birth tag, or a creation time before the recorded start.
    if (plant === "instance") aws.control.preplantForeignInstance(INSTANCE);
    else aws.control.preplantForeignIp(STATIC_IP);
    const failure = await errorOf(destroyLightsailServer({ ...input, deleteData: true }, deps));
    expect(failure.code, `${plant}: unresolved candidate`).toBe("EVE_LS_CANDIDATE_UNRESOLVED");
    expect(failure.message).toContain("billing");
    expect(aws.writes.filter(({ action }) => action === "DeleteInstance" || action === "ReleaseStaticIp")).toHaveLength(0);
    // The foreign resource is still there, untouched.
    expect(plant === "instance" ? aws.instanceNames() : aws.staticIpNames()).toHaveLength(1);
  }
});

test("a lost create reply adopts the proven candidate on retry: same birth value, one server, no second create", async () => {
  const { aws, input, deps } = await fixture();
  aws.control.lose.add("CreateInstances");
  // The initial absent-check read must succeed; the outage begins the moment the create write lands, exactly as a
  // network partition after the write would behave.
  const api = {
    assertScope: () => deps.api!.assertScope(),
    read: (action: string, inputData: Readonly<Record<string, unknown>>) => deps.api!.read(action, inputData),
    write: async (action: string, inputData: Readonly<Record<string, unknown>>) => {
      const result = deps.api!.write(action, inputData);
      if (action === "CreateInstances") aws.control.readOutage.add("GetInstance");
      return result;
    },
  };
  const lostFailure = await errorOf(ensureLightsailServer(input, { ...deps, api: api as never }));
  // The create landed but its reply was lost and no settle read could confirm it: the run fails unresolved,
  // and the failure says what may be billing and how to remove it, because the instance it made already is.
  expect(aws.instanceNames()).toHaveLength(1);
  const billing = lostFailure.diagnostics.find((diagnostic) => diagnostic.code === "AWS-BILLING");
  expect(billing).toBeDefined();
  expect(billing!.message).toContain(INSTANCE);
  aws.control.lose.clear();
  aws.control.readOutage.clear();
  // The retry reads the candidate, proves it by the fixed name and the recorded birth value in its tag, and
  // adopts it: no second create ever happens.
  const recovered = await ensureLightsailServer(input, { ...deps, api: api as never });
  expect(recovered.created).toBe(false);
  expect(aws.instanceNames()).toHaveLength(1);
  const creates = aws.writes.filter(({ action }) => action === "CreateInstances");
  expect(creates.length).toBeLessThanOrEqual(2);
  expect(new Set(creates.map((write) => JSON.stringify(write.input.instanceNames)))).toHaveProperty("size", 1);
  expect(recovered.handle.instanceName).toBe(aws.instanceNames()[0]);
  const pinned = JSON.parse(await readFile(
    join(input.selector.projectRoot, ".eden/eve-deploy/providers/lightsail/targets/preview-fixture/target.json"), "utf8")) as { instanceArn: string | null };
  expect(typeof pinned.instanceArn).toBe("string");
});

test("the static IP is never attached while attached elsewhere or while its read proves nothing", async () => {
  for (const mode of ["foreign", "unknown"] as const) {
    const { aws, input, deps } = await fixture();
    // Allocate but never attach: the attach write is denied, so the IP stands pinned but unattached.
    aws.control.deny.add("AttachStaticIp");
    await errorOf(ensureLightsailServer(input, deps));
    aws.control.deny.clear();
    const writesBefore = aws.writes.length;
    if (mode === "foreign") {
      aws.control.foreignAttach();
    } else {
      aws.control.omitAttachmentFields = true;
    }
    const failure = await errorOf(ensureLightsailServer(input, deps));
    expect(failure.code, `${mode}: ownership unproven`).toBe("EVE_LS_OWNERSHIP_UNPROVEN");
    if (mode === "foreign") {
      expect(failure.message).toContain("attached to another resource");
    } else {
      expect(failure.message).toContain("a missing field means unknown");
    }
    // Nothing was written: not the attach, never a detach of someone else's resource.
    expect(aws.writes.length).toBe(writesBefore);
  }
});

test("destroy releases the static IP only after a read proves it detached", async () => {
  // The asynchronous detach window: the deletion lands, the IP is still attached for a moment, and the release
  // waits for the read that says detached.
  const first = await fixture();
  await ensureLightsailServer(first.input, first.deps);
  first.aws.control.detachMs = 2_000;
  const result = await destroyLightsailServer({ ...first.input, deleteData: true }, first.deps);
  expect(result.status).toBe("destroyed");
  expect(first.aws.staticIpNames()).toHaveLength(0);
  expect(first.aws.writes.filter(({ action }) => action === "ReleaseStaticIp")).toHaveLength(1);

  // A detach that never completes: the release never happens, however long the poll runs.
  const second = await fixture();
  await ensureLightsailServer(second.input, second.deps);
  second.aws.control.detachMs = 10_000_000;
  const failure = await errorOf(destroyLightsailServer({ ...second.input, deleteData: true }, second.deps));
  expect(failure.code).toBe("EVE_LS_OWNERSHIP_UNPROVEN");
  expect(failure.message).toContain("proven detached");
  expect(second.aws.writes.filter(({ action }) => action === "ReleaseStaticIp")).toHaveLength(0);
  expect(second.aws.staticIpNames()).toHaveLength(1);
});

test("the release write only fires after a fresh read re-proves the pinned ARN detached", async () => {
  // Re-attached in the window between the detach proof and the release: the re-read catches it, nothing is released.
  const reattached = await fixture();
  await ensureLightsailServer(reattached.input, reattached.deps);
  let flipped = false;
  const reattachApi = {
    assertScope: () => reattached.deps.api!.assertScope(),
    write: (action: string, inputData: Readonly<Record<string, unknown>>) => reattached.deps.api!.write(action, inputData),
    read: async (action: string, inputData: Readonly<Record<string, unknown>>) => {
      const result = await reattached.deps.api!.read(action, inputData);
      if (!flipped && action === "GetStaticIp" && (result as { staticIp?: { isAttached?: boolean } }).staticIp?.isAttached === false) {
        flipped = true;
        reattached.aws.control.foreignAttach();
      }
      return result;
    },
  };
  const first = await errorOf(destroyLightsailServer(
    { ...reattached.input, deleteData: true }, { ...reattached.deps, api: reattachApi as never }));
  expect(first.code).toBe("EVE_LS_OWNERSHIP_UNPROVEN");
  expect(first.message).toContain("not released");
  expect(reattached.aws.writes.filter(({ action }) => action === "ReleaseStaticIp")).toHaveLength(0);
  expect(reattached.aws.staticIpNames()).toHaveLength(1);
  expect((await reattached.state()).destroyed).not.toBe(true);

  // Replaced under the same name in the same window: the ARN no longer matches the pin, so nothing is released.
  const replaced = await fixture();
  await ensureLightsailServer(replaced.input, replaced.deps);
  let swapped = false;
  const replaceApi = {
    assertScope: () => replaced.deps.api!.assertScope(),
    write: (action: string, inputData: Readonly<Record<string, unknown>>) => replaced.deps.api!.write(action, inputData),
    read: async (action: string, inputData: Readonly<Record<string, unknown>>) => {
      const result = await replaced.deps.api!.read(action, inputData);
      if (!swapped && action === "GetStaticIp" && (result as { staticIp?: { isAttached?: boolean } }).staticIp?.isAttached === false) {
        swapped = true;
        await replaced.aws.api.write("ReleaseStaticIp", { staticIpName: STATIC_IP });
        await replaced.aws.api.write("AllocateStaticIp", { staticIpName: STATIC_IP });
      }
      return result;
    },
  };
  const second = await errorOf(destroyLightsailServer(
    { ...replaced.input, deleteData: true }, { ...replaced.deps, api: replaceApi as never }));
  expect(second.code).toBe("EVE_LS_OWNERSHIP_UNPROVEN");
  // The only release write is the test's own swap: Eden never sent one.
  expect(replaced.aws.writes.filter(({ action }) => action === "ReleaseStaticIp")).toHaveLength(1);
  expect(replaced.aws.staticIpNames()).toHaveLength(1);
  expect((await replaced.state()).destroyed).not.toBe(true);
});

test("a denied firewall repair in find reports the world-open port with the console action", async () => {
  const { aws, input, deps } = await fixture();
  await ensureLightsailServer(input, deps);
  aws.instance(INSTANCE)!.ports = [
    { fromPort: 80, toPort: 80, protocol: "tcp", cidrs: ["0.0.0.0/0"], ipv6Cidrs: ["::/0"] },
    { fromPort: 22, toPort: 22, protocol: "tcp", cidrs: ["0.0.0.0/0"], ipv6Cidrs: ["::/0"] },
  ];
  aws.control.deny.add("PutInstancePublicPorts");
  const failure = await errorOf(findLightsailServer(input, deps));
  expect(failure.code).toBe("EVE_LS_ACCESS_DENIED");
  const exposure = failure.diagnostics.find((diagnostic) => diagnostic.code === "AWS-EXPOSURE");
  expect(exposure).toBeDefined();
  expect(exposure!.message).toContain("open to the world");
  expect(exposure!.message).toContain("Lightsail console");
});

test("every failure while port 22 is open carries the exposure diagnostic, and the firewall failure is not double-annotated", async () => {
  // Positive: an unrelated destroy failure lands while 22 is world-open — the error says so and names the console.
  const exposed = await fixture();
  await ensureLightsailServer(exposed.input, exposed.deps);
  const instance = exposed.aws.instance(INSTANCE)!;
  instance.ports = [
    { fromPort: 80, toPort: 80, protocol: "tcp", cidrs: ["0.0.0.0/0"], ipv6Cidrs: ["::/0"] },
    { fromPort: 22, toPort: 22, protocol: "tcp", cidrs: ["0.0.0.0/0"], ipv6Cidrs: ["::/0"] },
  ];
  // The delete itself is denied: the server survives the failed destroy with 22 still world-open.
  exposed.aws.control.deny.add("DeleteInstance");
  const failure = await errorOf(destroyLightsailServer({ ...exposed.input, deleteData: true }, exposed.deps));
  const exposure = failure.diagnostics.find((diagnostic) => diagnostic.code === "AWS-EXPOSURE");
  expect(exposure).toBeDefined();
  expect(exposure!.message).toContain("open to the world");
  expect(exposure!.message).toContain("Lightsail console");

  // Dedup: the failure that already is the unproven-firewall failure is not annotated a second time.
  const dedup = await fixture();
  await ensureLightsailServer(dedup.input, dedup.deps);
  dedup.aws.instance(INSTANCE)!.ports = [
    { fromPort: 80, toPort: 80, protocol: "tcp", cidrs: ["0.0.0.0/0"], ipv6Cidrs: ["::/0"] },
    { fromPort: 22, toPort: 22, protocol: "tcp", cidrs: ["0.0.0.0/0"], ipv6Cidrs: ["::/0"] },
  ];
  dedup.aws.control.refuse.add("PutInstancePublicPorts");
  const firewallFailure = await errorOf(findLightsailServer(dedup.input, dedup.deps));
  expect(firewallFailure.code).toBe("EVE_LS_FIREWALL_UNPROVEN");
  expect(firewallFailure.diagnostics.some((diagnostic) => diagnostic.code === "AWS-EXPOSURE")).toBe(false);
});

test("a lost allocate reply with unreadable settlement says the address may exist and bill, never that none does", async () => {
  const { aws, input, deps } = await fixture();
  aws.control.lose.add("AllocateStaticIp");
  const api = {
    assertScope: () => deps.api!.assertScope(),
    read: (action: string, inputData: Readonly<Record<string, unknown>>) => deps.api!.read(action, inputData),
    write: async (action: string, inputData: Readonly<Record<string, unknown>>) => {
      const result = deps.api!.write(action, inputData);
      if (action === "AllocateStaticIp") aws.control.readOutage.add("GetStaticIp");
      return result;
    },
  };
  const failure = await errorOf(ensureLightsailServer(input, { ...deps, api: api as never }));
  // The allocate landed but its reply was lost and no settle read could confirm it: the failure never claims
  // absence, and it names the address, what it bills, and how to remove it.
  expect(failure.code).toBe("EVE_LS_OWNERSHIP_UNPROVEN");
  expect(failure.message).not.toContain("none carries");
  const billing = failure.diagnostics.find((diagnostic) => diagnostic.code === "AWS-BILLING");
  expect(billing).toBeDefined();
  expect(billing!.message).toContain(STATIC_IP);
  expect(billing!.message).toContain("$0.005/hour");
  expect(billing!.message).toContain("--delete-data");
  expect(aws.staticIpNames()).toHaveLength(1);
});

test("a record write that fails right after the create still carries the billing server", async () => {
  const { aws, input, deps, statePath } = await fixture();
  // The create lands, then the record file is replaced by a directory so the ARN-pinning write cannot rename over it.
  const api = {
    assertScope: () => deps.api!.assertScope(),
    read: (action: string, inputData: Readonly<Record<string, unknown>>) => deps.api!.read(action, inputData),
    write: async (action: string, inputData: Readonly<Record<string, unknown>>) => {
      const result = await deps.api!.write(action, inputData);
      if (action === "CreateInstances") {
        await rm(statePath);
        await mkdir(statePath, { recursive: true });
      }
      return result;
    },
  };
  const failure = await errorOf(ensureLightsailServer(input, { ...deps, api: api as never }));
  const billing = failure.diagnostics.find((diagnostic) => diagnostic.code === "AWS-BILLING");
  expect(billing).toBeDefined();
  expect(billing!.message).toContain(INSTANCE);
  expect(billing!.message).toContain("$12/month");
  expect(aws.instanceNames()).toHaveLength(1);
});

test("age never ties an address: any pre-existing address is refused, and a lost allocate reply is unprovable", async () => {
  // An address created before the server was always foreign: refused, never allocated over, still in place.
  const older = await fixture();
  older.aws.control.preplantForeignIp(STATIC_IP);
  older.aws.staticIp(STATIC_IP)!.attachedTo = undefined as never;
  delete (older.aws.staticIp(STATIC_IP) as { attachedTo?: string }).attachedTo;
  const olderFailure = await errorOf(ensureLightsailServer(older.input, older.deps));
  expect(olderFailure.code).toBe("EVE_LS_CANDIDATE_UNRESOLVED");
  expect(olderFailure.message).toContain("billing");
  expect(older.aws.writes.filter(({ action }) => action === "AllocateStaticIp")).toHaveLength(0);
  expect(older.aws.staticIp(STATIC_IP)?.arn).toContain("foreign-ip");

  // An address newer than the server — even one our own lost allocate write may have created — is just as
  // unprovable: the IP carries no tag, so nothing on it ties it to the write. It is refused by name and the
  // retry allocates nothing until the user releases it in the console.
  const younger = await fixture();
  younger.aws.control.lose.add("AllocateStaticIp");
  const failure = await errorOf(ensureLightsailServer(younger.input, younger.deps));
  expect(failure.code).toBe("EVE_LS_CANDIDATE_UNRESOLVED");
  expect(failure.message).toContain(STATIC_IP);
  younger.aws.control.lose.clear();
  const blocked = await errorOf(ensureLightsailServer(younger.input, younger.deps));
  expect(blocked.code).toBe("EVE_LS_CANDIDATE_UNRESOLVED");
  await younger.aws.api.write("ReleaseStaticIp", { staticIpName: STATIC_IP });
  const recovered = await ensureLightsailServer(younger.input, younger.deps);
  expect(recovered.created).toBe(false);
  expect(younger.aws.staticIpNames()).toHaveLength(1);
});

test("the audit reproduction: a foreign address under the fixed name is never attached or released", async () => {
  // EDEN-139 blocker 2: the allocate write is denied after the server exists, the clock advances, and a newer
  // foreign address appears under the fixed name. Name and age must never tie it to this target: deploy refuses
  // before any attach, destroy never releases it, and neither run is ever reported as complete.
  const { aws, input, deps, state } = await fixture();
  aws.control.deny.add("AllocateStaticIp");
  await errorOf(ensureLightsailServer(input, deps));
  aws.control.deny.clear();
  aws.control.preplantForeignIp(STATIC_IP);
  aws.staticIp(STATIC_IP)!.attachedTo = undefined as never;
  delete (aws.staticIp(STATIC_IP) as { attachedTo?: string }).attachedTo;
  // The audit's age window: the foreign address is newer than the server, exactly what age-adoption took as ours.
  aws.staticIp(STATIC_IP)!.createdAt = (aws.instance(INSTANCE)!.createdAt as number) + 1;

  const failure = await errorOf(ensureLightsailServer(input, deps));
  expect(failure.code).toBe("EVE_LS_CANDIDATE_UNRESOLVED");
  expect(failure.message).toContain(STATIC_IP);
  expect(failure.message).toContain("Lightsail console");
  expect(aws.writes.filter(({ action }) => action === "AttachStaticIp")).toHaveLength(0);
  expect((aws.staticIp(STATIC_IP) as { attachedTo?: string }).attachedTo).toBeUndefined();
  expect((await state()).staticIpArn).toBeNull();
});

test("the audit reproduction: destroy refuses while the foreign address exists, never releases it, never ends destroyed", async () => {
  const { aws, input, deps, state } = await fixture();
  aws.control.deny.add("AllocateStaticIp");
  await errorOf(ensureLightsailServer(input, deps));
  aws.control.deny.clear();
  aws.control.preplantForeignIp(STATIC_IP);
  aws.staticIp(STATIC_IP)!.attachedTo = undefined as never;
  delete (aws.staticIp(STATIC_IP) as { attachedTo?: string }).attachedTo;
  aws.staticIp(STATIC_IP)!.createdAt = (aws.instance(INSTANCE)!.createdAt as number) + 1;

  const failure = await errorOf(destroyLightsailServer({ ...input, deleteData: true }, deps));
  expect(failure.code).toBe("EVE_LS_CANDIDATE_UNRESOLVED");
  expect(failure.message).toContain(STATIC_IP);
  expect(aws.writes.filter(({ action }) => action === "ReleaseStaticIp")).toHaveLength(0);
  expect(aws.staticIpNames()).toHaveLength(1);
  expect((await state()).destroyed).not.toBe(true);
});

test("an attach that settles on a replacement address is refused: the pinned ARN decides, not the attachment", async () => {
  const { aws, input, deps, state } = await fixture();
  // The pinned IP stands unattached: the first deploy's attach was denied, so the retry enters the attach path.
  aws.control.deny.add("AttachStaticIp");
  await errorOf(ensureLightsailServer(input, deps));
  aws.control.deny.clear();
  // The pinned IP is replaced under the fixed name and the replacement is attached to the server by someone
  // else; the next deploy's attach is denied, so only the settlement read can decide — and it must refuse.
  const api = {
    assertScope: () => deps.api!.assertScope(),
    read: (action: string, inputData: Readonly<Record<string, unknown>>) => deps.api!.read(action, inputData),
    write: async (action: string, inputData: Readonly<Record<string, unknown>>) => {
      if (action === "AttachStaticIp") {
        await aws.api.write("ReleaseStaticIp", { staticIpName: STATIC_IP });
        await aws.api.write("AllocateStaticIp", { staticIpName: STATIC_IP });
        await aws.api.write("AttachStaticIp", { staticIpName: STATIC_IP, instanceName: INSTANCE });
        throw serviceError("AccessDeniedException", 403);
      }
      return deps.api!.write(action, inputData);
    },
  };
  const failure = await errorOf(ensureLightsailServer(input, { ...deps, api: api as never }));
  expect(failure.code).toBe("EVE_LS_OWNERSHIP_UNPROVEN");
  // The replacement's address was never recorded as the target's own.
  expect((await state()).publicIp).not.toBe(aws.staticIp(STATIC_IP)?.address);
});

test("a denied release after the server is deleted names the address, the unattached charge, and the retry", async () => {
  const { aws, input, deps } = await fixture();
  await ensureLightsailServer(input, deps);
  aws.control.deny.add("ReleaseStaticIp");
  const failure = await errorOf(destroyLightsailServer({ ...input, deleteData: true }, deps));
  expect(failure.code).toBe("EVE_LS_ACCESS_DENIED");
  expect(aws.instanceNames()).toHaveLength(0);
  expect(aws.staticIpNames()).toHaveLength(1);
  const billing = failure.diagnostics.find((diagnostic) => diagnostic.code === "AWS-BILLING");
  expect(billing).toBeDefined();
  expect(billing!.message).toContain(STATIC_IP);
  expect(billing!.message).toContain("$0.005/hour");
  expect(billing!.message).toContain("--delete-data");
  // The permission repaired, the same command releases the address and finishes.
  aws.control.deny.clear();
  const retry = await destroyLightsailServer({ ...input, deleteData: true }, deps);
  expect(retry.status).toBe("destroyed");
  expect(aws.staticIpNames()).toHaveLength(0);
});

// A Ctrl-C or a terminal close mid-create must not strand the lock: the killed child's process is gone, so the
// next command reclaims the stale lock instead of refusing forever. This spawns real child processes against the
// fake because the durable evidence is the lock file on disk, and only a real death proves the finally is skipped.
const CHILD_RUNNERS = {
  deploy: `const [root, sentinel, mode] = process.argv.slice(2);
const { ensureLightsailServer } = await import(process.env.LS_HARNESS + "/dist/eve-lightsail-lifecycle.js");
const { fakeLightsail, fakeClock, fakeSshRunner, CALLER_IPV4 } = await import(process.env.LS_HARNESS + "/dist/test/fixtures/lightsail-fake.js");
const clock = fakeClock();
const aws = fakeLightsail(clock);
const input = { selector: { projectRoot: root, environment: "preview", name: "fixture" }, config: { account: "123456789012", region: "us-east-1" } };
const api = mode === "hang" ? {
  assertScope: () => aws.api.assertScope(),
  read: (action, data) => aws.api.read(action, data),
  write: async (action, data) => {
    if (action === "CreateInstances") {
      const { writeFileSync } = await import("node:fs");
      writeFileSync(sentinel, "create-in-flight");
      setInterval(() => {}, 60_000);
      await new Promise(() => {});
    }
    return aws.api.write(action, data);
  },
} : aws.api;
try {
  await ensureLightsailServer(input, { api, clock, ssh: fakeSshRunner(aws, clock, []), discoverCallerIpv4: async () => CALLER_IPV4 });
  console.log("deploy-ok");
} catch (error) {
  console.error("deploy-failed", error?.code ?? String(error));
  process.exitCode = 1;
}
`,
  destroy: `const [root] = process.argv.slice(2);
const { destroyLightsailServer } = await import(process.env.LS_HARNESS + "/dist/eve-lightsail-lifecycle.js");
const { fakeLightsail, fakeClock, fakeSshRunner, CALLER_IPV4 } = await import(process.env.LS_HARNESS + "/dist/test/fixtures/lightsail-fake.js");
const clock = fakeClock();
const aws = fakeLightsail(clock);
const input = { selector: { projectRoot: root, environment: "preview", name: "fixture" }, config: { account: "123456789012", region: "us-east-1" } };
try {
  const result = await destroyLightsailServer({ ...input, deleteData: true }, { api: aws.api, clock, ssh: fakeSshRunner(aws, clock, []), discoverCallerIpv4: async () => CALLER_IPV4 });
  console.log("destroy-ok", result.status);
} catch (error) {
  console.error("destroy-failed", error?.code ?? String(error));
  process.exitCode = 1;
}
`,
};

async function lightsailHarness(root: string) {
  // A dist-parallel tree the children run against: the compiled sources as npm users get them, plus the fake
  // transpiled with its test-relative imports rebased onto the flat dist layout.
  const harness = join(root, "harness");
  const cliDist = join(__dirname, "../dist");
  await cp(cliDist, join(harness, "dist"), { recursive: true });
  await writeFile(join(harness, "package.json"), await readFile(join(__dirname, "../package.json"), "utf8"));
  await symlink(join(__dirname, "../../../node_modules"), join(harness, "node_modules"));
  const fixtureSource = (await readFile(join(__dirname, "fixtures/lightsail-fake.ts"), "utf8")).replaceAll("../../src/", "../../");
  const fixtureTs = join(harness, "lightsail-fake-rebased.ts");
  await writeFile(fixtureTs, fixtureSource);
  execFileSync(join(__dirname, "../../../node_modules/.bin/esbuild"), [
    fixtureTs, "--format=esm", "--platform=node", `--outfile=${join(harness, "dist/test/fixtures/lightsail-fake.js")}`,
  ]);
  await rm(fixtureTs, { force: true });
  const scripts = { deploy: join(harness, "deploy-child.mjs"), destroy: join(harness, "destroy-child.mjs") };
  await writeFile(scripts.deploy, CHILD_RUNNERS.deploy);
  await writeFile(scripts.destroy, CHILD_RUNNERS.destroy);
  const run = (script: "deploy" | "destroy", args: string[]) => {
    const child = spawn(process.execPath, [scripts[script], ...args],
      { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LS_HARNESS: harness } });
    let out = "", err = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString("utf8"); });
    const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; out: string; err: string }>(
      (resolve) => child.on("close", (code, signal) => resolve({ code, signal, out: out.trim(), err: err.trim() })));
    return { child, done };
  };
  return { run };
}

test("a deploy killed mid-create leaves the lock, and the next deploy and destroy still work", async () => {
  const { root } = await fixture();
  const project = join(root, "project");
  await mkdir(project, { recursive: true });
  const { run } = await lightsailHarness(root);
  const sentinel = join(root, "create-started");
  const lockPath = join(project, ".eden/eve-deploy/providers/lightsail/locks/preview-fixture.lock");

  // The first child is provably inside the create write with the lock held; the interrupt never runs its finally.
  const first = run("deploy", [project, sentinel, "hang"]);
  await expect.poll(() => existsSync(sentinel), { timeout: 20_000 }).toBe(true);
  expect(existsSync(lockPath)).toBe(true);
  first.child.kill("SIGINT");
  const killed = await first.done;
  expect(killed.signal ?? killed.code).not.toBe(0);
  expect(existsSync(lockPath), "the lock survives the kill").toBe(true);

  // The retry deploy reclaims the dead holder's lock and completes instead of refusing busy forever.
  const retry = await run("deploy", [project, join(root, "never-used"), "normal"]).done;
  expect(retry.code, `retry deploy: ${retry.err}`).toBe(0);
  expect(retry.out).toContain("deploy-ok");

  // And the destroy the user actually needs for the paid server completes too.
  const destroyed = await run("destroy", [project]).done;
  expect(destroyed.code, `destroy: ${destroyed.err}`).toBe(0);
  expect(destroyed.out).toContain("destroy-ok");
}, 60_000);

test("a lock whose process is alive still refuses, and works again once that process is killed", async () => {
  const { root } = await fixture();
  const project = join(root, "project");
  await mkdir(project, { recursive: true });
  const { run } = await lightsailHarness(root);
  const sentinel = join(root, "create-started");

  const first = run("deploy", [project, sentinel, "hang"]);
  await expect.poll(() => existsSync(sentinel), { timeout: 20_000 }).toBe(true);

  // While the holder lives, the lock is real: destroy is refused busy and nothing is reclaimed.
  const blocked = await run("destroy", [project]).done;
  expect(blocked.code).toBe(1);
  expect(blocked.err).toContain("EVE_DEPLOY_BUSY");

  // Once the holder is gone — SIGKILL skips every finally — the same destroy proceeds.
  first.child.kill("SIGKILL");
  await first.done;
  const destroyed = await run("destroy", [project]).done;
  expect(destroyed.code, `destroy: ${destroyed.err}`).toBe(0);
  expect(destroyed.out).toContain("destroy-ok");
}, 60_000);

test("the policy file grants exactly the actions the slice uses, scoped no narrower than AWS allows", async () => {
  const policy = JSON.parse(await readFile(join(__dirname, "../../../docs/aws-policy/lightsail.json"), "utf8")) as {
    Statement: { Sid: string; Action: string[]; Resource: string; Condition?: Record<string, Record<string, unknown>> }[];
  };
  // AttachStaticIp legitimately appears twice: AWS requires the permission on both resources.
  const granted = [...new Set(policy.Statement.flatMap((statement) => statement.Action))].sort();
  expect(granted).toEqual([...LIGHTSAIL_REQUEST_ACTIONS].sort());

  // AWS's service authorization reference for Lightsail: only these of the actions the slice uses accept a
  // resource scope. An action without resource-level permissions must never sit in an ARN-scoped statement —
  // AWS denies it there and preflight fails for every user who follows the docs.
  const resourceScoped = new Set([
    "lightsail:AttachStaticIp", "lightsail:PutInstancePublicPorts", "lightsail:DeleteInstance",
    "lightsail:GetInstanceAccessDetails", "lightsail:ReleaseStaticIp", "lightsail:TagResource",
  ]);
  const unscoped = new Set(granted.filter((action) => action !== "sts:GetCallerIdentity" && !resourceScoped.has(action)));
  for (const statement of policy.Statement) {
    if (statement.Resource === "*") continue;
    for (const action of statement.Action) {
      expect(unscoped.has(action), `${action} cannot be scoped to ${statement.Resource}`).toBe(false);
    }
  }
  // The unscoped Lightsail actions are region-bound instead, the only narrowing AWS offers for them.
  const regional = policy.Statement.find((statement) => statement.Sid === "RegionalActions");
  expect(regional?.Resource).toBe("*");
  expect(regional?.Condition?.StringEquals?.["aws:RequestedRegion"]).toBe("AWS_REGION");
  // AttachStaticIp touches both resources: AWS requires the permission on the instance and the address.
  const arnOf = (kind: string) => `arn:aws:lightsail:AWS_REGION:AWS_ACCOUNT_ID:${kind}/*`;
  const on = (resource: string) => policy.Statement.filter((statement) => statement.Resource === resource)
    .flatMap((statement) => statement.Action);
  expect(on(arnOf("Instance"))).toContain("lightsail:AttachStaticIp");
  expect(on(arnOf("StaticIp"))).toContain("lightsail:AttachStaticIp");
});
