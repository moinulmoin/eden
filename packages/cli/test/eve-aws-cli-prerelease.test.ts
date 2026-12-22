import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, test } from "vitest";

import type { AwsData } from "../src/eve-aws-api.js";
import { AwsRequestFailure } from "../src/eve-aws-api.js";
import { dbUrl, phases, transaction, transactionConfig } from "./fixtures/aws-cli.js";

// The seven pre-release audit blockers, each reproduced from the audit's own scenario: what the CLI answers and
// writes now, in the fixture AWS, where the unfixed code answered or wrote otherwise.

test("preflight refuses a candidate whose template exceeds the inline limit before any write, and a failed first "
  + "deploy names the paid stack, the billing and the destroy command", async () => {
  // The audit's reproduction: the shipped entry, the required URL and 150 ordinary short settings overflow the
  // 51,200-byte inline limit the candidate render can only fail on.
  const contents = `WORKFLOW_POSTGRES_URL=${dbUrl}\n${Array.from({ length: 150 },
    (_value, index) => `ORDINARY_SETTING_${index.toString().padStart(3, "0")}=ordinary-short-value-${index}`).join("\n")}\n`;
  const txn = await transaction(transactionConfig, "shipped", contents);
  const preflight = await txn.invoke("preflight");
  expect(preflight.result, preflight.serialized).toMatchObject({ ok: false, error: { code: "EVE_RUNTIME_INJECTION_INVALID" } });
  // Nothing was created, pushed or written: the size proof happens before the transaction starts.
  expect(txn.aws.writes).toHaveLength(0);

  // An ordinary failed push after the create: the failure carries the paid stack warning until deletion is proved.
  const second = await transaction();
  second.aws.control.failPush = true;
  const failed = await second.invoke("deploy");
  expect(failed.result, failed.serialized).toMatchObject({ ok: false });
  const paid = failed.result.error?.diagnostics?.find(({ code }) => code === "AWS-PAID-STACK");
  expect(paid, failed.serialized).toBeDefined();
  expect(paid?.message).toContain(second.aws.stackId);
  expect(paid?.message).toMatch(/incur charges|bill/u);
  expect(paid?.message).toContain("eden destroy --target aws");

  // Astra's reproduction: the foundation create lands, then native reads fail outright — the failure arrives as a
  // raw AWS error, not an EveCliError, and the paid stack warning must survive the conversion either way.
  const third = await transaction();
  let created = false;
  third.aws.control.afterWrite = (phase) => { if (phase === "create") created = true; };
  third.aws.control.readback = async (action, _request, original) => {
    if (!created || action !== "ListStackResources") return original();
    throw new AwsRequestFailure({ name: "TimeoutError", message: "mock private AWS diagnostic" });
  };
  const raw = await third.invoke("deploy");
  expect(raw.result, raw.serialized).toMatchObject({ ok: false, error: { code: "EVE_AWS_OWNERSHIP_UNPROVEN" } });
  const rawPaid = raw.result.error?.diagnostics?.find(({ code }) => code === "AWS-PAID-STACK");
  expect(rawPaid, raw.serialized).toBeDefined();
  expect(rawPaid?.message).toContain(third.aws.stackId);
  expect(rawPaid?.message).toContain("eden destroy --target aws");
});

test("a create acknowledgement pinned at the first observation survives an interruption in the exact ARN", async () => {
  const txn = await transaction();
  let armed = false;
  txn.aws.control.afterWrite = (phase) => { if (phase === "create") armed = true; };
  // The reply arrived and was pinned; every stack read after it is out. The write landed and stays live.
  txn.aws.control.readback = async (action, _request, original) => {
    if (!armed || action !== "DescribeStacks") return original();
    throw new AwsRequestFailure({ name: "NetworkingError", message: "mock private AWS diagnostic" });
  };
  const first = await txn.invoke("deploy");
  expect(first.result.ok).toBe(false);
  // The file pins the exact ARN the acknowledgement carried: the stack is never again just a name.
  const state = await txn.targetState();
  expect(state).toMatchObject({ stackId: txn.aws.stackId });
  expect(state).not.toHaveProperty("createPending");
});

