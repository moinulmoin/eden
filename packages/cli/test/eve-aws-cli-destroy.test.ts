import { expect, test } from "vitest";

import type { AwsData } from "../src/eve-aws-api.js";
import { AwsRequestFailure } from "../src/eve-aws-api.js";
import { phases, transaction } from "./fixtures/aws-cli.js";

test("destroys an exact AWS deployment and lists what keeps billing", async () => {
  const txn = await transaction();
  const { aws, invoke } = txn;
  expect((await invoke("deploy")).result.ok).toBe(true);
  const outcome = await invoke("destroy");
  expect(aws.fixtureErrors).toEqual([]);
  expect(outcome.result, outcome.serialized).toMatchObject({ ok: true, command: "eden destroy", status: "destroyed",
    warnings: expect.arrayContaining([expect.objectContaining({ id: "EVE_AWS_DATA_RETAINED" })]) });
  const result = outcome.result as { retained: { id: string; reason: string; createdAt?: string }[] };
  const storage = result.retained.filter(({ reason }) => reason.includes("retained"));
  // The file system and the log group are listed with the creation times stamped before the delete; task metadata
  // the delete left behind is named too, and the external resources are never claimed removed.
  expect(storage.some(({ id, createdAt }) => id.startsWith("fs-") && typeof createdAt === "string")).toBe(true);
  expect(storage.some(({ id, createdAt }) => id.startsWith("/eden/") && typeof createdAt === "string")).toBe(true);
  expect(result.retained.some(({ id }) => id.startsWith("postgres:"))).toBe(true);
  expect(phases(txn).filter((phase) => phase === "DeleteStack")).toEqual(["DeleteStack"]);
  // The tombstone write: the state file says the stack is gone and carries the retained entries.
  const state = await txn.targetState();
  expect(state).toMatchObject({ stackId: null });
  expect(state).toHaveProperty("lastDeployment");
  expect(state?.retained).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "AWS::EFS::FileSystem", createdAt: expect.any(String) }),
    expect.objectContaining({ kind: "AWS::Logs::LogGroup", createdAt: expect.any(String) }),
  ]));
});

test("re-proves absence on repeated destroy without writing and still emits the retained warning", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  expect((await txn.invoke("destroy")).result).toMatchObject({ ok: true, status: "destroyed" });
  const writes = txn.aws.writes.length;
  const repeated = await txn.invoke("destroy");
  expect(repeated.result, repeated.serialized).toMatchObject({ ok: true, status: "absent",
    warnings: expect.arrayContaining([expect.objectContaining({ id: "EVE_AWS_DATA_RETAINED" })]) });
  const result = repeated.result as { retained: { id: string; reason: string }[] };
  expect(result.retained.some(({ id }) => id.startsWith("fs-"))).toBe(true);
  expect(result.retained.some(({ id }) => id.startsWith("/eden/"))).toBe(true);
  // Nothing but reads: no delete, no update, nothing.
  expect(txn.aws.writes).toHaveLength(writes);
});

test("destroy on a target nothing was ever deployed to answers absent and writes nothing", async () => {
  const txn = await transaction();
  const outcome = await txn.invoke("destroy");
  expect(outcome.result, outcome.serialized).toMatchObject({ ok: true, status: "absent" });
  expect(txn.aws.writes).toHaveLength(0);
  expect((await txn.targetState()) === null || (await txn.targetState())?.stackId === null).toBe(true);
});

test("a same-name log group that is not the retained one is listed as unverified, never with its creation time", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  expect((await txn.invoke("destroy")).result).toMatchObject({ ok: true, status: "destroyed" });
  // Like real AWS: the operator deleted the retained group and a different group with the same name exists now.
  txn.aws.recreateLogGroup();
  const repeated = await txn.invoke("destroy");
  const result = repeated.result as { retained: { id: string; reason: string; createdAt?: string }[] };
  const logGroup = result.retained.find(({ id }) => id.startsWith("/eden/"));
  expect(logGroup).toMatchObject({
    reason: "A log group with this name exists, but Eden cannot verify it is the one Eden created.",
  });
  expect(logGroup).not.toHaveProperty("createdAt");
});

