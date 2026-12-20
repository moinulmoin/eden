import { mkdir, readFile, readdir, readlink, symlink, unlink, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:https";
import { type AddressInfo, type LookupFunction, Socket, type TcpSocketConnectOpts } from "node:net";
import { basename, dirname, join } from "node:path";
import tls from "node:tls";
import { CloudFormationClient, CreateStackCommand, DeleteStackCommand, UpdateStackCommand } from "@aws-sdk/client-cloudformation";
import { afterEach, expect, test, vi } from "vitest";

import { type AwsData, AwsRequestFailure } from "../src/eve-aws-api.js";
import { type AwsDeployment, awsResourceNames } from "../src/eve-aws-contract.js";
import { renderAwsTargetGrants } from "../src/eve-aws-iam.js";
import { createAwsApi } from "../src/eve-aws-sdk.js";
import { EveCliError } from "../src/eve.js";
import { canary, currentPointer, dbUrl, fakeProvider, fixture, jsonOutcome, phases, selfSigned, transaction, type Transaction, transactionConfig, unexpected } from "./fixtures/aws-cli.js";

async function cloudFormationFailure(action: string, code: string, statusCode: number, header = true): Promise<never> {
  const requestId = "44663311-abcd-4d3a-90a9-aaaaaaaaaaaa";
  const client = new CloudFormationClient({
    region: "us-east-1", maxAttempts: 1, credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
    requestHandler: { async handle() {
      const body = `<ErrorResponse><Error><Type>${statusCode < 500 ? "Sender" : "Receiver"}</Type><Code>${code}</Code>` +
        `<Message>${canary}</Message></Error><RequestId>${requestId}</RequestId></ErrorResponse>`;
      return { response: { statusCode, headers: header ? { "x-amzn-requestid": requestId } : {}, body: Buffer.from(body) } };
    } },
  });
  const Command = action === "CreateStack" ? CreateStackCommand : action === "UpdateStack" ? UpdateStackCommand : DeleteStackCommand;
  try {
    await client.send(new Command({ StackName: "fixture" }));
  } catch (error: unknown) {
    throw new AwsRequestFailure(error);
  } finally {
    client.destroy();
  }
  throw new Error("The offline AWS error response was not rejected.");
}

async function deployed(txn: Transaction) {
  const outcome = await txn.invoke("deploy");
  expect(outcome.result.ok, outcome.serialized).toBe(true);
  return (outcome.result as { deployment: AwsDeployment }).deployment;
}

async function destroyed(txn: Transaction, status: "destroyed" | "absent" = "destroyed") {
  const outcome = await txn.invoke("destroy");
  expect(outcome.result, outcome.serialized).toMatchObject({ ok: true, status });
  await expect(readlink(txn.current)).rejects.toHaveProperty("code", "ENOENT");
  return (outcome.result as { retained: readonly { id: string }[] }).retained.map(({ id }) => id);
}

test("proves recent commits and a refused update without scanning 101 older event pages", async () => {
  const txn = await transaction();
  const { aws } = txn;
  await deployed(txn);
  let olderReads = 0;
  aws.control.readback = async (action, request, original) => {
    if (action !== "DescribeStackEvents") return original();
    if (typeof request.NextToken === "string" && request.NextToken.startsWith("older-")) {
      olderReads++;
      const index = Number(request.NextToken.slice("older-".length));
      const stack = { StackId: aws.stackId, ResourceType: "AWS::CloudFormation::Stack", PhysicalResourceId: aws.stackId,
        ClientRequestToken: `prior-update-${index}` };
      return { StackEvents: [{ ...stack, ResourceStatus: "UPDATE_COMPLETE" }, { ...stack, ResourceStatus: "UPDATE_IN_PROGRESS" }],
        ...(index < 100 ? { NextToken: `older-${index + 1}` } : {}) };
    }
    const page = await original();
    return page.NextToken === undefined ? { ...page, NextToken: "older-0" } : page;
  };
  aws.control.mutation = async (phase, action) => {
    if (phase === "quiesce") await cloudFormationFailure(action, "AccessDenied", 403);
  };
  const refused = await txn.invoke("deploy");
  expect(refused.result, refused.serialized).toMatchObject({ ok: false, error: {
    code: "DEPLOY_INDETERMINATE", message: expect.stringContaining("AWS refused UpdateStack (AccessDenied)"),
  } });
  expect(phases(txn).at(-1)).toBe("quiesce");
  const refusedToken = aws.writes.at(-1)!.request.ClientRequestToken;
  const start = aws.reads.length;
  const before = aws.writes.length;
  let eventPages: AwsData[] | undefined;
  aws.control.mutation = async () => {
    eventPages ??= aws.reads.slice(start).filter(({ action }) => action === "DescribeStackEvents").map(({ request }) => request);
  };
  await deployed(txn);
  expect(eventPages).toEqual([{ StackName: aws.stackId }]);
  expect(olderReads).toBe(0);
  expect(aws.writes[before]?.request.ClientRequestToken).not.toBe(refusedToken);
  const [terminal] = await txn.evidenceFiles("terminal", (path) => path.endsWith("/not-landed.json"));
  expect(JSON.parse(terminal!)).toMatchObject({ requestToken: refusedToken });
});

function dieAfter(txn: Transaction, stopped: string) {
  txn.aws.control.afterWrite = (phase) => {
    if (phase !== stopped) return;
    txn.aws.control.readback = async () => { throw new AwsRequestFailure({ name: "TimeoutError", message: "private interrupted reply" }); };
  };
  return () => {
    txn.aws.control.readback = undefined;
    txn.aws.control.afterWrite = undefined;
  };
}

test("refreshes a stale stopped-task listing when destroy reconciles a lost job reply", async () => {
  const txn = await transaction();
  const { aws } = txn;
  aws.control.lose.add("connectivity");
  const restore = dieAfter(txn, "connectivity");
  const first = await txn.invoke("deploy");
  expect(first.result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE",
    message: expect.stringContaining("RunTask got no AWS answer and may still land; the reads did not prove its outcome: an AWS read failed") } });
  restore();
  const startedBy = aws.writes.at(-1)?.request.startedBy;
  expect(typeof startedBy).toBe("string");
  let inventories = 0;
  let stale: string | undefined;
  aws.control.readback = async (action, request, original) => {
    if (action === "ListTasks" && request.startedBy === startedBy) inventories++;
    const reply = await original();
    if (action !== "ListTasks" || request.desiredStatus !== "STOPPED" || request.nextToken !== undefined ||
        inventories !== 1 || stale !== undefined) return reply;
    const taskArns = reply.taskArns as string[];
    const [job] = taskArns;
    if (job === undefined) throw new Error("The lost job must be in the stopped-task fixture.");
    stale = job.replace(/[^/]+$/u, "f".repeat(32));
    return { ...reply, taskArns: [...taskArns, stale] };
  };
  await aws.clock.sleep(34_000);
  await destroyed(txn);
  expect(inventories).toBe(2);
  expect(aws.reads.some(({ action, request }) => action === "DescribeTasks" && (request.tasks as string[]).includes(stale!))).toBe(true);
  expect(aws.writes.filter(({ action }) => action === "RunTask")).toHaveLength(1);
  const results = (await txn.evidenceFiles("receipts", (path) => path.endsWith("-connectivity-result.json")))
    .map((text) => JSON.parse(text) as AwsData);
  expect(results).toMatchObject([{ requestToken: startedBy, fields: { startedBy, exitCode: 0 } }]);
});

test.each(["finishes", "stays pending"] as const)("reconciles without replay when the exact interrupted job %s", async (outcome) => {
  const txn = await transaction();
  const { aws } = txn;
  aws.control.lose.add("connectivity");
  const restore = dieAfter(txn, "connectivity");
  const interrupt = aws.control.afterWrite!;
  let job: AwsData | undefined;
  aws.control.afterWrite = (...args) => {
    if (args[0] === "connectivity") [job] = args[3].tasks as AwsData[];
    return interrupt(...args);
  };
  expect((await txn.invoke("deploy")).result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE",
    message: expect.stringContaining("RunTask got no AWS answer and may still land; the reads did not prove its outcome: an AWS read failed") } });
  restore();
  const { taskArn, startedBy } = job!;
  const start = aws.writes.length;
  const startTime = aws.clock.now();
  const stopAfter = outcome === "finishes" ? 40_000 : Infinity;
  const observations = new Set<string>();
  aws.control.readback = async (action, request, original) => {
    const reply = await original();
    const elapsed = aws.clock.now() - startTime;
    if (action === "ListTasks" && elapsed < stopAfter) {
      if (request.startedBy === startedBy && elapsed >= 500) return { taskArns: [taskArn] };
      if (request.desiredStatus === "STOPPED") {
        return { ...reply, taskArns: (reply.taskArns as string[]).filter((arn) => arn !== taskArn) };
      }
    }
    if (action !== "DescribeTasks" || elapsed >= stopAfter + 500) return reply;
    return { ...reply, tasks: (reply.tasks as AwsData[]).map((task) => {
      if (task.taskArn !== taskArn) return task;
      if (elapsed < stopAfter) {
        observations.add("PENDING");
        return { ...task, desiredStatus: "RUNNING", lastStatus: "PENDING", containers: [] };
      }
      observations.add("STOPPED without exit");
      return { ...task, containers: (task.containers as AwsData[]).map((container) => ({ ...container, exitCode: undefined })) };
    }) };
  };
  const result = await txn.invoke("destroy");
  const receipts = (await txn.evidenceFiles("receipts", (path) => path.endsWith("-connectivity-result.json")))
    .map((text) => JSON.parse(text) as AwsData);
  if (outcome === "finishes") {
    expect(result.result, result.serialized).toMatchObject({ ok: true, status: "destroyed" });
    expect(observations).toEqual(new Set(["PENDING", "STOPPED without exit"]));
    expect(receipts).toMatchObject([{ requestToken: startedBy, fields: { taskArn, startedBy, exitCode: 0 } }]);
  } else {
    expect(result.result).toMatchObject({ ok: false, status: "indeterminate", error: {
      code: "DEPLOY_INDETERMINATE", message: expect.stringContaining(String(startedBy)),
    } });
    expect(observations).toEqual(new Set(["PENDING"]));
    expect(aws.clock.now() - startTime).toBe(6 * 60_000);
    expect(receipts).toEqual([]);
    expect(aws.writes).toHaveLength(start);
  }
  expect(aws.writes.filter(({ action }) => action === "RunTask")).toHaveLength(1);
});

function expireProofWindow(txn: Transaction, phase: string) {
  const { aws } = txn;
  aws.control.mutation = async (sent) => {
    if (sent !== phase) return;
    aws.control.mutation = undefined;
    aws.control.readback = async (_action, _request, read) => {
      aws.control.readback = undefined;
      await aws.clock.sleep(15 * 60_000);
      return read();
    };
  };
}

async function expectPending(txn: Transaction) {
  const before = txn.aws.writes.length;
  const result = await txn.invoke("preflight");
  expect(result.result).toMatchObject({
    ok: false,
    checks: expect.arrayContaining([{ id: "AWS-OWNERSHIP", status: "failed", message: expect.any(String),
      remediation: expect.stringMatching(/run deploy to reconcile, or destroy/iu) }]),
    error: { code: "DEPLOY_INDETERMINATE" },
  });
  expect(txn.aws.writes).toHaveLength(before);
}