test("a destroy after a lost create answer never certifies absence while the outcome is unresolved, and both ways out work", async () => {
  const txn = await transaction();
  // The create write lands; its reply never arrives. Persistent read failures keep the outcome unresolved.
  txn.aws.control.lose.add("create");
  let armed = false;
  txn.aws.control.afterWrite = (phase) => { if (phase === "create") armed = true; };
  txn.aws.control.readback = async (action, _request, original) => {
    if (!armed) return original();
    throw new AwsRequestFailure({ name: "NetworkingError", message: "mock private AWS diagnostic" });
  };
  const first = await txn.invoke("deploy");
  expect(first.result.ok).toBe(false);
  txn.aws.control.readback = undefined;
  txn.aws.control.afterWrite = undefined;
  const state = await txn.targetState();
  expect(state).toMatchObject({ stackId: null });
  expect(typeof state?.createPending).toBe("string");

  // One name-only miss while the exact stack is still live, exactly as CloudFormation's replication can answer.
  const arn = txn.aws.stackId;
  txn.aws.control.readback = async (action, request, original) => {
    if (action === "DescribeStacks" && typeof request.StackName === "string" &&
        request.StackName !== arn && !String(request.StackName).startsWith("arn:")) {
      throw new AwsRequestFailure({ name: "ValidationError", message: `Stack with id ${String(request.StackName)} does not exist`,
        $fault: "client", $metadata: { httpStatusCode: 400, requestId: "fixture-request" } });
    }
    return original();
  };
  const fresh = await txn.invoke("destroy");
  // Absence is not certified: the outcome is unresolved, nothing is written or deleted, and the CLI never says absent.
  expect(fresh.result, fresh.serialized).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
  expect(fresh.result, fresh.serialized).not.toMatchObject({ status: "absent" });
  expect(phases(txn).filter((phase) => phase === "DeleteStack")).toHaveLength(0);

  // Age is never proof: the same miss hours later, and even after the clock moves backwards, still refuses.
  await txn.aws.clock.sleep(2 * 60 * 60_000);
  const later = await txn.invoke("destroy");
  expect(later.result, later.serialized).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
  expect(later.result, later.serialized).not.toMatchObject({ status: "absent" });
  // Both ways out are printed in the remediation: the deploy rerun, and the manual check with the exact command.
  expect(fresh.result.error?.remediation).toContain("aws cloudformation describe-stacks");
  expect(fresh.result.error?.remediation).toContain("target.json");

  // The first way out: the deploy rerun finds the create's own stack and pins its ARN before anything else.
  txn.aws.control.readback = undefined;
  txn.aws.control.lose.clear();
  const rerun = await txn.invoke("deploy");
  const pinned = await txn.targetState();
  expect(pinned).toMatchObject({ stackId: txn.aws.stackId });
  expect(pinned).not.toHaveProperty("createPending");
  expect(rerun.result, rerun.serialized).toMatchObject({ ok: true });
  // With the pin standing, destroy operates on the exact ARN and completes.
  const reconciled = await txn.invoke("destroy");
  expect(reconciled.result, reconciled.serialized).toMatchObject({ ok: true, status: "destroyed" });

  // The second way out: the operator checks, the stack is not there, and the file is removed by hand.
  const second = await transaction();
  second.aws.control.drop.add("create");
  const dropped = await second.invoke("deploy");
  expect(dropped.result.ok).toBe(false);
  expect(await second.targetState()).toMatchObject({ stackId: null });
  await rm(second.targetFile);
  const manual = await second.invoke("destroy");
  expect(manual.result, manual.serialized).toMatchObject({ ok: true, status: "absent" });
});

test("a deploy superseded before its activation never writes the activation and answers EVE_AWS_SUPERSEDED", async () => {
  const txn = await transaction();
  // A newer deploy's candidate lands its own nonce and revisions behind this command, after the migration write.
  txn.aws.control.mutation = async (phase) => {
    if (phase === "migration") txn.aws.supersedeExternally();
  };
  const outcome = await txn.invoke("deploy");
  expect(outcome.result, outcome.serialized).toMatchObject({ ok: false, error: { code: "EVE_AWS_SUPERSEDED" } });
  // The activation never went out: the last write of this command is the migration.
  expect(phases(txn)).not.toContain("activate");
  expect(phases(txn)).not.toContain("quiesce");
});

