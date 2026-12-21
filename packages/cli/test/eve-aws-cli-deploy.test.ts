import { expect, test } from "vitest";

import { EVE_AWS_ENTRY_SOURCE } from "../dist/eve-aws-entry.js";
import type { AwsData } from "../src/eve-aws-api.js";
import { AwsRequestFailure } from "../src/eve-aws-api.js";
import {
  phases, prepareAwsRuntime, transaction, transactionConfig, transactionWithLostReplies,
} from "./fixtures/aws-cli.js";

test("creates an exact AWS deployment whose lost write answers are all recovered by reads", async () => {
  const txn = await transactionWithLostReplies();
  const { aws, invoke, healthy, cname } = txn;
  const preflight = await invoke("preflight");
  expect(preflight.result).toMatchObject({ ok: true, command: "eden preflight" });
  expect(aws.writes).toHaveLength(0);
  expect(prepareAwsRuntime).not.toHaveBeenCalled();

  const first = await invoke("deploy");
  expect(aws.fixtureErrors).toEqual([]);
  expect(first.result.ok, `${phases(txn).join(", ")}\n${first.serialized}`).toBe(true);
  expect(first.result).toMatchObject({ ok: true, command: "eden deploy", deployment: {
    status: "deployed", stackId: aws.stackId, origin: `https://${transactionConfig.hostname}`,
    dns: { status: "pending", record: { type: "CNAME", name: transactionConfig.hostname, value: aws.alb } },
  }, warnings: expect.arrayContaining([expect.objectContaining({ id: "EVE_AWS_DNS_PENDING" })]) });
  // The migration job ran the World schema setup, so deploy never claims the database was left as it was.
  expect((first.result as { retained: { id: string; reason: string }[] }).retained.filter(({ id }) => id.startsWith("postgres:")))
    .toEqual([{ id: "postgres:external", reason: "Deploy ran the World schema setup on the external PostgreSQL database. Eden does not delete it." }]);
  expect(healthy.mock.calls).toEqual([[aws.alb, transactionConfig.hostname], [aws.alb, transactionConfig.hostname]]);
  expect(cname).toHaveBeenCalledWith(transactionConfig.hostname);
  expect(phases(txn)).toEqual(["create", "PutSecretValue", "candidate", "migration", "activate"]);
  expect(aws.writes.filter(({ action }) => action === "RunTask").map(({ request }) => request.taskDefinition))
    .toEqual([aws.resources.MigrationDefinition]);
  // The state file names the proved deployment and pins the birth; there are no generations, receipts or CURRENT.
  const state = await txn.targetState();
  expect(state).toMatchObject({
    schemaVersion: 1, account: transactionConfig.account, region: transactionConfig.region,
    stackId: aws.stackId, retained: [],
    network: { vpc: transactionConfig.vpc, hostname: transactionConfig.hostname, certificateArn: transactionConfig.certificateArn },
    lastDeployment: { status: "deployed", imageDigest: expect.stringMatching(/^sha256:/u) },
  });
  expect(typeof state?.instance).toBe("string");
  expect(typeof state?.databaseFingerprint).toBe("string");
});