async function expectNoReplay(txn: Transaction) {
  const tokens = txn.aws.writes.flatMap(({ request }) => {
    const token = request.ClientRequestToken ?? request.clientToken;
    return token === undefined ? [] : [token];
  });
  expect(new Set(tokens).size).toBe(tokens.length);
  const publish = txn.aws.writes.filter(({ phase }) => phase === "PutImage").map(({ request }) => request.imageTag);
  expect(new Set(publish).size).toBe(publish.length);
  const untag = txn.aws.writes.filter(({ phase }) => phase === "BatchDeleteImage").map(({ request }) => JSON.stringify(request.imageIds));
  expect(new Set(untag).size).toBe(untag.length);
  const requests = (await txn.evidenceFiles("receipts", (path) => path.endsWith("-request.json")))
    .map((text) => String((JSON.parse(text) as { requestToken: string }).requestToken));
  expect(requests).toHaveLength(txn.aws.writes.length);
  expect(new Set(requests).size).toBe(requests.length);
  const responses = await txn.evidenceFiles("receipts", (path) => path.endsWith("-response.json"));
  expect(responses).toHaveLength(requests.length);
  expect(new Set(responses.map((text) => (JSON.parse(text) as AwsData).requestToken))).toEqual(new Set(requests));
  expect(responses.join("\n")).not.toContain(canary);
}