test("retained entries leave the listing once the operator removes them", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  expect((await txn.invoke("destroy")).result).toMatchObject({ ok: true, status: "destroyed" });
  txn.aws.forgetRetained("all");
  const repeated = await txn.invoke("destroy");
  const result = repeated.result as { retained: { id: string; reason: string }[] };
  expect(result.retained.some(({ id }) => id.startsWith("fs-") || id.startsWith("/eden/"))).toBe(false);
  const state = await txn.targetState();
  expect((state?.retained as { kind: string }[] | undefined)?.some(({ kind }) =>
    kind === "AWS::EFS::FileSystem" || kind === "AWS::Logs::LogGroup")).toBe(false);
});

test("a rolled-back first create destroys without a quiesce and lists its retained storage", async () => {
  const txn = await transaction();
  txn.aws.control.rollback = "create";
  expect((await txn.invoke("deploy")).result).toMatchObject({ ok: false, error: { code: "EVE_AWS_CREATE_ROLLED_BACK" } });
  txn.aws.control.rollback = undefined;
  // Re-stage the rolled-back create: the retry collides on the log group and leaves its own retained members behind.
  const collided = await txn.invoke("deploy");
  expect(collided.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_CREATE_ROLLED_BACK" } });
  const outcome = await txn.invoke("destroy");
  expect(outcome.result, outcome.serialized).toMatchObject({ ok: true, status: "absent" });
  const result = outcome.result as { retained: { id: string; reason: string; createdAt?: string }[] };
  expect(result.retained.filter(({ reason }) => reason.includes("retained")).length).toBeGreaterThanOrEqual(2);
});

test("destroy does not claim proved absence when the retained-storage reads fail after the delete", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  let deleted = false;
  txn.aws.control.afterWrite = (phase) => { if (phase === "DeleteStack") deleted = true; };
  txn.aws.control.readback = async (action, request, original) => {
    if (deleted && (action === "DescribeLogGroups" || action === "DescribeFileSystems")) {
      throw new AwsRequestFailure({ name: "TimeoutError", message: "mock private AWS diagnostic" });
    }
    return original();
  };
  const outcome = await txn.invoke("destroy");
  expect(outcome.result, outcome.serialized).toMatchObject({ ok: false, error: { code: "EVE_DESTROY_ABSENCE_UNPROVEN" } });
  expect(outcome.result).toMatchObject({ status: "indeterminate" });
  expect(outcome.serialized).not.toContain("mock private AWS diagnostic");
  // The tombstone already stands: the rerun does not delete again, it re-reads the listing and answers absent.
  txn.aws.control.readback = undefined;
  const recovered = await txn.invoke("destroy");
  expect(recovered.result, recovered.serialized).toMatchObject({ ok: true, status: "absent" });
  expect(phases(txn).filter((phase) => phase === "DeleteStack")).toHaveLength(1);
});

test("a throttled read while a delete settles never stands for the stack's absence", async () => {
  const txn = await transaction();
  const { aws, invoke } = txn;
  expect((await invoke("deploy")).result.ok).toBe(true);
  const before = await txn.targetState();
  // The discovery read sees the delete in progress; reads of it after that are throttled twice, then not-found. A
  // throttle retries and never stands for the stack's absence: only the read's own not-found ends the watch, no
  // delete is sent, and a watch that never settles fails indeterminate with the state file untouched.
  let discovered = false;
  let throttled = 0;
  let notFound = false;
  aws.control.readback = async (action, _request, original) => {
    if (action !== "DescribeStacks") return original();
    if (!discovered) {
      discovered = true;
      const reply = await original();
      return { ...reply, Stacks: (reply.Stacks as AwsData[]).map((stack) => ({ ...stack, StackStatus: "DELETE_IN_PROGRESS" })) };
    }
    // Throttled through one whole read's retry budget, then the read's own not-found on the next. Neither the
    // throttle nor the wait may stand in for a write, and only the not-found ends the watch as absence — a watch
    // that treated the first read's failure as the stack's absence never reads this far.
    if (throttled < 4) { throttled++; throw new AwsRequestFailure({ name: "ThrottlingException", message: "mock private AWS diagnostic" }); }
    notFound = true;
    throw new AwsRequestFailure({ name: "ValidationError", message: `Stack with id ${aws.stackId} does not exist` });
  };
  const outcome = await invoke("destroy");
  expect(throttled).toBe(4);
  expect(notFound).toBe(true);
  expect(outcome.result, outcome.serialized).toMatchObject({ ok: true, status: "absent" });
  expect(phases(txn).filter((phase) => phase === "DeleteStack")).toHaveLength(0);
  // The stack really is gone, so the state now says so — on the not-found read, never on the throttled ones.
  expect(await txn.targetState()).toMatchObject({ stackId: null, instance: before?.instance });
  expect((outcome.result as { retained: { id: string }[] }).retained.length).toBeGreaterThan(0);
});

