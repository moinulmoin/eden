import { expect, test } from "vitest";

import { EVE_AWS_ENTRY_SOURCE } from "../dist/eve-aws-entry.js";
import type { AwsData } from "../src/eve-aws-api.js";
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
    message: expect.stringContaining("CloudFormation rolled back the first candidate update.") } });
  expect(first.result.error!.diagnostics!.some(({ code }) => code === "AWS-STACK-ROLLED-BACK")).toBe(true);
  txn.aws.control.rollback = undefined;
  const recovered = await txn.invoke("deploy");
  expect(recovered.result, recovered.serialized).toMatchObject({ ok: true });
});

test("a serving deploy's candidate rollback answers the definite code and the rerun recovers", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  txn.aws.control.rollback = "candidate";
  const update = await txn.invoke("deploy");
  expect(update.result, update.serialized).toMatchObject({ ok: false, error: { code: "EVE_AWS_UPDATE_ROLLED_BACK",
    message: expect.stringContaining("CloudFormation rolled back the candidate update.") } });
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