test("pins the granted instance across two no-send deploys and rotates only after delete proof", async () => {
  const config = { ...transactionConfig, cfnRoleArn: "arn:aws:iam::123456789012:role/eden-test-provisioner" };
  const txn = await transaction(config);
  const selector = { projectRoot: txn.root, environment: "preview", name: "fixture" } as const;
  const render = () => renderAwsTargetGrants(config, selector);
  const [initial, concurrent] = await Promise.all([render(), render()]);
  expect(concurrent).toEqual(initial);
  const cluster = `arn:aws:ecs:${config.region}:${config.account}:cluster/${awsResourceNames(initial.identity).cluster}`;
  expect(JSON.stringify(initial.caller)).toContain(cluster);
  expect(JSON.stringify(initial.bootstrap)).toContain(cluster);
  expect(JSON.parse(await readFile(join(txn.state, "birth-initial.json"), "utf8"))).toMatchObject({ identity: initial.identity });
  const { assertScope } = txn.aws.api;
  const intents = async () => (await txn.evidenceFiles("terminal", (path) => path.endsWith("/intent.json")))
    .map((text) => JSON.parse(text) as AwsData);
  txn.aws.control.readback = async (action, request, original) => {
    if (action === "DescribeClusters") expect(request.clusters).toEqual([cluster]);
    return original();
  };
  for (const number of [1, 2]) {
    const readsBefore = txn.aws.reads.length;
    txn.aws.api.assertScope = async () => {
      txn.aws.control.wrongScope = (await intents()).length >= number;
      await assertScope();
    };
    const stopped = await txn.invoke("deploy");
    expect(stopped.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_SCOPE_MISMATCH" } });
    expect(txn.aws.writes).toHaveLength(0);
    expect(txn.aws.reads.slice(readsBefore).some(({ action }) => action === "DescribeClusters")).toBe(true);
    expect(await intents()).toHaveLength(number);
    expect(await render()).toEqual(initial);
  }
  expect((await intents()).map(({ instance }) => instance)).toEqual([initial.identity.instance, initial.identity.instance]);
  txn.aws.api.assertScope = assertScope;
  txn.aws.control.wrongScope = false;
  txn.aws.control.readback = undefined;
  await deployed(txn);
  expect(txn.aws.births[0]?.instance).toBe(initial.identity.instance);
  expect(await txn.evidenceFiles("terminal", (path) => path.endsWith("/abort.json"))).toHaveLength(2);
  const revive = dieAfter(txn, "DeleteStack");
  expect((await txn.invoke("destroy")).result.ok).toBe(false);
  expect(txn.aws.status).toBe("DELETE_COMPLETE");
  expect(await render()).toEqual(initial);
  revive();
  await destroyed(txn, "absent");
  const next = await render();
  const destroyIntent = (await intents()).find(({ operation }) => operation === "destroy")!;
  const nextPin = join(txn.state, `birth-${String(destroyIntent.generationId)}.json`);
  const savedPin = await readFile(nextPin, "utf8");
  await writeFile(nextPin, `${JSON.stringify({ ...JSON.parse(savedPin) as AwsData, identity: initial.identity }, null, 2)}\n`);
  const before = txn.aws.writes.length;
  await expect(render()).rejects.toMatchObject({ code: "EVE_AWS_OWNERSHIP_UNPROVEN" });
  expect((await txn.invoke("deploy")).result).toMatchObject({ ok: false, error: { code: "EVE_AWS_OWNERSHIP_UNPROVEN" } });
  expect(txn.aws.writes).toHaveLength(before);
  await writeFile(nextPin, savedPin);
  const nextCluster = `arn:aws:ecs:${config.region}:${config.account}:cluster/${awsResourceNames(next.identity).cluster}`;
  expect(nextCluster).not.toBe(cluster);
  for (const doc of [next.caller, next.bootstrap]) {
    expect(JSON.stringify(doc)).toContain(nextCluster);
    expect(JSON.stringify(doc)).not.toContain(initial.identity.instance);
  }
  await deployed(txn);
  expect(txn.aws.births.at(-1)?.instance).toBe(next.identity.instance);
  await expectNoReplay(txn);
});

test("a linked AWS birth record cannot authorize reads or a create", async () => {
  const txn = await transaction();
  await renderAwsTargetGrants(transactionConfig, { projectRoot: txn.root, environment: "preview", name: "fixture" });
  const pin = join(txn.state, "birth-initial.json");
  const foreign = join(txn.root, "other-birth.json");
  await writeFile(foreign, await readFile(pin, "utf8"));
  await unlink(pin);
  await symlink(foreign, pin);
  const stopped = await txn.invoke("deploy");
  expect(stopped.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_OWNERSHIP_UNPROVEN" } });
  expect(txn.aws.writes).toHaveLength(0);
  expect(txn.aws.reads.some(({ action }) => action === "DescribeClusters")).toBe(false);
});

test("aborts a no-send intent after the AWS identity changed, then advances the original birth", async () => {
  const txn = await transaction();
  const prior = await deployed(txn);
  const current = await readlink(txn.current);
  const start = txn.aws.writes.length;
  const assertScope = txn.aws.api.assertScope;
  txn.aws.api.assertScope = async () => {
    if ((await txn.evidenceFiles("terminal", (path) => path.endsWith("/intent.json"))).length > 1) txn.aws.control.wrongScope = true;
    await assertScope();
  };
  const failed = await txn.invoke("deploy");
  expect(failed.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_SCOPE_MISMATCH" } });
  expect(txn.aws.writes).toHaveLength(start);
  expect(await readlink(txn.current)).toBe(current);
  txn.aws.api.assertScope = assertScope;
  txn.aws.control.wrongScope = false;
  await expectPending(txn);
  expect(await deployed(txn)).toMatchObject({ stackId: prior.stackId });
  expect(phases(txn).slice(start)[0]).toBe("quiesce");
  const [abort] = await txn.evidenceFiles("terminal", (path) => path.endsWith("/abort.json"));
  expect(JSON.parse(abort!)).toMatchObject({ reason: "no-request" });
  await expectNoReplay(txn);
});

// A subnet below /27 or with fewer than eight free addresses, read fresh where the first CreateStack is about to be sent.
const shrinkSubnet = (txn: Transaction) => {
  txn.aws.control.readback = async (action, _request, original) => {
    const reply = await original();
    if (action !== "DescribeSubnets") return reply;
    const [first, ...rest] = reply.Subnets as AwsData[];
    return { ...reply, Subnets: [{ ...first, CidrBlock: "10.0.1.0/28", AvailableIpAddressCount: 5 }, ...rest] };
  };
};

const expectCapacityRefused = (outcome: Awaited<ReturnType<Transaction["invoke"]>>) => {
  expect(outcome.code).toBe(1);
  expect(outcome.result, outcome.serialized).toMatchObject({ ok: false, error: { code: "EVE_AWS_NETWORK_INVALID",
    message: expect.stringContaining(`Subnet ${transactionConfig.subnets[0]} is a /28 with 5 free IPv4 addresses`) } });
};

test("checks subnet capacity again before the first CreateStack after an interrupted first deploy", async () => {
  const txn = await transaction();
  const assertScope = txn.aws.api.assertScope;
  txn.aws.api.assertScope = async () => {
    if ((await txn.evidenceFiles("terminal", (path) => path.endsWith("/intent.json"))).length > 0) txn.aws.control.wrongScope = true;
    await assertScope();
  };
  const interrupted = await txn.invoke("deploy");
  expect(interrupted.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_SCOPE_MISMATCH" } });
  expect(txn.aws.writes).toHaveLength(0);
  txn.aws.api.assertScope = assertScope;
  txn.aws.control.wrongScope = false;

  shrinkSubnet(txn);
  expectCapacityRefused(await txn.invoke("deploy"));
  expect(phases(txn)).not.toContain("create");
  const [abort] = await txn.evidenceFiles("terminal", (path) => path.endsWith("/abort.json"));
  expect(JSON.parse(abort!)).toMatchObject({ reason: "no-request" });
});

test("checks subnet capacity again before the first CreateStack after a refused create proved not landed", async () => {
  const txn = await transaction();
  txn.aws.control.mutation = async (sent, action) => {
    if (sent === "create") await cloudFormationFailure(action, "AccessDenied", 403);
  };
  const denied = await txn.invoke("deploy");
  expect(denied.result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE",
    message: expect.stringContaining("AWS refused CreateStack (AccessDenied)") } });
  expect(phases(txn)).toEqual(["create"]);
  txn.aws.control.mutation = undefined;

  shrinkSubnet(txn);
  expectCapacityRefused(await txn.invoke("deploy"));
  expect(phases(txn)).toEqual(["create"]);
  expect(await txn.evidenceFiles("terminal")).toContainEqual(expect.stringContaining('"action": "CreateStack"'));
});

test("a first-create capacity refusal leaves no intent: choosing other subnets, as its remediation says, lets preflight and deploy proceed", async () => {
  // The operator first selects two subnets; the first fills up between preflight's read and the fresh read before the
  // first CreateStack. Then the operator selects two others.
  const small = ["subnet-0aaaaaaa", "subnet-0bbbbbbb"];
  const txn = await transaction();
  await writeFile(join(txn.root, "aws.json"), JSON.stringify({ ...transactionConfig, subnets: small }));
  let reads = 0;
  txn.aws.control.readback = async (action, request, original) => {
    const reply = await original();
    const ids = request.SubnetIds as string[] | undefined;
    if (action !== "DescribeSubnets" || !ids?.includes(small[0]!)) return reply;
    const full = reads++ > 0;
    return { ...reply, Subnets: (reply.Subnets as AwsData[]).map((row, i) => ({ ...row, SubnetId: small[i],
      ...(i === 0 && full ? { CidrBlock: "10.0.1.0/28", AvailableIpAddressCount: 5 } : {}) })) };
  };
  const refused = await txn.invoke("deploy");
  expect(refused.code).toBe(1);
  expect(refused.result, refused.serialized).toMatchObject({ ok: false, error: { code: "EVE_AWS_NETWORK_INVALID",
    message: expect.stringContaining(`Subnet ${small[0]} is a /28 with 5 free IPv4 addresses`),
    remediation: expect.stringContaining("set subnets in the AWS config") } });
  expect(reads).toBe(2);
  expect(txn.aws.writes).toHaveLength(0);
  expect(await txn.evidenceFiles("terminal", (path) => path.endsWith("/intent.json"))).toEqual([]);

  await writeFile(join(txn.root, "aws.json"), JSON.stringify(transactionConfig));
  const preflight = await txn.invoke("preflight");
  expect(preflight.result, preflight.serialized).toMatchObject({ ok: true });
  const deploy = await txn.invoke("deploy");
  expect(deploy.result, deploy.serialized).toMatchObject({ ok: true });
  expect(phases(txn)[0]).toBe("create");
});

test.each(["create", "quiesce", "CompleteLayerUpload", "PutImage", "PutSecretValue", "migration"] as const)(
  "proves a landed %s from reads before sending a fresh quiesce",
  async (phase) => {
    const txn = await transaction();
    const previous = phase === "quiesce" ? await deployed(txn) : undefined;
    const oldPointer = await currentPointer(txn.current);
    const revive = dieAfter(txn, phase);
    const stopped = await txn.invoke("deploy");
    expect(stopped.result.ok, stopped.serialized).toBe(false);
    expect(phases(txn).at(-1)).toBe(phase);
    const { stackId, nonce } = txn.aws;
    const interrupted = txn.aws.writes.at(-1)!;
    expect(txn.aws.desired).toBe(0);
    expect(await currentPointer(txn.current)).toBe(oldPointer);
    revive();
    await txn.aws.clock.sleep(34_000);
    const start = txn.aws.writes.length;
    const pending = (await txn.evidenceFiles("receipts", (path) => path.endsWith("-request.json")))
      .map((text) => JSON.parse(text) as { requestToken: string; phase: string; fields: { predecessorTaskArns?: string[] } })
      .find((receipt) => receipt.requestToken === txn.aws.writes.at(-1)?.request.ClientRequestToken ||
        receipt.requestToken === txn.aws.writes.at(-1)?.request.clientToken ||
        (["CompleteLayerUpload", "PutImage"].includes(phase) && receipt.phase === "image" &&
          (receipt as { action?: string }).action === phase))!;
    if (previous !== undefined) expect(pending.fields.predecessorTaskArns).toContain(previous.taskArn);
    txn.aws.control.mutation = async () => {
      const proved = await txn.evidenceFiles("receipts", (path) => path.endsWith("-result.json"));
      expect(proved.some((text) => (JSON.parse(text) as { requestToken: string }).requestToken === pending.requestToken)).toBe(true);
      txn.aws.control.mutation = undefined;
    };
    const next = await deployed(txn);
    expect(next.stackId).toBe(stackId);
    expect(txn.aws.nonce).not.toBe(nonce);
    expect(phases(txn).slice(start)[0]).toBe("quiesce");
    expect(phases(txn).slice(start, -4)).not.toContain("create");
    expect(phases(txn).slice(start).slice(-4)).toEqual(["candidate", "connectivity", "migration", "activate"]);
    if (phase === "CompleteLayerUpload") {
      const { registryId, repositoryName, uploadId, layerDigests } = interrupted.request;
      expect(txn.aws.writes.slice(start).filter(({ action }) => action === phase).map(({ request }) => request))
        .not.toContainEqual(expect.objectContaining({ registryId, repositoryName, uploadId, layerDigests }));
    }
    expect(await readlink(txn.current)).not.toBe(oldPointer);
    await expectNoReplay(txn);
  },
);

test.each([
  ["connectivity", "EVE_AWS_POSTGRES_UNAVAILABLE", "deploy"],
  ["migration", "EVE_AWS_FENCE_REFUSED", "deploy"],
  ["migration", "EVE_AWS_FENCE_REFUSED", "destroy"],
] as const)("a first %s failure at zero can be followed by %s and %s", async (job, code, next) => {
  const txn = await transaction();
  if (job === "connectivity") txn.aws.control.failConnectivity = 1;
  else txn.aws.control.failMigration = 75;
  expect((await txn.invoke("deploy")).result).toMatchObject({ ok: false, error: { code } });
  expect(phases(txn).at(-1)).toBe(job);
  expect(txn.aws.desired).toBe(0);
  await expect(readlink(txn.current)).rejects.toHaveProperty("code", "ENOENT");
  txn.aws.control.failConnectivity = 0;
  txn.aws.control.failMigration = 0;
  const start = txn.aws.writes.length;
  const early = await txn.invoke(next);
  expect(early.result).toMatchObject({ ok: false, error: {
    code: "DEPLOY_INDETERMINATE", message: expect.stringContaining("DescribeNetworkInterfaces (task network not drained)"),
  } });
  expect(txn.aws.writes).toHaveLength(start);
  await txn.aws.clock.sleep(34_000);
  if (next === "deploy") expect(await deployed(txn)).toMatchObject({ stackId: txn.aws.stackId });
  else await destroyed(txn);
  expect(phases(txn).slice(start)[0]).toBe("quiesce");
  expect(phases(txn).slice(start).includes("activate")).toBe(next === "deploy");
  await expectNoReplay(txn);
});

test.each(["migration", "quiesce", "DeleteStack"] as const)(
  "keeps CURRENT and sends nothing while %s still lacks exact proof",
  async (phase) => {
    const txn = await transaction();
    const previous = await deployed(txn);
    const current = await readlink(txn.current);
    if (phase === "quiesce") txn.aws.control.drainDelay = 1e12;
    else txn.aws.control.drop.add(phase);
    expireProofWindow(txn, phase);
    const stopped = await txn.invoke(phase === "DeleteStack" ? "destroy" : "deploy");
    expect(stopped.result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
    expect(phases(txn).at(-1)).toBe(phase);
    const { request } = txn.aws.writes.at(-1)!;
    const before = txn.aws.writes.length;
    const receipts = await txn.evidenceFiles("receipts");
    await expectPending(txn);
    for (const command of ["deploy", "destroy"] as const) {
      const declined = await txn.invoke(command);
      expect(declined.result, declined.serialized).toMatchObject({
        ok: false, error: { code: "DEPLOY_INDETERMINATE", remediation: expect.stringContaining("docs/troubleshooting.md") },
      });
      expect(declined.serialized).toContain(phase === "DeleteStack" ? "DescribeStacks" : "DescribeTasks");
      expect(declined.serialized).toContain(phase === "migration" ? String(request.clientToken)
        : phase === "quiesce" ? previous.taskArn : previous.stackId);
      expect(await readlink(txn.current)).toBe(current);
      expect(await txn.evidenceFiles("receipts")).toEqual(receipts);
    }
    expect(txn.aws.writes).toHaveLength(before);
    expect(txn.aws.desired).toBe(0);
    if (phase === "quiesce") {
      await txn.aws.clock.sleep(1e12);
      await txn.aws.clock.sleep(34_000);
      await destroyed(txn);
      expect(phases(txn).slice(before)[0]).toBe("quiesce");
    }
    await expectNoReplay(txn);
    if (phase === "DeleteStack") {
      txn.aws.control.drop.clear();
      await txn.aws.api.write("DeleteStack", request);
      const afterManualDelete = txn.aws.writes.length;
      await destroyed(txn, "absent");
      expect(txn.aws.writes).toHaveLength(afterManualDelete);
      const recorded = await txn.evidenceFiles("receipts", (path) => path.endsWith("-delete-request.json"));
      expect(recorded).toHaveLength(1);
      expect(JSON.parse(recorded[0]!)).toMatchObject({ requestToken: request.ClientRequestToken, fields: { stackId: previous.stackId } });
    }
  },
);

test("a truncated activation result answers EVE_AWS_RECEIPT_CORRUPT with a recovery path instead of unproven ownership forever", async () => {
  const txn = await transaction();
  const deployment = await deployed(txn);
  const generations = join(txn.state, "generations");
  const currentGeneration = (await readlink(txn.current)).split("/").at(-1)!;
  const receipts = join(generations, currentGeneration, "receipts");
  const files = await readdir(receipts);
  const finalResult = files.filter((file) => file.endsWith("-activate-result.json"));
  expect(finalResult).toHaveLength(1);
  const corrupt = join(receipts, finalResult[0]!);
  // Like a write the journal published short: the next command must name the corruption, never treat it as absent,
  // and never send or prove anything new from it.
  await writeFile(corrupt, (await readFile(corrupt, "utf8")).slice(0, 64));
  for (const command of ["deploy", "destroy"] as const) {
    const outcome = await txn.invoke(command);
    expect(outcome.code).toBe(1);
    expect(outcome.result, outcome.serialized).toMatchObject({ ok: false, error: {
      code: "EVE_AWS_RECEIPT_CORRUPT", remediation: expect.stringContaining("eden deploy --target aws"),
    } });
    expect(outcome.serialized).toContain(finalResult[0]);
    expect(outcome.result).not.toMatchObject({ deployment });
  }
  expect(txn.aws.writes).toHaveLength(13);
  expect(await readlink(txn.current)).toBe(`generations/${currentGeneration}`);
  // The recovery path: preserve a copy of the corrupt file outside the journal, remove the corrupt entry,
  // then rerun. The journal re-proves the recorded activation from AWS reads and regenerates its receipt;
  // nothing is resent and the deployment is never interrupted.
  const preserved = join(txn.root, "preserved-receipt.json");
  await writeFile(preserved, await readFile(corrupt, "utf8"));
  await unlink(corrupt);
  const before = txn.aws.writes.length;
  const destroy = await txn.invoke("destroy");
  expect(destroy.result, destroy.serialized).toMatchObject({ ok: true, status: "destroyed" });
  expect(phases(txn).slice(before)).toEqual(["quiesce", "BatchDeleteImage", "DeleteStack"]);
  const regenerated = await readFile(corrupt, "utf8");
  expect(JSON.parse(regenerated)).toMatchObject({ phase: "activate", action: "UpdateStack" });
  expect(regenerated).not.toContain(canary);
});

test("a truncated delete result after a settled destroy answers EVE_AWS_RECEIPT_CORRUPT, and quarantining it lets the rerun answer absent", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  expect((await txn.invoke("destroy")).result).toMatchObject({ ok: true, status: "destroyed" });
  // The destroy generation is the one whose intent names the destroy operation.
  const generations = join(txn.state, "generations");
  let destroyReceipts: string | undefined;
  for (const generation of await readdir(generations)) {
    const intent = JSON.parse(await readFile(join(generations, generation, "intent.json"), "utf8").catch(() => "null")) as { operation?: string } | null;
    if (intent?.operation === "destroy") destroyReceipts = join(generations, generation, "receipts");
  }
  expect(destroyReceipts).toBeDefined();
  const files = await readdir(destroyReceipts!);
  const finalResult = files.filter((file) => file.endsWith("-delete-result.json"));
  expect(finalResult).toHaveLength(1);
  const corrupt = join(destroyReceipts!, finalResult[0]!);
  await writeFile(corrupt, (await readFile(corrupt, "utf8")).slice(0, 64));
  const failed = await txn.invoke("destroy");
  expect(failed.result, failed.serialized).toMatchObject({ ok: false, error: {
    code: "EVE_AWS_RECEIPT_CORRUPT", remediation: expect.stringContaining("eden destroy --target aws"),
  } });
  expect(failed.serialized).toContain(finalResult[0]);
  // Quarantine the corrupt file and remove the retained log group, as the first destroy's output told the operator to.
  // The rerun regenerates the delete receipt from a survey of what still exists and answers absent, listing the file system.
  await writeFile(join(txn.root, "preserved-delete-result.json"), await readFile(corrupt, "utf8"));
  await unlink(corrupt);
  txn.aws.forgetRetained("log group");
  const before = txn.aws.writes.length;
  const repeat = await txn.invoke("destroy");
  expect(repeat.result, repeat.serialized).toMatchObject({ ok: true, status: "absent",
    retained: expect.arrayContaining([{ id: txn.aws.resources.FileSystem,
      reason: "Encrypted session storage was retained and can still incur charges.", createdAt: expect.any(String) }]) });
  expect((repeat.result as { retained: { id: string }[] }).retained.map(({ id }) => id)).not.toContain(txn.aws.resources.LogGroup);
  expect(txn.aws.writes).toHaveLength(before);
  expect(JSON.parse(await readFile(corrupt, "utf8"))).toMatchObject({ phase: "delete", action: "DeleteStack" });
});

test("destroy under the same-instance shortcut still reads every other name and refuses an occupied repository", async () => {
  const txn = await transaction();
  txn.aws.control.mutation = async (phase, action) => {
    if (phase === "create") await cloudFormationFailure(action, "InsufficientCapabilitiesException", 400);
  };
  expect((await txn.invoke("deploy")).result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
  txn.aws.control.mutation = undefined;
  txn.aws.control.rollback = "create";
  expect((await txn.invoke("deploy")).result).toMatchObject({ ok: false, error: { code: "EVE_AWS_CREATE_ROLLED_BACK" } });
  // Every other name is read; only the log group name and the file system the retry retained are skipped.
  let readsBefore = txn.aws.reads.length;
  expect((await txn.invoke("destroy")).result).toMatchObject({ ok: true, status: "absent" });
  expect(txn.aws.reads.slice(readsBefore).map(({ action }) => action)).toEqual(expect.arrayContaining([
    "DescribeRepositories", "DescribeClusters", "ListTaskDefinitions", "GetRole", "DescribeSecret", "DescribeSecurityGroups",
    "DescribeLoadBalancers", "DescribeTargetGroups", "DescribeFileSystems",
  ]));
  // Like a repository left under the target's name by someone else: the read is made and the occupation is refused.
  txn.aws.control.readback = async (action, _request, original) => action === "DescribeRepositories"
    ? { repositories: [{ repositoryName: txn.aws.names.repository }] } : original();
  readsBefore = txn.aws.reads.length;
  const writesBefore = txn.aws.writes.length;
  const destroyed = await txn.invoke("destroy");
  expect(destroyed.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_OWNERSHIP_UNPROVEN", message: "AWS DescribeRepositories did not prove exact name absence." } });
  expect(destroyed.serialized).not.toContain('"status":"absent"');
  expect(txn.aws.reads.slice(readsBefore).map(({ action }) => action)).toContain("DescribeRepositories");
  expect(txn.aws.writes).toHaveLength(writesBefore);
});

test("names a real AWS refusal of the one resend and records both answers; the first unanswered send stays unknown", async () => {
  const txn = await transaction();
  await deployed(txn);
  let sent = 0;
  txn.aws.control.mutation = async (phase, action) => {
    if (phase !== "quiesce") return;
    if (sent++ === 0) txn.aws.control.drop.add("quiesce");
    else {
      txn.aws.control.drop.delete("quiesce");
      await cloudFormationFailure(action, "AccessDenied", 403);
    }
  };
  const failed = await txn.invoke("deploy");
  expect(failed.result, failed.serialized).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE",
    message: expect.stringContaining("UpdateStack got no AWS answer when sent; AWS answered its one resend under the same ClientRequestToken with AccessDenied HTTP 403, which does not show whether the first send lands"),
    diagnostics: [{ code: "AWS-WRITE-FAILED", source: "aws", message: "UpdateStack: TimeoutError" },
      { code: "AWS-WRITE-FAILED", source: "aws", message: "UpdateStack: AccessDenied HTTP 403" }] } });
  expect(failed.serialized).not.toContain("no AWS answer when sent, nor");
  expect(failed.serialized).not.toContain(canary);
  const [response] = (await txn.evidenceFiles("receipts", (path) => path.endsWith("-quiesce-response.json")))
    .map((text) => (JSON.parse(text) as { response: unknown }).response);
  expect(response).toEqual({ kind: "unknown", failure: "TimeoutError",
    resend: { kind: "service-error", code: "AccessDenied", httpStatus: 403, fault: "client" } });
  // The refused resend does not prove the first send did not land: the next command sends nothing.
  txn.aws.control.mutation = undefined;
  const writes = txn.aws.writes.length;
  expect((await txn.invoke("deploy")).result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
  expect(txn.aws.writes).toHaveLength(writes);
});

test("a credential failure on the one resend still says the unanswered first send may land, and names the credential failure", async () => {
  const txn = await transaction();
  await deployed(txn);
  let sent = 0;
  txn.aws.control.mutation = async (phase) => {
    if (phase !== "quiesce") return;
    if (sent++ === 0) txn.aws.control.drop.add("quiesce");
    else {
      txn.aws.control.drop.delete("quiesce");
      throw new EveCliError({ code: "EVE_AWS_ACCESS_FAILED", source: "aws", message: "The selected AWS credentials are unavailable.",
        remediation: "Restore the selected AWS credentials, then rerun preflight.",
        diagnostics: [{ code: "AWS-CREDENTIALS-UNAVAILABLE", source: "aws", message: "CredentialsProviderError" }] });
    }
  };
  const failed = await txn.invoke("deploy");
  expect(failed.code).toBe(1);
  expect(failed.result, failed.serialized).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE",
    message: expect.stringMatching(/^UpdateStack got no AWS answer and may still land; its one resend under the same ClientRequestToken failed: EVE_AWS_ACCESS_FAILED: The selected AWS credentials are unavailable\./u),
    remediation: expect.stringMatching(/the unanswered UpdateStack may still land\. For EVE_AWS_ACCESS_FAILED: Restore the selected AWS credentials, then rerun preflight\. Then run the same command again/u),
    diagnostics: [{ code: "AWS-WRITE-FAILED", source: "aws", message: "UpdateStack: TimeoutError" },
      { code: "AWS-CREDENTIALS-UNAVAILABLE", source: "aws", message: "CredentialsProviderError" }] } });
  txn.aws.control.mutation = undefined;
  const writes = txn.aws.writes.length;
  expect((await txn.invoke("deploy")).result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
  expect(txn.aws.writes).toHaveLength(writes);
});