test("an interruption after the delete lands still lists the retained storage the next destroy re-reads", async () => {
  const txn = await transaction();
  const { aws, invoke } = txn;
  expect((await invoke("deploy")).result.ok).toBe(true);
  // The delete lands, then every stack read is throttled: the command fails before the tombstone write. The entries
  // written before the delete went out are what the state file already carries.
  let deleted = false;
  aws.control.afterWrite = (phase) => { if (phase === "DeleteStack") deleted = true; };
  aws.control.readback = async (action, _request, original) => {
    if (deleted && action === "DescribeStacks") {
      throw new AwsRequestFailure({ name: "ThrottlingException", message: "mock private AWS diagnostic" });
    }
    return original();
  };
  const outcome = await invoke("destroy");
  expect(outcome.result, outcome.serialized).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
  const interrupted = await txn.targetState();
  expect(interrupted?.retained).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "AWS::EFS::FileSystem", createdAt: expect.any(String) }),
    expect.objectContaining({ kind: "AWS::Logs::LogGroup", createdAt: expect.any(String) }),
  ]));
  aws.control.readback = undefined;
  aws.control.afterWrite = undefined;
  // The rerun deletes nothing again: the name is free, and the retained list the file carried is re-read live with
  // both storage members still billing — never an empty list.
  const recovered = await invoke("destroy");
  expect(recovered.result, recovered.serialized).toMatchObject({ ok: true, status: "absent" });
  expect(phases(txn).filter((phase) => phase === "DeleteStack")).toHaveLength(1);
  const result = recovered.result as { retained: { id: string; reason: string; createdAt?: string }[] };
  expect(result.retained.some(({ id, createdAt }) => id.startsWith("fs-") && typeof createdAt === "string")).toBe(true);
  expect(result.retained.some(({ id, createdAt }) => id.startsWith("/eden/") && typeof createdAt === "string")).toBe(true);
});

test("a network that never drains leaves destroy indeterminate without deleting", async () => {
  const txn = await transaction();
  const { aws, invoke } = txn;
  expect((await invoke("deploy")).result.ok).toBe(true);
  aws.control.readback = async (action, _request, original) => {
    const reply = await original();
    if (action !== "DescribeServices") return reply;
    return { ...reply, services: (reply.services as AwsData[]).map((service) => ({ ...service, desiredCount: 1,
      deployments: (service.deployments as AwsData[]).map((deployment) => ({ ...deployment, desiredCount: 1 })) })) };
  };
  const outcome = await invoke("destroy");
  expect(outcome.result, outcome.serialized).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE",
    message: expect.stringContaining("did not drain") } });
  expect(phases(txn).filter((phase) => phase === "DeleteStack")).toHaveLength(0);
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
  const busy = await txn.invoke("destroy");
  expect(busy.result, busy.serialized).toMatchObject({ ok: false, error: { code: "EVE_DEPLOY_BUSY" } });
  expect(txn.aws.writes).toHaveLength(writes);
});

test("a stack without this target's pinned identity is never destroyed", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  txn.aws.control.foreignStack = true;
  const writes = txn.aws.writes.length;
  const refused = await txn.invoke("destroy");
  expect(refused.result, refused.serialized).toMatchObject({ ok: false, error: { code: "EVE_AWS_OWNERSHIP_UNPROVEN" } });
  expect(txn.aws.writes).toHaveLength(writes);
  expect(phases(txn).filter((phase) => phase === "DeleteStack")).toHaveLength(0);
});