test("a first create CloudFormation rolls back is deleted, listed in destroy, collides on retry and deploys once the name is free", async () => {
  const txn = await transaction();
  txn.aws.control.rollback = "create";
  const first = await txn.invoke("deploy");
  expect(first.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_CREATE_ROLLED_BACK", source: "aws" } });
  const { diagnostics } = first.result.error!;
  expect(diagnostics[0]).toEqual({ code: "AWS-STACK-ROLLED-BACK", source: "aws", message: "Service AWS::ECS::Service CREATE_FAILED" });
  // The members the rollback skipped deleting are named from the stack's own inventory.
  expect(diagnostics.slice(1).map(({ code }) => code)).toEqual(["AWS-RETAINED", "AWS-RETAINED"]);
  expect(diagnostics[1]?.message).toMatch(/^FileSystem AWS::EFS::FileSystem fs-[a-f0-9]+$/u);
  expect(diagnostics[2]?.message).toMatch(/^LogGroup AWS::Logs::LogGroup \/eden\//u);
  expect(first.serialized).not.toContain("Resource creation cancelled");
  expect(phases(txn)).toEqual(["create", "DeleteStack"]);
  expect(txn.aws.status).toBe("DELETE_COMPLETE");
  // The rolled-back birth kept its instance: the state file carries the retained entries with creation times.
  const rolledBack = await txn.targetState();
  expect(rolledBack).toMatchObject({ stackId: null });
  expect(rolledBack?.retained).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "AWS::EFS::FileSystem", createdAt: expect.any(String) }),
    expect.objectContaining({ kind: "AWS::Logs::LogGroup", createdAt: expect.any(String) }),
  ]));
  expect(rolledBack).not.toHaveProperty("lastDeployment");
  txn.aws.control.rollback = undefined;

  // Destroy answers absent and lists what the rollback retained, storage included.
  expect(await txn.invoke("destroy")).toMatchObject({ result: { ok: true, status: "absent", retained: expect.arrayContaining([
    { id: diagnostics[1]?.message.split(" ").at(-1), reason: "Encrypted session storage was retained and can still incur charges.", createdAt: expect.any(String) },
    { id: diagnostics[2]?.message.split(" ").at(-1), reason: "The log group was retained.", createdAt: expect.any(String) },
  ]) } });

  // The retained log group still holds the next deploy's name: the retry keeps the same instance, so CloudFormation's
  // own create rollback is the signal, and its diagnostics name the member whose creation the occupied name failed.
  const collided = await txn.invoke("deploy");
  expect(collided.result, collided.serialized).toMatchObject({ ok: false, error: { code: "EVE_AWS_CREATE_ROLLED_BACK" } });
  expect(collided.result.error!.diagnostics![0]).toEqual({ code: "AWS-STACK-ROLLED-BACK", source: "aws", message: "LogGroup AWS::Logs::LogGroup CREATE_FAILED" });
  expect((await txn.targetState())?.instance).toBe(rolledBack?.instance);

  txn.aws.forgetRetained();
  // Once the operator removes the occupying log group, the reads show it gone and destroy no longer lists it.
  const absent = await txn.invoke("destroy");
  expect(absent.result, absent.serialized).toMatchObject({ ok: true, status: "absent" });
  expect((absent.result as { retained: { id: string }[] }).retained.some(({ id }) => id.startsWith("/eden/"))).toBe(false);
  const deployed = await txn.invoke("deploy");
  expect(deployed.result, deployed.serialized).toMatchObject({ ok: true });
});

test("a destroy followed by a fresh deploy starts on a new instance, so nothing collides", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  const first = await txn.targetState();
  expect((await txn.invoke("destroy")).result).toMatchObject({ ok: true, status: "destroyed" });
  const tombstoned = await txn.targetState();
  expect(tombstoned).toMatchObject({ stackId: null, instance: first?.instance });
  expect(tombstoned).toHaveProperty("lastDeployment");
  const second = await txn.invoke("deploy");
  expect(second.result, second.serialized).toMatchObject({ ok: true });
  const reborn = await txn.targetState();
  expect(reborn?.instance).not.toBe(first?.instance);
  expect(reborn?.stackId).not.toBe(first?.stackId);
});

test("a second deploy updates the same stack without a create", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  const before = phases(txn).length;
  const second = await txn.invoke("deploy");
  expect(second.result, second.serialized).toMatchObject({ ok: true });
  expect(phases(txn).slice(before)).toEqual(["PutSecretValue", "candidate", "migration", "activate"]);
  expect(await txn.targetState()).toMatchObject({ stackId: txn.aws.stackId });
});

test("an interrupted deploy is continued by rerunning it: push, secret and update land once each", async () => {
  const txn = await transaction();
  // The first attempt dies inside the candidate update's observation: the update landed, the command never saw it.
  txn.aws.control.lose.add("candidate");
  let armed = false;
  txn.aws.control.afterWrite = (phase) => { if (phase === "candidate") armed = true; };
  txn.aws.control.readback = async (action, request, original) => {
    if (!armed || action !== "DescribeStacks") return original();
    throw Object.assign(new Error("fixture read outage"), { name: "NetworkingError", message: "fixture read outage" });
  };
  const first = await txn.invoke("deploy");
  expect(first.result.ok).toBe(false);
  txn.aws.control.lose.clear();
  txn.aws.control.readback = undefined;
  txn.aws.control.afterWrite = undefined;
  const recovered = await txn.invoke("deploy");
  expect(recovered.result, recovered.serialized).toMatchObject({ ok: true });
  // The rerun issued its own candidate update — with its own fresh secret version — instead of adopting state.
  expect(phases(txn).filter((phase) => phase === "candidate")).toHaveLength(2);
  expect(await txn.targetState()).toMatchObject({ stackId: txn.aws.stackId });
});