test("destroy after a rolled-back first create alone reads every other name before it claims native absence", async () => {
  const txn = await transaction();
  txn.aws.control.rollback = "create";
  expect((await txn.invoke("deploy")).result).toMatchObject({ ok: false, error: { code: "EVE_AWS_CREATE_ROLLED_BACK" } });
  let readsBefore = txn.aws.reads.length;
  const absent = await txn.invoke("destroy");
  expect(absent.result, absent.serialized).toMatchObject({ ok: true, status: "absent",
    checks: expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining("native reads proved the exact target absent") })]) });
  expect(txn.aws.reads.slice(readsBefore).map(({ action }) => action)).toEqual(expect.arrayContaining([
    "DescribeRepositories", "DescribeClusters", "ListTaskDefinitions", "GetRole", "DescribeSecret", "DescribeSecurityGroups",
    "DescribeLoadBalancers", "DescribeTargetGroups",
  ]));
  txn.aws.control.readback = async (action, _request, original) => action === "DescribeRepositories"
    ? { repositories: [{ repositoryName: txn.aws.names.repository }] } : original();
  readsBefore = txn.aws.reads.length;
  const writesBefore = txn.aws.writes.length;
  const occupied = await txn.invoke("destroy");
  expect(occupied.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_OWNERSHIP_UNPROVEN", message: "AWS DescribeRepositories did not prove exact name absence." } });
  expect(occupied.serialized).not.toContain('"status":"absent"');
  expect(txn.aws.writes).toHaveLength(writesBefore);
});