test("a deploy superseded while its activation failed stops without a quiesce write and never claims the candidate quiesced", async () => {
  const txn = await transaction();
  // The newer deploy's commit lands while this command waits at its first health check: exactly the audit's pause,
  // with the newer revision fully committed when the failing health answers resume.
  txn.healthy.mockImplementation(async () => {
    txn.aws.supersedeExternally();
    return false;
  });
  const outcome = await txn.invoke("deploy");
  expect(outcome.result, outcome.serialized).toMatchObject({ ok: false, error: { code: "EVE_HEALTH_FAILED" } });
  const superseded = outcome.result.error?.diagnostics?.find(({ code }) => code === "AWS-SUPERSEDED");
  expect(superseded, outcome.serialized).toBeDefined();
  // Never the quiesced claim, and never the write: the newer revision is left exactly as it committed.
  expect(outcome.serialized).not.toContain("AWS-QUIESCED");
  expect(phases(txn)).not.toContain("quiesce");
  expect(phases(txn).filter((phase) => phase === "activate")).toHaveLength(1);
  expect(txn.aws.desired).toBe(1);

  // Astra's reproduction: same failure, but the supersession read itself never answers. Eden does not know whose
  // deployment is running — nothing is written, the original failure keeps its code, and the warning says the
  // service may still serve and bill, with the destroy command.
  const blind = await transaction();
  // The first health answer proves serving and arms the outage; the second fails the deploy as EVE_HEALTH_FAILED —
  // with every stack read already done. The first read of the cleanup, the supersession check, is exactly the one
  // that never answers again.
  let armed = false;
  blind.healthy.mockImplementation(async () => {
    if (!armed) {
      armed = true;
      return true;
    }
    return false;
  });
  blind.aws.control.readback = async (action, _request, original) => {
    if (!armed || action !== "DescribeStacks") return original();
    throw new AwsRequestFailure({ name: "TimeoutError", message: "mock private AWS diagnostic" });
  };
  const unknown = await blind.invoke("deploy");
  // Once the outage is armed no read succeeds, so the original failure is the read failure itself, normalized to the
  // only representable ownership code — never a generic DEPLOY_INDETERMINATE — and it carries the takeover warning.
  expect(unknown.result, unknown.serialized).toMatchObject({ ok: false, error: { code: "EVE_AWS_OWNERSHIP_UNPROVEN" } });
  const takeover = unknown.result.error?.diagnostics?.find(({ code }) => code === "AWS-TAKEOVER-UNKNOWN");
  expect(takeover, unknown.serialized).toBeDefined();
  expect(takeover?.message).toMatch(/may still serve and bill/u);
  expect(takeover?.message).toContain("eden destroy --target aws");
  expect(unknown.serialized).not.toContain("AWS-QUIESCED");
  expect(phases(blind)).not.toContain("quiesce");
  expect(blind.aws.desired).toBe(1);
});

test("a deploy without the state file refuses a changed database and a destroy of the same target still works", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  // The ephemeral checkout loses the file; the changed URL is exactly what the audit paired the old storage with.
  await rm(txn.targetFile);
  const envFile = join(txn.root, "runtime.input");
  await writeFile(envFile, `WORKFLOW_POSTGRES_URL=${dbUrl.replace("/eden?", "/otherdb?")}\nMODEL_KEY=second-key-value\n`);
  const failed = await txn.invoke("deploy");
  expect(failed.result, failed.serialized).toMatchObject({ ok: false, error: { code: "EVE_AWS_POSTGRES_UNAVAILABLE" } });
  // Refused before the transaction: not one AWS write.
  const writes = txn.aws.writes.filter(({ time }) => time).length;
  const before = phases(txn).length;
  await txn.invoke("deploy");
  expect(phases(txn).length).toBe(before);
  expect(writes).toBeGreaterThan(0);
  // Destroy keeps working on identity alone: the fingerprint refusal is a deploy rule, not a destroy one.
  const destroyed = await txn.invoke("destroy");
  expect(destroyed.result, destroyed.serialized).toMatchObject({ ok: true, status: "destroyed" });
});