test("a deployment that still wants a task blocks the migration and the rerun recovers", async () => {
  const txn = await transaction();
  const { aws, invoke } = txn;
  expect((await invoke("deploy")).result.ok).toBe(true);
  // ECS reports a deployment whose desired count is still 1: nothing runs or pends, but ECS means to start a task,
  // so the network is not drained and the migration never runs.
  aws.control.readback = async (action, _request, original) => {
    const reply = await original();
    if (action !== "DescribeServices") return reply;
    return { ...reply, services: (reply.services as AwsData[]).map((service) => ({ ...service, desiredCount: 1,
      deployments: (service.deployments as AwsData[]).map((deployment) => ({ ...deployment, desiredCount: 1 })) })) };
  };
  const migrationsBefore = aws.writes.filter(({ action }) => action === "RunTask").length;
  const update = await invoke("deploy");
  expect(update.code).toBe(1);
  expect(update.result, update.serialized).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE",
    message: expect.stringContaining("did not drain") } });
  expect(aws.writes.filter(({ action }) => action === "RunTask")).toHaveLength(migrationsBefore);
  aws.control.readback = undefined;
  const recovered = await invoke("deploy");
  expect(recovered.result, recovered.serialized).toMatchObject({ ok: true });
});

test("a first deploy's candidate rollback answers the definite code and the rerun recovers", async () => {
  const txn = await transaction();
  txn.aws.control.rollback = "candidate";
  const first = await txn.invoke("deploy");
  expect(first.result, first.serialized).toMatchObject({ ok: false, error: { code: "EVE_AWS_UPDATE_ROLLED_BACK",
    message: expect.stringContaining("CloudFormation rolled back the first candidate update. "
      + "The stack is back on its first create at desired 0 and is not serving.") } });
  expect(first.result.error!.diagnostics!.some(({ code }) => code === "AWS-STACK-ROLLED-BACK")).toBe(true);
  txn.aws.control.rollback = undefined;
  const recovered = await txn.invoke("deploy");
  expect(recovered.result, recovered.serialized).toMatchObject({ ok: true });
});

test("a serving deploy's candidate rollback restores desired 1 and the answer says it may still serve and bill", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  txn.aws.control.rollback = "candidate";
  const update = await txn.invoke("deploy");
  // The one candidate update quiesces before it replaces, so its rollback restores the committed revision as it was:
  // desired 1 for a serving deploy, still able to serve and bill.
  expect(update.result, update.serialized).toMatchObject({ ok: false, error: { code: "EVE_AWS_UPDATE_ROLLED_BACK",
    message: expect.stringContaining("CloudFormation rolled back the candidate update. "
      + "The previous committed revision is restored at desired 1 and may still serve and bill.") } });
  expect(txn.aws.desired).toBe(1);
  txn.aws.control.rollback = undefined;
  const recovered = await txn.invoke("deploy");
  expect(recovered.result, recovered.serialized).toMatchObject({ ok: true });
});

test("a quiesced deploy's candidate rollback restores desired 0 and the answer says nothing serves", async () => {
  const txn = await transaction();
  // The first deploy fails its serving proof: the candidate is left quiesced at desired 0 on a committed service.
  txn.healthy.mockResolvedValue(false);
  expect((await txn.invoke("deploy")).result).toMatchObject({ ok: false, error: { code: "EVE_HEALTH_FAILED" } });
  expect(txn.aws.desired).toBe(0);
  txn.healthy.mockResolvedValue(true);
  txn.aws.control.rollback = "candidate";
  const update = await txn.invoke("deploy");
  expect(update.result, update.serialized).toMatchObject({ ok: false, error: { code: "EVE_AWS_UPDATE_ROLLED_BACK",
    message: expect.stringContaining("CloudFormation rolled back the candidate update. "
      + "The stack is back at desired 0 and is not serving.") } });
  expect(update.serialized).not.toContain("may still serve and bill");
  txn.aws.control.rollback = undefined;
  const recovered = await txn.invoke("deploy");
  expect(recovered.result, recovered.serialized).toMatchObject({ ok: true });
});