test("destroy lists a rolled-back retry's retained storage after a refused create under the same instance", async () => {
  const txn = await transaction();
  txn.aws.control.mutation = async (phase, action) => {
    if (phase === "create") await cloudFormationFailure(action, "InsufficientCapabilitiesException", 400);
  };
  expect((await txn.invoke("deploy")).result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
  txn.aws.control.mutation = undefined;
  // The retry keeps the pinned instance; CloudFormation rolls its create back.
  txn.aws.control.rollback = "create";
  const retry = await txn.invoke("deploy");
  expect(retry.result, retry.serialized).toMatchObject({ ok: false, error: { code: "EVE_AWS_CREATE_ROLLED_BACK" } });
  const [{ fileSystemId, logGroupName }] = txn.aws.births;
  const destroyed = await txn.invoke("destroy");
  expect(destroyed.result, destroyed.serialized).toMatchObject({ ok: true, status: "absent", retained: expect.arrayContaining([
    { id: fileSystemId, reason: "Encrypted session storage was retained and can still incur charges.", createdAt: expect.any(String) },
    { id: logGroupName, reason: "The log group was retained.", createdAt: expect.any(String) },
  ]) });
});

test.each(["rejected", "timeout"] as const)("distinguishes a %s first CreateStack from proof of absence", async (outcome) => {
  const txn = await transaction();
  if (outcome === "rejected") {
    txn.aws.control.mutation = async (phase, action) => {
      if (phase === "create") await cloudFormationFailure(action, "InsufficientCapabilitiesException", 400);
    };
  } else {
    txn.aws.control.drop.add("create");
    expireProofWindow(txn, "create");
  }
  expect((await txn.invoke("deploy")).result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
  const create = txn.aws.writes[0]!;
  txn.aws.control.mutation = undefined;
  txn.aws.control.drop.clear();
  if (outcome === "rejected") await deployed(txn);
  else {
    const refused = await txn.invoke("deploy");
    expect(refused.result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE", message: expect.stringContaining("no definitive CreateStack rejection") } });
    expect(refused.serialized).toContain(create.request.ClientRequestToken);
  }
  const [closed] = await txn.evidenceFiles("terminal", (path) => path.endsWith("/not-landed.json"));
  if (outcome === "rejected") {
    expect(JSON.parse(closed!)).toMatchObject({ action: "CreateStack", requestToken: create.request.ClientRequestToken });
    expect(phases(txn).filter((phase) => phase === "create")).toHaveLength(2);
  } else {
    expect(closed).toBeUndefined();
    expect(phases(txn)).toEqual(["create"]);
  }
  await expectNoReplay(txn);
});

test.each(["create", "quiesce", "candidate", "activate", "DeleteStack"].flatMap((phase) =>
  (["deploy", "destroy"] as const).map((follow) => [phase, follow] as const)))(
  "proves AccessDenied on %s not landed before a fresh %s", async (phase, follow) => {
    const txn = await transaction();
    const { aws } = txn;
    const prior = phase === "create" ? undefined : await deployed(txn);
    const current = await currentPointer(txn.current);
    const priorNonce = aws.nonce;
    aws.control.mutation = async (sent, action) => {
      if (sent === phase) await cloudFormationFailure(action, "AccessDenied", 403);
    };
    const denied = await txn.invoke(phase === "DeleteStack" ? "destroy" : "deploy");
    const { action, request } = aws.writes.at(-1)!;
    const token = request.ClientRequestToken;
    expect(denied.result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE",
      message: expect.stringContaining(`AWS refused ${action} (AccessDenied)`) } });
    expect(phases(txn).at(-1)).toBe(phase);
    expect(aws.desired).toBe(phase === "quiesce" ? 1 : 0);
    const before = aws.writes.length;
    const receipt = (await txn.evidenceFiles("receipts", (path) => path.endsWith("-response.json"))).map((text) => JSON.parse(text) as AwsData)
      .find(({ requestToken }) => requestToken === token);
    expect(receipt).toMatchObject({ action, response: { kind: "service-error", code: "AccessDenied", httpStatus: 403, fault: "client" } });
    const refusedNonce = receipt?.operationNonce;
    expect(refusedNonce).not.toBe(priorNonce);
    await expectPending(txn);
    const startReads = aws.reads.length;
    aws.control.mutation = async () => {
      const [terminal] = await txn.evidenceFiles("terminal", (path) => path.endsWith("/not-landed.json"));
      expect(JSON.parse(terminal!)).toMatchObject({ requestToken: token, operationNonce: refusedNonce });
      expect(await currentPointer(txn.current)).toBe(current);
      aws.control.mutation = undefined;
    };
    if (follow === "deploy") {
      const next = await deployed(txn);
      if (prior !== undefined) expect(next.stackId).toBe(prior.stackId);
    } else await destroyed(txn, prior === undefined ? "absent" : "destroyed");
    const sent = phases(txn).slice(before);
    expect(sent[0]).toBe(prior === undefined ? follow === "deploy" ? "create" : undefined : "quiesce");
    if (sent.length !== 0) {
      const start = aws.writes[before]!.request;
      expect(start.ClientRequestToken).not.toBe(token);
      expect((start.Parameters as AwsData[]).find(({ ParameterKey }) => ParameterKey === "OperationNonce")?.ParameterValue)
        .not.toBe(refusedNonce);
    }
    const [terminal] = await txn.evidenceFiles("terminal", (path) => path.endsWith("/not-landed.json"));
    expect(JSON.parse(terminal!)).toMatchObject({ action, requestToken: token, operationNonce: refusedNonce });
    const results = await txn.evidenceFiles("receipts", (path) => path.endsWith("-result.json"));
    expect(results.some((text) => (JSON.parse(text) as AwsData).requestToken === token)).toBe(false);
    const proofReads = aws.reads.slice(startReads).map(({ action }) => action);
    expect(proofReads).toContain("DescribeStacks");
    expect(proofReads).toContain("DescribeFileSystems");
    if (prior !== undefined) expect(proofReads).toEqual(expect.arrayContaining(["DescribeStackEvents", "GetTemplate", "ListStackResources", "DescribeTasks"]));
    expect(aws.fixtureErrors).toEqual([]);
    await expectNoReplay(txn);
  },
);

test.each([
  ["AccessDenied", undefined], ["TimeoutError", undefined], ["ECONNRESET", undefined],
  ["RequestTimeout", 400], ["InternalFailure", 500], ["ThrottlingException", 400], ["TooManyRequestsException", 429], ["TokenAlreadyExists", 400],
] as const)("does not use an ambiguous %s response (%s) as absence proof", async (code, status) => {
  const txn = await transaction();
  expireProofWindow(txn, "create");
  const advance = txn.aws.control.mutation!;
  txn.aws.control.mutation = async (phase, action, input) => {
    await advance(phase, action, input);
    if (status === undefined) throw new AwsRequestFailure({ name: code, message: canary });
    await cloudFormationFailure(action, code, status);
  };
  expect((await txn.invoke("deploy")).result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
  const [raw] = await txn.evidenceFiles("receipts", (path) => path.endsWith("-response.json"));
  expect(JSON.parse(raw!)).toMatchObject({ response: status === undefined ? { kind: "unknown" } :
    { kind: "service-error", code, httpStatus: status } });
  const trace = await txn.evidenceFiles("receipts");
  for (const command of ["deploy", "destroy"] as const) {
    expect((await txn.invoke(command)).result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
  }
  expect(phases(txn)).toEqual(["create"]);
  expect(await txn.evidenceFiles("receipts")).toEqual(trace);
  expect(await txn.evidenceFiles("terminal", (path) => path.endsWith("/not-landed.json"))).toEqual([]);
  await expectNoReplay(txn);
});

test.each(["create", "quiesce", "candidate", "activate", "DeleteStack"] as const)(
  "records a body-only AWSQuery AccessDenied on %s without polling or treating it as outcome proof", async (phase) => {
    const txn = await transaction();
    const { aws } = txn;
    if (phase !== "create") await deployed(txn);
    const current = await currentPointer(txn.current);
    let refusedAt = 0;
    aws.control.mutation = async (sent, action) => {
      if (sent !== phase) return;
      refusedAt = aws.clock.now();
      await cloudFormationFailure(action, "AccessDenied", 403, false);
    };
    const denied = await txn.invoke(phase === "DeleteStack" ? "destroy" : "deploy");
    const { action, request } = aws.writes.at(-1)!;
    const token = request.ClientRequestToken;
    expect(denied.code).toBe(1);
    expect(denied.result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE",
      message: expect.stringContaining(`AWS refused ${action} (AccessDenied)`) } });
    expect(aws.clock.now()).toBe(refusedAt);
    expect(await currentPointer(txn.current)).toBe(current);
    const receipts = (await txn.evidenceFiles("receipts")).map((text) => JSON.parse(text) as AwsData);
    expect(receipts.find((item) => item.requestToken === token && item.response !== undefined))
      .toMatchObject({ action, response: { kind: "service-error", code: "AccessDenied", httpStatus: 403, fault: "client" } });
    const before = aws.writes.length;
    aws.control.mutation = undefined;
    aws.control.readback = async () => { throw new AwsRequestFailure({ name: "TimeoutError", message: canary }); };
    expect((await txn.invoke("destroy")).result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
    expect(aws.writes).toHaveLength(before);
    expect(await currentPointer(txn.current)).toBe(current);
    expect(await txn.evidenceFiles("terminal", (path) => path.endsWith("/not-landed.json"))).toEqual([]);
    aws.control.readback = undefined;
    await destroyed(txn, phase === "create" ? "absent" : "destroyed");
    const deletes = phase === "create" || phase === "DeleteStack" ? []
      : phase === "quiesce" ? ["BatchDeleteImage"] : ["BatchDeleteImage", "BatchDeleteImage"];
    expect(phases(txn).slice(before)).toEqual(phase === "create" ? [] : ["quiesce", ...deletes, "DeleteStack"]);
    const [closed] = await txn.evidenceFiles("terminal", (path) => path.endsWith("/not-landed.json"));
    expect(JSON.parse(closed!)).toMatchObject({ action, requestToken: token });
    await expectNoReplay(txn);
  },
);

test.each([
  { $metadata: { httpStatusCode: 403 }, $response: { statusCode: 403 } },
  { Code: "AccessDenied", Error: { Code: "ValidationError" }, $metadata: { httpStatusCode: 403 }, $response: { statusCode: 403 } },
  { Code: "AccessDenied", Error: { Code: "AccessDenied" }, $metadata: { httpStatusCode: 403 } },
  { Code: "AccessDenied", Error: { Code: "AccessDenied" }, $metadata: { httpStatusCode: 403 }, $response: { statusCode: 500 } },
  { Code: "AccessDenied", Error: { Code: "AccessDenied" }, Type: "Receiver", $metadata: { httpStatusCode: 403 }, $response: { statusCode: 403 } },
] as const)("keeps incomplete or conflicting AWSQuery error evidence unknown", async (patch) => {
  const txn = await transaction();
  expireProofWindow(txn, "create");
  const advance = txn.aws.control.mutation!;
  txn.aws.control.mutation = async (phase, action, input) => {
    await advance(phase, action, input);
    throw new AwsRequestFailure({ name: "AccessDenied", message: canary, $fault: "client", ...patch });
  };
  expect((await txn.invoke("deploy")).result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
  const [response] = await txn.evidenceFiles("receipts", (path) => path.endsWith("-response.json"));
  expect(JSON.parse(response!)).toMatchObject({ response: { kind: "unknown" } });
  expect((await txn.invoke("destroy")).result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
  expect(phases(txn)).toEqual(["create"]);
  expect(await txn.evidenceFiles("terminal", (path) => path.endsWith("/not-landed.json"))).toEqual([]);
  await expectNoReplay(txn);
});

test("a proved activation refusal survives a second no-send interruption with the service at zero", async () => {
  const txn = await transaction();
  const prior = await deployed(txn);
  const pointer = await readlink(txn.current);
  const { aws } = txn;
  aws.control.mutation = async (phase, action) => {
    if (phase === "activate") await cloudFormationFailure(action, "AccessDenied", 403);
  };
  expect((await txn.invoke("deploy")).result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
  aws.control.mutation = undefined;
  const { assertScope } = aws.api;
  const closure = () => txn.evidenceFiles("terminal", (path) => path.endsWith("/not-landed.json"));
  aws.api.assertScope = async () => {
    aws.control.wrongScope = (await closure()).length !== 0;
    await assertScope();
  };
  const before = aws.writes.length;
  expect((await txn.invoke("deploy")).result).toMatchObject({ ok: false, error: { code: "EVE_AWS_SCOPE_MISMATCH" } });
  expect(await readlink(txn.current)).toBe(pointer);
  expect(await closure()).toHaveLength(1);
  expect(aws.desired).toBe(0);
  expect(aws.writes).toHaveLength(before);
  aws.api.assertScope = assertScope;
  aws.control.wrongScope = false;
  expect(await deployed(txn)).toMatchObject({ stackId: prior.stackId });
  expect(phases(txn).slice(before)[0]).toBe("quiesce");
  expect(await closure()).toHaveLength(1);
  await expectNoReplay(txn);
});

test.each(["retained EFS", "unreadable template", "contradictory event", "contradictory nonce"] as const)(
  "does not close an AccessDenied request with %s", async (problem) => {
    const txn = await transaction();
    const first = problem === "retained EFS";
    if (!first) await deployed(txn);
    const current = await currentPointer(txn.current);
    const phase = first ? "create" : "activate";
    txn.aws.control.mutation = async (sent, action) => {
      if (sent === phase) await cloudFormationFailure(action, "AccessDenied", 403);
    };
    expect((await txn.invoke("deploy")).result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
    const { request } = txn.aws.writes.at(-1)!;
    const instance = (request.Tags as AwsData[] | undefined)?.find(({ Key }) => Key === "dev.eden.instance")?.Value;
    txn.aws.control.readback = async (action, input, original) => {
      if (problem === "retained EFS" && action === "DescribeFileSystems") {
        return { FileSystems: [{ OwnerId: transactionConfig.account, FileSystemId: "fs-bbbbbbbb",
          FileSystemArn: "arn:aws:elasticfilesystem:us-east-1:123456789012:file-system/fs-bbbbbbbb",
          Tags: [{ Key: "dev.eden.instance", Value: instance }] }] };
      }
      if (problem === "unreadable template" && action === "GetTemplate") throw new AwsRequestFailure({ name: "AccessDenied", message: canary });
      const output = await original();
      if (problem === "contradictory event" && action === "DescribeStackEvents") {
        return { ...output, StackEvents: [{
          StackId: txn.aws.stackId, ClientRequestToken: request.ClientRequestToken, ResourceStatus: "UPDATE_IN_PROGRESS",
          ResourceType: "AWS::CloudFormation::Stack", PhysicalResourceId: txn.aws.stackId,
        }, ...output.StackEvents as AwsData[]] };
      }
      if (problem === "contradictory nonce" && action === "DescribeStacks" && input.StackName === txn.aws.names.stack) {
        const [stack] = output.Stacks as AwsData[];
        return { Stacks: [{ ...stack, Parameters: [{ ParameterKey: "OperationNonce", ParameterValue: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
          { ParameterKey: "DesiredCount", ParameterValue: "0" }] }] };
      }
      return output;
    };
    const before = txn.aws.writes.length;
    const read = problem === "retained EFS" ? "DescribeFileSystems" : problem === "unreadable template" ? "GetTemplate" :
      problem === "contradictory event" ? "DescribeStackEvents" : "DescribeStacks";
    for (const next of ["deploy", "destroy"] as const) {
      expect((await txn.invoke(next)).result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE",
        message: expect.stringContaining(read) } });
    }
    expect(await currentPointer(txn.current)).toBe(current);
    expect(txn.aws.writes).toHaveLength(before);
    expect(await txn.evidenceFiles("terminal", (path) => path.endsWith("/not-landed.json"))).toEqual([]);
    await expectNoReplay(txn);
  },
);

test.each(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "https_proxy", "NODE_USE_ENV_PROXY", "NODE_USE_PROXY"])(
  "AWS CLI refuses %s without printing its value", async (name) => {
    const { settings } = await fixture();
    const provider = fakeProvider({ async checkAccess() {
      createAwsApi(transactionConfig);
      return unexpected();
    } });
    vi.stubEnv(name, canary);
    try {
      const outcome = await jsonOutcome(["preflight", ...Object.values(settings)], provider);
      expect(outcome.code).toBe(1);
      expect(outcome.result).toMatchObject({ ok: false, error: {
        code: "EVE_AWS_ACCESS_FAILED", message: expect.stringContaining(name),
        remediation: expect.stringContaining("Unset the listed proxy variables"),
      } });
      expect(outcome.serialized).not.toContain(canary);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

const stsHost = "sts.us-east-1.amazonaws.com";
const stsIdentity = `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult>` +
  `<Arn>arn:aws:iam::${transactionConfig.account}:user/fixture</Arn><UserId>AIDACKCEVSQ6C2EXAMPLE</UserId>` +
  `<Account>${transactionConfig.account}</Account></GetCallerIdentityResult><ResponseMetadata><RequestId>11111111-2222-3333-4444-555555555555</RequestId></ResponseMetadata></GetCallerIdentityResponse>`;
const stsRefusal = (code: string, message: string) => `<ErrorResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><Error><Type>Sender</Type><Code>${code}</Code>` +
  `<Message>${message}</Message></Error><RequestId>11111111-2222-3333-4444-555555555555</RequestId></ErrorResponse>`;
const secretKey = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** Serves the real STS hostname over TLS from loopback; the first `failLookups` connections fail their name lookup. */
async function stsEndpoint() {
  const replies: { readonly status: number; readonly body: string }[] = [];
  const requests: string[] = [];
  const sockets = new Set<Socket>();
  const trusted = selfSigned(stsHost, 3);
  const server = createServer(trusted, (request, response) => {
    let form = "";
    request.on("data", (chunk) => { form += chunk; });
    request.on("end", () => {
      requests.push(form);
      const reply = replies[Math.min(requests.length, replies.length) - 1];
      response.writeHead(reply.status, { "Content-Type": "text/xml" }).end(reply.body);
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  const { port } = server.address() as AddressInfo;
  const { setDefaultCACertificates } = tls as typeof tls & { setDefaultCACertificates(certificates: string[]): void };
  const originalCAs = tls.getCACertificates();
  setDefaultCACertificates([trusted.cert]);
  const connect = Socket.prototype.connect;
  let failedLookups = 0;
  let attempts = 0;
  let connections = 0;
  const route = vi.spyOn(Socket.prototype, "connect").mockImplementation(function (this: Socket, ...args: unknown[]) {
    const options = (Array.isArray(args[0]) ? args[0][0] : args[0]) as TcpSocketConnectOpts | undefined;
    if (options?.host !== stsHost || options.port !== 443) throw new Error("Expected the STS destination.");
    attempts++;
    if (failedLookups > 0) {
      failedLookups--;
      options.lookup = ((_hostname, _options, done) => {
        process.nextTick(() => done(Object.assign(new Error(`getaddrinfo ENOTFOUND ${stsHost}`),
          { code: "ENOTFOUND", errno: -3008, syscall: "getaddrinfo", hostname: stsHost })));
      }) as LookupFunction;
      return Reflect.apply(connect, this, args);
    }
    connections++;
    options.host = "127.0.0.1";
    options.port = port;
    return Reflect.apply(connect, this, args);
  });
  cleanups.push(async () => {
    route.mockRestore();
    setDefaultCACertificates(originalCAs);
    for (const socket of sockets) socket.destroy();
    await server[Symbol.asyncDispose]();
  });
  return { replies, requests, failLookups: (count: number) => { failedLookups = count; }, attempts: () => attempts, connections: () => connections };
}

async function withStaticKeys<T>(run: () => Promise<T>): Promise<T> {
  vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIAIOSFODNN7EXAMPLE");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", secretKey);
  try {
    return await run();
  } finally {
    vi.unstubAllEnvs();
  }
}

function stsProvider(config = transactionConfig) {
  const { checkAccess } = fakeProvider()();
  return fakeProvider({ async checkAccess(request, options, input) {
    await createAwsApi(config).assertScope();
    return checkAccess(request, options, input);
  } });
}

test("verifies the AWS scope over one STS connection instead of a new client for every check", async () => {
  const sts = await stsEndpoint();
  sts.replies.push({ status: 200, body: stsIdentity });
  await withStaticKeys(async () => {
    const api = createAwsApi(transactionConfig);
    await api.assertScope();
    await api.assertScope();
    await api.assertScope();
  });
  expect(sts.requests).toEqual(Array.from({ length: 3 }, () => "Action=GetCallerIdentity&Version=2011-06-15"));
  expect(sts.attempts()).toBe(1);
  expect(sts.connections()).toBe(1);
});

test.each([["name lookup", 1, 200], ["throttling", 0, 400]] as const)(
  "preflight passes when STS fails once with a transient %s", async (_kind, lookups, status) => {
    const sts = await stsEndpoint();
    sts.replies.push(...(status === 400 ? [{ status, body: stsRefusal("Throttling", "Rate exceeded") }] : []), { status: 200, body: stsIdentity });
    sts.failLookups(lookups);
    const { settings } = await fixture();
    const outcome = await withStaticKeys(() => jsonOutcome(["preflight", ...Object.values(settings)], stsProvider()));
    expect(outcome.code, outcome.serialized).toBe(0);
    expect(outcome.result).toMatchObject({ ok: true });
    expect(sts.requests).toHaveLength(status === 400 ? 2 : 1);
  },
);

test("preflight keeps the STS cause and stops after bounded retries when STS stays unreachable", async () => {
  const sts = await stsEndpoint();
  sts.replies.push({ status: 200, body: stsIdentity });
  sts.failLookups(99);
  const { settings } = await fixture();
  const started = Date.now();
  const outcome = await withStaticKeys(() => jsonOutcome(["preflight", ...Object.values(settings)], stsProvider()));
  expect(outcome.code).toBe(1);
  expect(outcome.result).toMatchObject({ ok: false, error: {
    code: "EVE_AWS_ACCESS_FAILED",
    message: "STS could not be reached to verify the selected AWS credentials: ENOTFOUND",
    remediation: "Check that this host can reach AWS STS for the selected region over HTTPS and that AWS STS is available, then rerun preflight.",
    diagnostics: [{ code: "AWS-STS-UNREACHABLE", source: "aws", message: "ENOTFOUND" }],
  } });
  expect(sts.attempts()).toBe(3);
  expect(sts.requests).toEqual([]);
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(outcome.serialized).not.toContain(secretKey);
});

test.each([
  ["ExpiredToken", "The security token included in the request is expired"],
  ["ExpiredToken", "Request was throttled before the token was checked"],
  ["InvalidClientTokenId", "session QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo= rejected"],
] as const)("preflight fails at once when STS rejects the selected credentials with %s", async (code, message) => {
  const sts = await stsEndpoint();
  sts.replies.push({ status: 400, body: stsRefusal(code, message) }, { status: 200, body: stsIdentity });
  const { settings } = await fixture();
  const outcome = await withStaticKeys(() => jsonOutcome(["preflight", ...Object.values(settings)], stsProvider()));
  expect(outcome.code).toBe(1);
  expect(outcome.result).toMatchObject({ ok: false, error: {
    code: "EVE_AWS_ACCESS_FAILED",
    message: `STS rejected the selected AWS credentials: ${code} HTTP 400`,
    remediation: "Refresh the selected AWS credentials and allow sts:GetCallerIdentity for the principal, then rerun preflight.",
    diagnostics: [{ code: "AWS-CREDENTIALS-REJECTED", source: "aws", message: `${code} HTTP 400` }],
  } });
  expect(sts.attempts()).toBe(1);
  expect(sts.requests).toHaveLength(1);
  expect(outcome.serialized).not.toContain("QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo");
  expect(outcome.serialized).not.toContain(secretKey);
});

test("preflight prints none of the credential material or account an STS error text carries", async () => {
  const sts = await stsEndpoint();
  const planted = ["_AKIAIOSFODNN7EXAMPLE_", "abcdefghijklmnopqrst", "arn:aws:iam::210987654321:user/other", "210987654321",
    secretKey, "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo="];
  sts.replies.push({ status: 403, body: stsRefusal("AccessDenied", `rejected ${planted.join(" ")} for the caller`) },
    { status: 200, body: stsIdentity });
  const { settings } = await fixture();
  const outcome = await withStaticKeys(() => jsonOutcome(["preflight", ...Object.values(settings)], stsProvider()));
  expect(outcome.code).toBe(1);
  expect(outcome.result).toMatchObject({ ok: false, error: {
    code: "EVE_AWS_ACCESS_FAILED",
    message: "STS rejected the selected AWS credentials: AccessDenied HTTP 403",
    diagnostics: [{ code: "AWS-CREDENTIALS-REJECTED", source: "aws", message: "AccessDenied HTTP 403" }],
  } });
  for (const value of planted) expect(outcome.serialized, value).not.toContain(value);
  expect(outcome.serialized).not.toContain("AKIAIOSFODNN7EXAMPLE");
});

test("preflight names an STS refusal that is neither a credential nor a transport failure", async () => {
  const sts = await stsEndpoint();
  sts.replies.push({ status: 400, body: stsRefusal("SomethingNew", "private text that must not be printed") },
    { status: 200, body: stsIdentity });
  const { settings } = await fixture();
  const outcome = await withStaticKeys(() => jsonOutcome(["preflight", ...Object.values(settings)], stsProvider()));
  expect(outcome.code).toBe(1);
  expect(outcome.result).toMatchObject({ ok: false, error: {
    code: "EVE_AWS_ACCESS_FAILED",
    message: "STS refused to verify the selected AWS credentials: unlisted error HTTP 400",
    remediation: "Check AWS STS service health for the selected region and the account's access, then rerun preflight.",
    diagnostics: [{ code: "AWS-STS-REFUSED", source: "aws", message: "unlisted error HTTP 400" }],
  } });
  expect(sts.attempts()).toBe(1);
  expect(outcome.serialized).not.toContain("private text");
});

test("preflight names the credential provider when the selected profile has no credentials", async () => {
  const { root, settings } = await fixture();
  const outside = join(dirname(root), `${basename(root)}-absent-credentials.ini`);
  await writeFile(outside, "");
  cleanups.push(() => unlink(outside));
  const file = outside;
  vi.stubEnv("AWS_CONFIG_FILE", file);
  vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", file);
  try {
    const provider = fakeProvider({ async checkAccess() {
      await createAwsApi({ ...transactionConfig, profile: "absent" }).assertScope();
      return unexpected();
    } });
    const outcome = await jsonOutcome(["preflight", ...Object.values(settings)], provider);
    expect(outcome.code).toBe(1);
    expect(outcome.result).toMatchObject({ ok: false, error: {
      code: "EVE_AWS_ACCESS_FAILED", message: "The selected AWS credentials are unavailable.",
      remediation: "Restore the selected AWS credentials, then rerun preflight.",
      diagnostics: [{ code: "AWS-CREDENTIALS-UNAVAILABLE", source: "aws", message: "CredentialsProviderError" }],
    } });
    expect(outcome.serialized).not.toContain("absent");
  } finally {
    vi.unstubAllEnvs();
  }
});

test("preflight never selects a default profile from the shared files when the AWS config names no profile", async () => {
  const sts = await stsEndpoint();
  sts.replies.push({ status: 200, body: stsIdentity });
  const { root, settings } = await fixture();
  const shared = join(dirname(root), `${basename(root)}-shared.ini`);
  await writeFile(shared, `[default]\naws_access_key_id = AKIAIOSFODNN7EXAMPLE\naws_secret_access_key = ${secretKey}\n`);
  cleanups.push(() => unlink(shared));
  for (const [name, value] of [["AWS_CONFIG_FILE", shared], ["AWS_SHARED_CREDENTIALS_FILE", shared], ["AWS_EC2_METADATA_DISABLED", "true"],
    ["AWS_ACCESS_KEY_ID", undefined], ["AWS_SECRET_ACCESS_KEY", undefined], ["AWS_SESSION_TOKEN", undefined],
    ["AWS_WEB_IDENTITY_TOKEN_FILE", undefined], ["AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", undefined],
    ["AWS_CONTAINER_CREDENTIALS_FULL_URI", undefined]] as const) vi.stubEnv(name, value);
  try {
    const refused = await jsonOutcome(["preflight", ...Object.values(settings)], stsProvider());
    expect(refused.code).toBe(1);
    expect(refused.result).toMatchObject({ ok: false, error: {
      code: "EVE_AWS_ACCESS_FAILED",
      message: "No AWS credentials came from the environment or a workload role, and Eden does not use a default profile.",
      remediation: "Set profile in the AWS config to the named AWS profile Eden should use, or provide credentials in the environment or through a workload role, then rerun preflight.",
      diagnostics: [{ code: "AWS-CREDENTIALS-UNAVAILABLE", source: "aws" }],
    } });
    expect(sts.requests).toEqual([]);
    expect(refused.serialized).not.toContain(secretKey);
    const named = await jsonOutcome(["preflight", ...Object.values(settings)], stsProvider({ ...transactionConfig, profile: "default" }));
    expect(named.code, named.serialized).toBe(0);
    expect(sts.requests).toHaveLength(1);
  } finally {
    vi.unstubAllEnvs();
  }
});

test("refuses to switch between database paths that node-postgres interprets differently", async () => {
  const txn = await transaction();
  const env = join(txn.root, "runtime.input");
  await writeFile(env, `WORKFLOW_POSTGRES_URL=${dbUrl.replace("/eden?", "/tenant%2Fblue?")}\n`);
  await deployed(txn);
  const before = txn.aws.writes.length;
  const pointer = await readlink(txn.current);
  await writeFile(env, `WORKFLOW_POSTGRES_URL=${dbUrl.replace("/eden?", "/tenant/blue?")}\n`);
  const { result } = await txn.invoke("deploy");
  expect(result).toMatchObject({ ok: false, error: { code: "EVE_AWS_POSTGRES_UNAVAILABLE" } });
  expect(txn.aws.writes).toHaveLength(before);
  expect(await readlink(txn.current)).toBe(pointer);
});

test("refuses a certificate that expires during the AWS read", async () => {
  const txn = await transaction();
  txn.aws.control.readback = async (action, _input, original) => {
    const response = await original();
    if (action !== "DescribeCertificate") return response;
    const NotAfter = new Date(txn.aws.clock.now() + 1);
    await txn.aws.clock.sleep(2);
    return { ...response, Certificate: { ...response.Certificate as AwsData, NotAfter } };
  };
  const { result } = await txn.invoke("preflight");
  expect(result).toMatchObject({ ok: false, error: { code: "EVE_AWS_NETWORK_INVALID" } });
  expect(txn.aws.writes).toEqual([]);
});

test("leaves a late stack observation pending for the next command without a resend", async () => {
  const txn = await transaction();
  txn.aws.control.afterWrite = (phase) => {
    if (phase !== "create") return;
    txn.aws.control.readback = async (action, _request, original) => {
      const reply = await original();
      if (action === "DescribeStacks") await txn.aws.clock.sleep(15 * 60_000 + 1);
      return reply;
    };
  };
  const { result } = await txn.invoke("deploy");
  expect(result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
  expect(phases(txn)).toEqual(["create"]);
  expect(await txn.evidenceFiles("receipts", (path) => path.endsWith("-foundation-result.json"))).toEqual([]);
  txn.aws.control.afterWrite = undefined;
  txn.aws.control.readback = undefined;
  await destroyed(txn);
  expect(phases(txn).filter((phase) => phase === "create")).toHaveLength(1);
});

test("reports an unverified lock cleanup alongside the refused write", async () => {
  const txn = await transaction();
  const lock = join(txn.state, "../../locks/preview-fixture.lock");
  txn.aws.control.mutation = async (phase, action) => {
    if (phase !== "create") return;
    await writeFile(lock, "changed reservation");
    await cloudFormationFailure(action, "AccessDenied", 403);
  };
  const { result } = await txn.invoke("deploy");
  expect(result).toMatchObject({ ok: false, error: {
    code: "DEPLOY_INDETERMINATE", message: expect.stringContaining("AccessDenied"),
    diagnostics: [expect.objectContaining({ code: "CLEANUP_UNVERIFIED", message: expect.stringContaining("operation lock") })],
  } });
  expect(await readFile(lock, "utf8")).toBe("changed reservation");
  txn.aws.control.mutation = undefined;
  expect((await txn.invoke("destroy")).result).toMatchObject({ ok: false, error: { code: "EVE_DEPLOY_BUSY" } });
  expect(phases(txn)).toEqual(["create"]);
});

test("an acknowledged job without the request's release tag cannot advance to activation", async () => {
  const txn = await transaction();
  txn.aws.control.mutation = async (phase, _action, request) => {
    if (phase === "migration") request.tags = (request.tags as AwsData[]).filter(({ key }) => key !== "dev.eden.release");
  };
  expect((await txn.invoke("deploy")).result).toMatchObject({ ok: false, error: { code: "EVE_AWS_OWNERSHIP_UNPROVEN" } });
  expect(txn.aws.desired).toBe(0);
  expect(phases(txn)).not.toContain("activate");
});

test.each(["deploy", "destroy"] as const)("uses live predecessors for %s after a settled release's tasks age out", async (next) => {
  const txn = await transaction();
  const previous = await deployed(txn);
  const replacement = txn.aws.replaceServingTask();
  expect(replacement).not.toBe(previous.taskArn);
  txn.aws.expireStoppedTasks();
  const failedQuiesce = vi.fn(async (phase: string, action: string) => {
    if (phase === "quiesce") await cloudFormationFailure(action, "AccessDenied", 403);
  });
  txn.aws.control.mutation = failedQuiesce;
  const refused = await txn.invoke(next);
  expect(refused.result).toMatchObject({ ok: false, error: {
    code: "DEPLOY_INDETERMINATE", message: expect.stringContaining("AccessDenied"),
  } });
  txn.aws.control.mutation = undefined;
  const completed = await txn.invoke(next);
  expect(completed.result.ok, completed.serialized).toBe(true);
  const predecessorLists = (await txn.evidenceFiles("receipts", (path) => path.endsWith("-quiesce-request.json")))
    .map((contents) => (JSON.parse(contents) as { fields: { predecessorTaskArns: string[] } }).fields.predecessorTaskArns);
  expect(predecessorLists).toEqual([[replacement], [replacement]]);
  await expectNoReplay(txn);
});

test.each((["deploy", "destroy"] as const).flatMap((next) => (["refused", "unknown"] as const).map((outcome) => [next, outcome] as const)))(
  "keeps predecessor proof for %s after a quiesce outcome is %s", async (next, outcome) => {
    const txn = await transaction();
    const previous = await deployed(txn);
    const pointer = await readlink(txn.current);
    txn.aws.control.mutation = async (phase, action) => {
      if (phase === "quiesce") await cloudFormationFailure(action,
        outcome === "refused" ? "AccessDenied" : "ServiceUnavailable", outcome === "refused" ? 403 : 503);
    };
    expect((await txn.invoke("deploy")).result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
    const token = txn.aws.writes.at(-1)!.request.ClientRequestToken;
    txn.aws.control.mutation = undefined;
    const replacement = txn.aws.replaceServingTask();
    expect(replacement).not.toBe(previous.taskArn);
    txn.aws.expireStoppedTasks();
    const writes = txn.aws.writes.length;
    const recovered = await txn.invoke(next);
    if (outcome === "refused") {
      expect(recovered.result.ok, recovered.serialized).toBe(true);
      const [closed] = await txn.evidenceFiles("terminal", (path) => path.endsWith("/not-landed.json"));
      expect(JSON.parse(closed!)).toMatchObject({ action: "UpdateStack", requestToken: token });
      const predecessors = (await txn.evidenceFiles("receipts", (path) => path.endsWith("-quiesce-request.json")))
        .map((text) => JSON.parse(text) as { requestToken: string; fields: { predecessorTaskArns: string[] } });
      expect(predecessors).toHaveLength(2);
      expect(predecessors.find((request) => request.requestToken === token)?.fields.predecessorTaskArns).toEqual([previous.taskArn]);
      expect(predecessors.find((request) => request.requestToken !== token)?.fields.predecessorTaskArns).toEqual([replacement]);
      expect(txn.aws.writes[writes]!.request.ClientRequestToken).not.toBe(token);
      await expectNoReplay(txn);
    } else {
      expect(recovered.result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
      expect(txn.aws.writes).toHaveLength(writes);
      expect(await readlink(txn.current)).toBe(pointer);
      expect(await txn.evidenceFiles("terminal", (path) => path.endsWith("/not-landed.json"))).toEqual([]);
    }
  },
);

test("names the failed stack policy read without echoing AWS diagnostics", async () => {
  const txn = await transaction();
  const { stackId } = await deployed(txn);
  const pointer = await readlink(txn.current);
  const revive = dieAfter(txn, "quiesce");
  expect((await txn.invoke("deploy")).result.ok).toBe(false);
  revive();
  const before = txn.aws.writes.length;
  const canary = "private policy read diagnostic";
  txn.aws.control.readback = async (action, _request, original) => {
    if (action === "GetStackPolicy") throw new AwsRequestFailure({ name: "AccessDenied", message: canary });
    return original();
  };
  const refused = await txn.invoke("destroy");
  expect(refused.result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE",
    message: `AWS reconciliation could not prove GetStackPolicy for ${stackId}.` } });
  expect(refused.serialized).not.toContain(canary);
  expect(await readlink(txn.current)).toBe(pointer);
  expect(txn.aws.writes).toHaveLength(before);
});

test.each(["BatchDeleteImage", "DeleteStack"] as const)("reconciles a landed %s without sending it again", async (phase) => {
  const txn = await transaction();
  const previous = await deployed(txn);
  const oldPointer = await readlink(txn.current);
  const revive = dieAfter(txn, phase);
  expect((await txn.invoke("destroy")).result).toMatchObject({ ok: false, status: phase === "DeleteStack" ? "indeterminate" : "failed" });
  expect(await readlink(txn.current)).toBe(oldPointer);
  revive();
  const start = txn.aws.writes.length;
  await destroyed(txn, phase === "DeleteStack" ? "absent" : "destroyed");
  expect(phases(txn).slice(start)).toEqual(phase === "DeleteStack" ? [] : ["quiesce", "DeleteStack"]);
  const [tombstone] = await txn.evidenceFiles("terminal", (path) => path.endsWith("/tombstone.json"));
  expect(JSON.parse(tombstone!)).toMatchObject({ stackId: previous.stackId });
  if (phase === "DeleteStack") {
    await symlink(oldPointer, txn.current);
    await destroyed(txn, "absent");
  }
  await expectNoReplay(txn);
});

test("does not accept a tombstone missing a recorded deleted resource", async () => {
  const txn = await transaction();
  await deployed(txn);
  await destroyed(txn);
  const [raw] = await txn.evidenceFiles("terminal", (path) => path.endsWith("/tombstone.json"));
  const tombstone = JSON.parse(raw!) as { deleted: { kind: string }[] };
  const destroy = (await txn.evidenceFiles("terminal", (path) => path.endsWith("/intent.json")))
    .map((text) => JSON.parse(text) as { operation: string; generationId: string })
    .find(({ operation }) => operation === "destroy")!;
  const pointer = join(txn.state, "generations", destroy.generationId, "tombstone.json");
  await writeFile(pointer, `${JSON.stringify({ ...tombstone, deleted: tombstone.deleted.filter(({ kind }) => kind !== "AWS::SecretsManager::Secret") }, null, 2)}\n`);
  const before = txn.aws.writes.length;
  const refused = await txn.invoke("destroy");
  expect(refused.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_OWNERSHIP_UNPROVEN",
    message: expect.stringContaining("does not agree with the proved delete inventory") } });
  expect(txn.aws.writes).toHaveLength(before);
});

test("never re-points CURRENT to an unlinked promotion", async () => {
  const txn = await transaction();
  const first = await deployed(txn);
  const before = await readlink(txn.current);
  await unlink(txn.current);
  await expectPending(txn);
  const start = txn.aws.writes.length;
  txn.aws.control.mutation = async () => {
    await expect(readlink(txn.current)).rejects.toHaveProperty("code", "ENOENT");
    txn.aws.control.mutation = undefined;
  };
  expect(await deployed(txn)).toMatchObject({ stackId: first.stackId, taskDefinitionArn: expect.not.stringContaining(first.taskDefinitionArn) });
  expect(phases(txn).slice(start)[0]).toBe("quiesce");
  expect(await readlink(txn.current)).not.toBe(before);
  await expectNoReplay(txn);
});

test("leaves a dead process's reservation intact", async () => {
  const txn = await transaction();
  const lock = join(txn.state, "../../locks/preview-fixture.lock");
  const reservation = '{"schemaVersion":1,"target":"aws","operation":"deploy","operationNonce":"11111111-1111-4111-8111-111111111111","pid":2147483647}\n';
  await mkdir(dirname(lock), { recursive: true });
  await writeFile(lock, reservation, { flag: "wx" });
  for (const command of ["deploy", "destroy"] as const) {
    expect((await txn.invoke(command)).result).toMatchObject({
      ok: false, error: { code: "EVE_DEPLOY_BUSY", remediation: expect.stringContaining("do not steal") },
    });
  }
  expect(await readFile(lock, "utf8")).toBe(reservation);
  expect(txn.aws.writes).toEqual([]);
});

test("deploys and destroys two independent births under one selector", async () => {
  const txn = await transaction();
  const first = await deployed(txn);
  const firstRetained = await destroyed(txn);
  const second = await deployed(txn);
  const secondRetained = await destroyed(txn);
  const [a, b] = txn.aws.births;
  expect(a!.instance).not.toBe(b!.instance);
  expect(second.stackId).not.toBe(first.stackId);
  expect(first.taskArn).toContain(a!.instance);
  expect(second.taskArn).toContain(b!.instance);
  expect(second.taskDefinitionArn).toContain(b!.instance);
  expect(firstRetained).toEqual(expect.arrayContaining([a!.fileSystemId, a!.logGroupName]));
  expect(secondRetained).toEqual(expect.arrayContaining([b!.fileSystemId, b!.logGroupName]));
  expect(secondRetained).not.toContain(a!.fileSystemId);
  expect(secondRetained).not.toContain(a!.logGroupName);
  expect(a!.logGroupName).toContain(a!.instance);
  expect(b!.logGroupName).toContain(b!.instance);
  const { FileSystems } = await txn.aws.api.read("DescribeFileSystems", {});
  expect(FileSystems).toEqual(expect.arrayContaining([a, b].map((birth) => expect.objectContaining({ FileSystemId: birth!.fileSystemId }))));
  for (const birth of [a, b]) {
    expect(await txn.aws.api.read("DescribeLogGroups", { logGroupNamePrefix: birth!.logGroupName }))
      .toMatchObject({ logGroups: [{ logGroupName: birth!.logGroupName }] });
  }
  expect(txn.aws.writes.filter(({ phase }) => phase === "DeleteStack").map(({ request }) => request.StackName)).toEqual([first.stackId, second.stackId]);
  expect(await destroyed(txn, "absent")).toEqual(secondRetained);
  await expectNoReplay(txn);
});

test("a failed ECS deployment is never promoted, is quiesced before EVE_HEALTH_FAILED returns, and does not block a later deploy or destroy", async () => {
  const txn = await transaction();
  const { aws, invoke } = txn;
  expect((await invoke("deploy")).result.ok).toBe(true);
  const serving = await readlink(txn.current);
  let mode: "failing" | "kept" | "replaced" = "failing";
  let listed: AwsData | undefined;
  let described: AwsData | undefined;
  aws.control.afterWrite = async (phase) => {
    if (mode === "kept" && phase === "candidate") mode = "replaced";
  };
  aws.control.readback = async (action, request, original) => {
    if (mode === "replaced") return original();
    if (mode === "kept" && action === "DescribeServiceDeployments") {
      return { serviceDeployments: (request.serviceDeploymentArns as string[]).includes(String(described!.serviceDeploymentArn)) ? [described] : [], failures: [] };
    }
    const reply = await original();
    if (action === "DescribeServices") {
      return { ...reply, services: (reply.services as AwsData[]).map((service) => ({ ...service,
        ...(mode === "kept" ? { currentServiceDeployment: listed!.serviceDeploymentArn } : {}),
        deployments: (service.deployments as AwsData[]).map((deployment) => ({ ...deployment, rolloutState: "FAILED" })) })) };
    }
    if (action === "ListServiceDeployments") {
      if (mode === "kept") return { ...reply, serviceDeployments: [listed] };
      const rows = (reply.serviceDeployments as AwsData[]).map((row) => ({ ...row, status: "STOPPED" }));
      listed = rows.at(-1);
      return { ...reply, serviceDeployments: rows };
    }
    if (action === "DescribeServiceDeployments") {
      const rows = (reply.serviceDeployments as AwsData[]).map((row) => ({ ...row, status: "STOPPED" }));
      described = rows.at(-1);
      return { ...reply, serviceDeployments: rows };
    }
    return reply;
  };

  const failed = await invoke("deploy");
  expect(failed.code).toBe(1);
  expect(failed.result, failed.serialized).toMatchObject({ ok: false, error: { code: "EVE_HEALTH_FAILED",
    message: expect.stringContaining("Eden quiesced the candidate to desired 0; it is not serving.") } });
  expect(phases(txn).filter((phase) => phase === "activate")).toHaveLength(2);
  expect(phases(txn).slice(-2)).toEqual(["activate", "quiesce"]);
  expect(txn.aws.desired).toBe(0);
  expect(await readlink(txn.current)).toBe(serving);
  expect(listed?.serviceDeploymentArn).toBe(described?.serviceDeploymentArn);

  mode = "kept";
  const redeployed = await invoke("deploy");
  expect(redeployed.result, redeployed.serialized).toMatchObject({ ok: true });
  expect(mode).toBe("replaced");
  expect(phases(txn).filter((phase) => phase === "activate")).toHaveLength(3);

  mode = "failing";
  const destroyed = await invoke("destroy");
  expect(destroyed.result, destroyed.serialized).toMatchObject({ ok: true, status: "destroyed" });
  expect(phases(txn).filter((phase) => phase === "DeleteStack")).toHaveLength(1);
}, 60_000);

test.each(["destroy", "deploy"] as const)("after a health-failure quiesce whose stopped tasks expire, %s proceeds from the receipts and a fresh drain proof", async (next) => {
  const txn = await transaction();
  const { aws } = txn;
  txn.healthy.mockResolvedValue(false);
  const failed = await txn.invoke("deploy");
  expect(failed.result, failed.serialized).toMatchObject({ ok: false, error: { code: "EVE_HEALTH_FAILED",
    remediation: expect.stringContaining("load balancer and storage remain and can still incur charges") } });
  expect(phases(txn).slice(-2)).toEqual(["activate", "quiesce"]);
  expect(aws.desired).toBe(0);
  txn.healthy.mockResolvedValue(true);
  aws.expireStoppedTasks();
  const start = aws.writes.length;
  if (next === "destroy") {
    await destroyed(txn);
    expect(phases(txn).slice(start)).toEqual(["quiesce", "BatchDeleteImage", "DeleteStack"]);
  } else {
    await deployed(txn);
    expect(phases(txn).slice(start)[0]).toBe("quiesce");
    expect(phases(txn).at(-1)).toBe("activate");
  }
  expect(aws.writes.filter(({ action }) => action === "RunTask")).toHaveLength(next === "deploy" ? 4 : 2);
}, 60_000);

async function refusedHealthQuiesce(txn: Transaction) {
  txn.healthy.mockResolvedValue(false);
  txn.aws.control.mutation = async (phase, action) => {
    if (phase === "quiesce") await cloudFormationFailure(action, "AccessDenied", 403);
  };
  const failed = await txn.invoke("deploy");
  txn.aws.control.mutation = undefined;
  txn.healthy.mockResolvedValue(true);
  return failed;
}

test("a health failure whose quiesce is refused does not claim the candidate is at desired 0", async () => {
  const txn = await transaction();
  const failed = await refusedHealthQuiesce(txn);
  expect(failed.result, failed.serialized).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE",
    message: expect.stringContaining("It may still serve and bill."),
    diagnostics: expect.arrayContaining([
      expect.objectContaining({ code: "EVE_HEALTH_FAILED" }),
      expect.objectContaining({ code: "DEPLOY_INDETERMINATE", message: expect.stringContaining("AWS refused UpdateStack (AccessDenied)") }),
    ]) } });
  expect(failed.serialized).not.toMatch(/quiesced the candidate to desired 0|it is not serving/u);
  expect(failed.result.error!.message).toContain("The last state Eden proved is the activation at desired 1.");
  expect(phases(txn).slice(-2)).toEqual(["activate", "quiesce"]);
  expect(txn.aws.desired).toBe(1);
}, 60_000);

test.each(["destroy", "deploy"] as const)("after a refused health-failure quiesce, %s still drains once the finished jobs expire", async (next) => {
  const txn = await transaction();
  const { aws } = txn;
  expect((await refusedHealthQuiesce(txn)).result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
  expect(aws.desired).toBe(1);
  aws.expireStoppedTasks();
  const start = aws.writes.length;
  if (next === "destroy") {
    await destroyed(txn);
    expect(phases(txn).slice(start)).toEqual(["quiesce", "BatchDeleteImage", "DeleteStack"]);
  } else {
    await deployed(txn);
    expect(phases(txn).slice(start)[0]).toBe("quiesce");
  }
}, 60_000);

test("never infers that a pending job whose task expired succeeded", async () => {
  const txn = await transaction();
  const { aws } = txn;
  aws.control.lose.add("migration");
  const restore = dieAfter(txn, "migration");
  expect((await txn.invoke("deploy")).result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
  restore();
  aws.expireStoppedTasks();
  const start = aws.writes.length;
  for (const command of ["destroy", "deploy"] as const) {
    const refused = await txn.invoke(command);
    expect(refused.result, refused.serialized).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE",
      message: expect.stringContaining("ListTasks/DescribeTasks (startedBy, exact task and exit code)") } });
  }
  expect(aws.writes).toHaveLength(start);
}, 60_000);

test("names the CloudFormation read when the preflight inventory stays unreadable", async () => {
  const txn = await transaction();
  txn.aws.control.readback = async (action, _request, original) => {
    if (action === "DescribeStacks") throw new AwsRequestFailure({ name: "TimeoutError", message: "private interrupted reply" });
    return original();
  };
  const { result, serialized } = await txn.invoke("preflight");
  expect(result).toMatchObject({ ok: false, error: { code: "EVE_AWS_OWNERSHIP_UNPROVEN", message: "The exact AWS target inventory could not be read.",
    diagnostics: [{ code: "AWS-READ-FAILED", source: "aws", message: "DescribeStacks: TimeoutError" }] } });
  expect(serialized).not.toContain("private interrupted reply");
});