test("a harness-tagged stack answers ownership before any destroy write, and a changed-config destroy receipts the recorded network", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  // The harness manager tag the live runs stamp: reads carry it exactly as the harness target would.
  txn.aws.control.readback = async (action, request, original) => {
    const reply = await original();
    if (action !== "DescribeStacks") return reply;
    return { ...reply, Stacks: (reply.Stacks as AwsData[]).map((stack) => ({ ...stack,
      Tags: [...(stack.Tags as AwsData[]), { Key: "dev.eden.harness.manager", Value: "eden-aws-live" }] })) };
  };
  const writes = txn.aws.writes.length;
  const refused = await txn.invoke("destroy");
  expect(refused.result, refused.serialized).toMatchObject({ ok: false, error: { code: "EVE_AWS_OWNERSHIP_UNPROVEN" } });
  // Not one write went out before the refusal: no quiesce, no delete, nothing.
  expect(txn.aws.writes).toHaveLength(writes);
  txn.aws.control.readback = undefined;

  // The operator changed the VPC and hostname in the config since; the destroy receipt still names what the
  // deployment was built on, which the state file records, never the unrelated new values.
  const changed = { ...transactionConfig, vpc: "vpc-99aabbcc", hostname: "unrelated.example.test" };
  await writeFile(join(txn.root, "aws.json"), JSON.stringify(changed));
  const destroyed = await txn.invoke("destroy");
  expect(destroyed.result, destroyed.serialized).toMatchObject({ ok: true, status: "destroyed" });
  const result = destroyed.result as { retained: { id: string; reason: string }[] };
  expect(result.retained.some(({ id }) => id === transactionConfig.vpc)).toBe(true);
  expect(result.retained.some(({ id }) => id === `dns:${transactionConfig.hostname}`)).toBe(true);
  expect(result.retained.some(({ id }) => id === "vpc-99aabbcc" || id.includes("unrelated.example.test"))).toBe(false);

  // Astra's reproduction: without the state file the same destroy must not invent the network — not in the receipt
  // and not in the state it writes back. Nothing is filled from the config, current or recorded.
  const adopted = await transaction();
  expect((await adopted.invoke("deploy")).result.ok).toBe(true);
  await rm(adopted.targetFile);
  await writeFile(join(adopted.root, "aws.json"), JSON.stringify(changed));
  const orphan = await adopted.invoke("destroy");
  expect(orphan.result, orphan.serialized).toMatchObject({ ok: true, status: "destroyed" });
  const orphanResult = orphan.result as { retained: { id: string; reason: string }[] };
  // Neither the unrelated new config values nor the original deployment's: nothing was recorded, so nothing is listed.
  expect(orphanResult.retained.some(({ id }) => id === "vpc-99aabbcc" || id.includes("unrelated.example.test"))).toBe(false);
  expect(orphanResult.retained.some(({ id }) => id === transactionConfig.vpc || id.includes(transactionConfig.hostname))).toBe(false);
  expect(orphanResult.retained.some(({ reason }) => reason.includes("VPC") || reason.includes("DNS") || reason.includes("certificate"))).toBe(false);
  // The state the destroy writes back carries no invented network either.
  const orphanState = await adopted.targetState();
  expect(orphanState).not.toBeNull();
  expect(orphanState).not.toHaveProperty("network");
  expect(orphanState).toMatchObject({ stackId: null, destroyed: true });
});

test("a destroy that waits out the in-flight delete writes the destroyed tombstone and the next deploy starts fresh", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  // The first destroy lands its delete but dies in the observation: the reads never answer again.
  let deleted = false;
  txn.aws.control.afterWrite = (phase) => { if (phase === "DeleteStack") deleted = true; };
  txn.aws.control.readback = async (action, _request, original) => {
    if (!deleted) return original();
    throw new AwsRequestFailure({ name: "NetworkingError", message: "mock private AWS diagnostic" });
  };
  const first = await txn.invoke("destroy");
  expect(first.result.ok).toBe(false);

  // The reads come back while the delete is still in flight, exactly as CloudFormation settles it.
  let settling = 2;
  txn.aws.control.readback = async (action, _request, original) => {
    const reply = await original();
    if (action !== "DescribeStacks" || !deleted || settling <= 0) return reply;
    settling -= 1;
    return { ...reply, Stacks: (reply.Stacks as AwsData[]).map((stack) => ({ ...stack, StackStatus: "DELETE_IN_PROGRESS" })) };
  };
  const waited = await txn.invoke("destroy");
  expect(waited.result, waited.serialized).toMatchObject({ ok: true, status: "absent" });
  // The positive delete proof the wait earned is carried into the tombstone: the file says the destroy completed.
  expect(await txn.targetState()).toMatchObject({ stackId: null, destroyed: true });
  txn.aws.control.readback = undefined;

  // The next deploy starts a fresh birth: no retained log group collision, no rolled-back-create refusal.
  const next = await txn.invoke("deploy");
  expect(next.result, next.serialized).toMatchObject({ ok: true });
  expect(next.serialized).not.toContain("EVE_AWS_CREATE_ROLLED_BACK");
});

test("preflight names the unrecoverable stack status instead of answering ready for it", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  txn.aws.control.readback = async (action, _request, original) => {
    const reply = await original();
    if (action !== "DescribeStacks") return reply;
    return { ...reply, Stacks: (reply.Stacks as AwsData[]).map((stack) => ({ ...stack, StackStatus: "UPDATE_ROLLBACK_FAILED" })) };
  };
  const preflight = await txn.invoke("preflight");
  expect(preflight.result, preflight.serialized).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
  expect(preflight.serialized).toContain("UPDATE_ROLLBACK_FAILED");
  expect(preflight.result).not.toMatchObject({ ok: true });
});