test("an activation rollback answers the definite code and the rerun recovers", async () => {
  const txn = await transaction();
  txn.aws.control.rollback = "activate";
  const first = await txn.invoke("deploy");
  expect(first.result, first.serialized).toMatchObject({ ok: false, error: { code: "EVE_AWS_UPDATE_ROLLED_BACK",
    message: expect.stringContaining("CloudFormation rolled back the activation.") } });
  expect(first.result.error!.diagnostics!.some(({ code }) => code === "AWS-STACK-ROLLED-BACK")).toBe(true);
  txn.aws.control.rollback = undefined;
  const recovered = await txn.invoke("deploy");
  expect(recovered.result, recovered.serialized).toMatchObject({ ok: true });
});

test("a rolled-back create that reads foreign tags is never deleted", async () => {
  const txn = await transaction();
  txn.aws.control.rollback = "create";
  // Like a stack someone else put under this target's names between the create and the read-back: the observer's
  // rolled-back stack carries another instance's tags, so the name alone never proves it this target's to delete.
  txn.aws.control.afterWrite = (phase) => { if (phase === "create") txn.aws.control.foreignStack = true; };
  const first = await txn.invoke("deploy");
  expect(first.result, first.serialized).toMatchObject({ ok: false, error: { code: "EVE_AWS_OWNERSHIP_UNPROVEN" } });
  expect(txn.aws.writes.some(({ action }) => action === "DeleteStack")).toBe(false);
  expect(txn.aws.status).toBe("ROLLBACK_COMPLETE");
});

test("a serving proof failure on an externally quiesced candidate still proves the drain by reads, without a write", async () => {
  const txn = await transaction();
  // After the activation committed, an outside session quiesces the stack before its health check answers: the
  // candidate stops serving and the deploy fails, but the count already reads 0, so cleanup must prove the drain
  // by reads alone — never send another update.
  txn.healthy.mockImplementation(async () => { txn.aws.quiesceExternally(); return false; });
  const first = await txn.invoke("deploy");
  expect(first.result, first.serialized).toMatchObject({ ok: false, error: { code: "EVE_HEALTH_FAILED",
    message: expect.stringContaining("Eden quiesced the candidate to desired 0; it is not serving.") } });
  expect(first.result.error!.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: "AWS-QUIESCED" })]));
  expect(txn.aws.desired).toBe(0);
  // Candidate and activate are the only updates the deploy ever sent: the cleanup wrote nothing.
  expect(txn.aws.writes.filter(({ action }) => action === "UpdateStack")).toHaveLength(2);
  expect(first.serialized).not.toContain("may still serve and bill");
  txn.healthy.mockResolvedValue(true);
  const recovered = await txn.invoke("deploy");
  expect(recovered.result, recovered.serialized).toMatchObject({ ok: true });
});

test("a desired-0 readback whose task network never drains answers indeterminate, never claims quiescence", async () => {
  const txn = await transaction();
  // The stack reads desired 0 but the service still wants its task: nothing drained, and the cleanup must not
  // claim the candidate quiesced on the count alone.
  let faked = false;
  txn.aws.control.readback = async (action, request, original) => {
    const reply = await original();
    if (!faked || action !== "DescribeStacks") return reply;
    return { ...reply, Stacks: (reply.Stacks as AwsData[]).map((stack) => ({ ...stack,
      Parameters: (stack.Parameters as AwsData[]).map((parameter) => parameter.ParameterKey === "DesiredCount"
        ? { ...parameter, ParameterValue: "0" } : parameter) })) };
  };
  txn.healthy.mockImplementation(async () => { faked = true; return false; });
  const first = await txn.invoke("deploy");
  expect(first.result, first.serialized).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE",
    message: expect.stringContaining("may still serve and bill") } });
  expect(first.serialized).not.toContain("it is not serving");
  expect(first.serialized).toContain("did not drain within the deadline");
});

test("a dropped activation send is resent once under the same token and the deploy succeeds", async () => {
  const txn = await transaction();
  // The first activation write never reaches AWS; the resend must carry the same client token, and the reads must
  // be able to tell the dropped send apart from the landed one because the candidate's nonce is a different one.
  txn.aws.control.drop.add("activate");
  let dropped = false;
  txn.aws.control.mutation = async (phase) => {
    if (phase === "activate" && dropped) txn.aws.control.drop.delete("activate");
    if (phase === "activate" && !dropped) dropped = true;
  };
  const first = await txn.invoke("deploy");
  expect(first.result, first.serialized).toMatchObject({ ok: true });
  const activations = txn.aws.writes.filter(({ phase }) => phase === "activate");
  expect(activations).toHaveLength(2);
  expect(activations[0]?.request.ClientRequestToken).toBe(activations[1]?.request.ClientRequestToken);
});

test("a dropped candidate send on a first deploy is resent once under the same token and the deploy succeeds", async () => {
  const txn = await transaction();
  // A first deploy's candidate update settles at the same desired 0 its create does; only its own nonce tells a
  // dropped send apart from the create that committed before it, so the resend can go out.
  txn.aws.control.drop.add("candidate");
  let dropped = false;
  txn.aws.control.mutation = async (phase) => {
    if (phase === "candidate" && dropped) txn.aws.control.drop.delete("candidate");
    if (phase === "candidate" && !dropped) dropped = true;
  };
  const first = await txn.invoke("deploy");
  expect(first.result, first.serialized).toMatchObject({ ok: true });
  const candidates = txn.aws.writes.filter(({ phase }) => phase === "candidate");
  expect(candidates).toHaveLength(2);
  expect(candidates[0]?.request.ClientRequestToken).toBe(candidates[1]?.request.ClientRequestToken);
});

test("a serving proof failure quiesces the candidate to desired 0 and says so", async () => {
  const txn = await transaction();
  txn.healthy.mockResolvedValue(false);
  const first = await txn.invoke("deploy");
  expect(first.result, first.serialized).toMatchObject({ ok: false, error: { code: "EVE_HEALTH_FAILED",
    message: expect.stringContaining("Eden quiesced the candidate to desired 0; it is not serving.") } });
  expect(first.result.error!.diagnostics).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: "AWS-QUIESCED" }),
  ]));
  expect(txn.aws.desired).toBe(0);
  expect(first.serialized).not.toContain("may still serve and bill");
  // The rerun re-quiesces whatever is there and deploys again.
  txn.healthy.mockResolvedValue(true);
  const recovered = await txn.invoke("deploy");
  expect(recovered.result, recovered.serialized).toMatchObject({ ok: true });
});

test("a migration task that exits non-zero fails the deploy before serving starts", async () => {
  const txn = await transaction();
  txn.aws.control.failMigration = 75;
  const first = await txn.invoke("deploy");
  expect(first.result, first.serialized).toMatchObject({ ok: false, error: { code: "EVE_AWS_FENCE_REFUSED" } });
  expect(txn.aws.desired).toBe(0);
  expect((await txn.targetState()) ?? {}).not.toHaveProperty("lastDeployment");
});

test("a stack without this target's pinned identity is refused before any write and nothing is written", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  // The same name now resolves to a stack whose identity tags name another instance: foreign, never adopted.
  txn.aws.control.foreignStack = true;
  const writes = txn.aws.writes.length;
  const refused = await txn.invoke("deploy");
  expect(refused.result, refused.serialized).toMatchObject({ ok: false, error: { code: "EVE_AWS_OWNERSHIP_UNPROVEN" } });
  expect(txn.aws.writes).toHaveLength(writes);
  expect((await txn.targetState())?.stackId).toBe(txn.aws.stackId);
});

test("a stack with an operation in progress answers EVE_DEPLOY_BUSY before any write", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  txn.aws.control.readback = async (action, _request, original) => {
    const reply = await original();
    if (action !== "DescribeStacks") return reply;
    return { ...reply, Stacks: (reply.Stacks as AwsData[]).map((stack) => ({ ...stack, StackStatus: "UPDATE_IN_PROGRESS" })) };
  };
  const writes = txn.aws.writes.length;
  const busy = await txn.invoke("deploy");
  expect(busy.result, busy.serialized).toMatchObject({ ok: false, error: { code: "EVE_DEPLOY_BUSY" } });
  expect(txn.aws.writes).toHaveLength(writes);
});

test("deploys with the shipped entry, which the candidate template carries once", async () => {
  const txn = await transaction(transactionConfig, "shipped");
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  const candidate = txn.aws.writes.find(({ phase }) => phase === "candidate");
  const template = JSON.parse(String(candidate?.request.TemplateBody)) as { Mappings: { EdenEntry: { Source: { Value: string } } } };
  expect(template.Mappings.EdenEntry.Source.Value).toBe(EVE_AWS_ENTRY_SOURCE);
});

test("the exact public CNAME verifies DNS once HTTPS through the hostname answers", async () => {
  const txn = await transaction();
  const { aws, invoke, healthy, cname } = txn;
  cname.mockResolvedValue([aws.alb]);
  healthy.mockImplementation(async (endpoint, hostname) => endpoint === hostname || endpoint === aws.alb);
  const first = await invoke("deploy");
  expect(first.result, first.serialized).toMatchObject({ ok: true, deployment: { dns: { status: "verified" } } });
  expect(first.result, first.serialized).not.toMatchObject({ warnings: expect.arrayContaining([expect.objectContaining({ id: "EVE_AWS_DNS_PENDING" })]) });
});

test("an interrupted rolled-back-create cleanup still records the retained storage before the delete", async () => {
  const txn = await transaction();
  txn.aws.control.rollback = "create";
  // The cleanup's delete lands, then every stack read fails: the deploy answers indeterminate, but the entries
  // written before the delete went out already stand in the state file.
  let deleted = false;
  txn.aws.control.afterWrite = (phase) => { if (phase === "DeleteStack") deleted = true; };
  txn.aws.control.readback = async (action, _request, original) => {
    if (deleted && action === "DescribeStacks") {
      throw new AwsRequestFailure({ name: "ThrottlingException", message: "mock private AWS diagnostic" });
    }
    return original();
  };
  const first = await txn.invoke("deploy");
  expect(first.result, first.serialized).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
  const interrupted = await txn.targetState();
  expect(interrupted?.retained).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "AWS::EFS::FileSystem", createdAt: expect.any(String) }),
    expect.objectContaining({ kind: "AWS::Logs::LogGroup", createdAt: expect.any(String) }),
  ]));
  txn.aws.control.readback = undefined;
  txn.aws.control.afterWrite = undefined;
  txn.aws.control.rollback = undefined;
  // The rerun keeps the billing record: destroy reads absent and lists both retained members.
  const outcome = await txn.invoke("destroy");
  const result = outcome.result as { status?: string; retained: { id: string; createdAt?: string }[] };
  expect(outcome.result, outcome.serialized).toMatchObject({ ok: true, status: "absent" });
  expect(result.retained.some(({ id, createdAt }) => id.startsWith("fs-") && typeof createdAt === "string")).toBe(true);
  expect(result.retained.some(({ id, createdAt }) => id.startsWith("/eden/") && typeof createdAt === "string")).toBe(true);
});

test("an activation rollback whose drain is proved says the tasks stopped, never that the revision never started", async () => {
  const txn = await transaction();
  txn.aws.control.rollback = "activate";
  // Like run-time ECS: the rollback leaves the service task STOPPING for a minute before it stops.
  txn.aws.control.drainDelay = 60_000;
  const first = await txn.invoke("deploy");
  expect(first.result, first.serialized).toMatchObject({ ok: false, error: { code: "EVE_AWS_UPDATE_ROLLED_BACK",
    message: expect.stringContaining("CloudFormation rolled back the activation.") } });
  expect(first.serialized).not.toContain("never started");
  expect(first.serialized).toContain("not serving");
  expect(first.serialized).not.toContain("may still serve and bill");
  txn.aws.control.rollback = undefined;
  txn.aws.control.drainDelay = 0;
  const recovered = await txn.invoke("deploy");
  expect(recovered.result, recovered.serialized).toMatchObject({ ok: true });
});

test("an activation rollback whose drain is not proved answers indeterminate and says the candidate may still serve and bill", async () => {
  const txn = await transaction();
  txn.aws.control.rollback = "activate";
  txn.aws.control.drainDelay = 60_000;
  // The task network never drains: ECS keeps reporting a deployment that wants a task.
  let rolledBack = false;
  txn.aws.control.afterWrite = (phase) => { if (phase === "activate") rolledBack = true; };
  txn.aws.control.readback = async (action, _request, original) => {
    const reply = await original();
    if (!rolledBack || action !== "DescribeServices") return reply;
    return { ...reply, services: (reply.services as AwsData[]).map((service) => ({ ...service, desiredCount: 1,
      deployments: (service.deployments as AwsData[]).map((deployment) => ({ ...deployment, desiredCount: 1 })) })) };
  };
  const first = await txn.invoke("deploy");
  expect(first.result, first.serialized).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE",
    message: expect.stringContaining("may still serve and bill") } });
  expect(first.serialized).not.toContain("never started");
  expect(first.serialized).not.toContain("it is not serving");
  expect(first.serialized).toContain("drained");
});

test("a throttled read after the push answers indeterminate, never an ownership failure", async () => {
  const txn = await transaction();
  let pushed = false;
  txn.aws.control.afterPush = () => { pushed = true; };
  txn.aws.control.readback = async (action, _request, original) => {
    if (pushed && action === "DescribeImages") {
      throw new AwsRequestFailure({ name: "ThrottlingException", message: "mock private AWS diagnostic" });
    }
    return original();
  };
  const first = await txn.invoke("deploy");
  expect(first.result, first.serialized).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
  expect(first.serialized).not.toContain("EVE_AWS_OWNERSHIP_UNPROVEN");
});

test("a failed push, a destroy and a changed database still start the next deploy fresh", async () => {
  const txn = await transaction();
  // The push never lands: no deployment was ever proved, so nothing records a lastDeployment.
  txn.aws.control.failPush = true;
  expect((await txn.invoke("deploy")).result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
  const birth = (await txn.targetState())?.instance;
  txn.aws.control.failPush = false;
  expect((await txn.invoke("destroy")).result).toMatchObject({ ok: true, status: "destroyed" });
  // The completed destroy is recorded: the next deploy does not reuse the instance, so it never collides on the
  // first birth's retained log group, and a changed database is the fresh birth's own.
  const { writeFile: write, readFile: read } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const envFile = join(txn.root, "runtime.input");
  await write(envFile, (await read(envFile, "utf8")).replace("db.example.test", "db2.example.test"));
  const second = await txn.invoke("deploy");
  expect(second.result, second.serialized).toMatchObject({ ok: true });
  const reborn = await txn.targetState();
  expect(reborn?.instance).not.toBe(birth);
  expect(reborn?.stackId).not.toBeNull();
});

test("a denied read after a sent write is indeterminate, carrying the write and denial records", async () => {
  const txn = await transaction();
  // The candidate update lands but its answer never arrives; the next stack read is denied.
  txn.aws.control.lose.add("candidate");
  let armed = false;
  txn.aws.control.afterWrite = (phase) => { if (phase === "candidate") armed = true; };
  txn.aws.control.readback = async (action, _request, original) => {
    if (!armed || action !== "DescribeStacks") return original();
    throw new AwsRequestFailure({ name: "AccessDeniedException", message: "mock private AWS diagnostic",
      $fault: "client", $metadata: { httpStatusCode: 403, requestId: "fixture-request" }, $response: { statusCode: 403 } });
  };
  const first = await txn.invoke("deploy");
  expect(first.result.ok).toBe(false);
  expect(first.result.error!.code).toBe("DEPLOY_INDETERMINATE");
  expect(first.serialized).not.toContain("EVE_AWS_ACCESS_DENIED");
  expect(first.serialized).not.toContain("EVE_AWS_OWNERSHIP_UNPROVEN");
  const kinds = (first.result.error!.diagnostics ?? []).map((diagnostic) => diagnostic.code);
  expect(kinds).toContain("AWS-WRITE-FAILED");
  expect(kinds).toContain("AWS-ACCESS-DENIED");
  const denial = first.result.error!.diagnostics!.find((diagnostic) => diagnostic.code === "AWS-ACCESS-DENIED")!;
  expect(denial.message).toContain("cloudformation:DescribeStacks");
  expect(first.serialized).not.toContain("mock private AWS diagnostic");
});

test("an AccessDenied answer surfaces as a permission failure naming the action, never an ownership failure", async () => {
  const txn = await transaction();
  let pushed = false;
  txn.aws.control.afterPush = () => { pushed = true; };
  txn.aws.control.readback = async (action, _request, original) => {
    if (pushed && action === "DescribeImages") {
      throw new AwsRequestFailure({ name: "AccessDeniedException", message: "mock private AWS diagnostic",
        $fault: "client", $metadata: { httpStatusCode: 403, requestId: "fixture-request" }, $response: { statusCode: 403 } });
    }
    return original();
  };
  const first = await txn.invoke("deploy");
  expect(first.result, first.serialized).toMatchObject({ ok: false, error: { code: "EVE_AWS_ACCESS_DENIED",
    message: expect.stringContaining("ecr:DescribeImages") } });
  expect(first.result.error!.remediation).toContain("docs/aws-policy");
  expect(first.serialized).not.toContain("EVE_AWS_OWNERSHIP_UNPROVEN");
  expect(first.serialized).not.toContain("mock private AWS diagnostic");

  // A denied write is just as definitive: the create never lands, and the answer names the action.
  const denied = await transaction();
  denied.aws.control.mutation = async (phase) => {
    if (phase === "create") {
      throw new AwsRequestFailure({ name: "AccessDeniedException", message: "mock private AWS diagnostic",
        $fault: "client", $metadata: { httpStatusCode: 403, requestId: "fixture-request" }, $response: { statusCode: 403 } });
    }
  };
  const refused = await denied.invoke("deploy");
  expect(refused.result, refused.serialized).toMatchObject({ ok: false, error: { code: "EVE_AWS_ACCESS_DENIED",
    message: expect.stringContaining("cloudformation:CreateStack") } });
  expect(refused.serialized).not.toContain("EVE_AWS_OWNERSHIP_UNPROVEN");
  expect(denied.aws.status).toBe("MISSING");
});

test("an update proceeds when a drained predecessor deployment carries a state Eden does not know", async () => {
  const txn = await transaction();
  const { aws, invoke } = txn;
  expect((await invoke("deploy")).result.ok).toBe(true);
  // Real AWS keeps a replaced deployment listed for a while, and its state strings grow over time: the
  // service-deployments era added rollback states the legacy deployments array answers as plain strings. None of
  // that is Eden's to reject as unowned — the decisions match exact values, so an unknown or absent state simply
  // never reads as stable, drained or serving.
  // The stale entries are transient exactly as in real AWS: they answer the pre-mutation inspect and are gone by the
  // time the serving proof reads the service, where the proof requires the single primary deployment.
  let firstRead = true;
  aws.control.readback = async (action, _request, original) => {
    const reply = await original();
    if (action !== "DescribeServices" || !firstRead) return reply;
    firstRead = false;
    return { ...reply, services: (reply.services as AwsData[]).map((service) => ({ ...service,
      deployments: [...(service.deployments as AwsData[]),
        { id: "ecs-svc/0000", status: "INACTIVE", rolloutState: "ROLLBACK_COMPLETED", taskDefinition: (service.deployments as AwsData[])[0]?.taskDefinition,
          desiredCount: 0, runningCount: 0, pendingCount: 0 },
        { id: "ecs-svc/0001", status: "INACTIVE", taskDefinition: (service.deployments as AwsData[])[0]?.taskDefinition,
          desiredCount: 0, runningCount: 0, pendingCount: 0 }] })) };
  };
  const update = await invoke("deploy");
  expect(update.result, update.serialized).toMatchObject({ ok: true, command: "eden deploy" });
});

test("updates proceed when a fully-deprecated secret version answers without version stages", async () => {
  const txn = await transaction();
  const { invoke } = txn;
  expect((await invoke("deploy")).result.ok).toBe(true);
  expect((await invoke("deploy")).result.ok).toBe(true);
  // The third rotation drops the first version out of AWSPREVIOUS entirely. Real AWS answers that version with no
  // VersionStages key at all — captured live from the secrets service — and the fixture omits the key the same way.
  // Its write observation reads the stageless version before the update's pre-flight inspect ever does.
  const update = await invoke("deploy");
  expect(update.result, update.serialized).toMatchObject({ ok: true, command: "eden deploy" });
});

test("an invalid service count is an ownership failure that names the field and the value AWS returned", async () => {
  const txn = await transaction();
  const { aws, invoke } = txn;
  expect((await invoke("deploy")).result.ok).toBe(true);
  aws.control.readback = async (action, _request, original) => {
    const reply = await original();
    if (action !== "DescribeServices") return reply;
    return { ...reply, services: (reply.services as AwsData[]).map((service) => {
      const copy = { ...service };
      delete copy.desiredCount;
      return copy;
    }) };
  };
  const update = await invoke("deploy");
  expect(update.result, update.serialized).toMatchObject({ ok: false, error: { code: "EVE_AWS_OWNERSHIP_UNPROVEN" } });
  const diagnostic = update.result.error?.diagnostics?.find(({ code }) => code === "AWS-OWNERSHIP");
  expect(diagnostic?.message).toContain("service.desiredCount");
});
