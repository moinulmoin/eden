import { readFile, readlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";

import { type AwsData, AwsRequestFailure } from "../src/eve-aws-api.js";
import {
  canary, imageId, phases, prepareAwsRuntime, transaction, transactionConfig, transactionWithLostReplies,
} from "./fixtures/aws-cli.js";

test("creates an exact AWS deployment without replaying lost writes", async () => {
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
  expect(healthy.mock.calls).toEqual([[aws.alb, transactionConfig.hostname], [aws.alb, transactionConfig.hostname]]);
  expect(cname).toHaveBeenCalledWith(transactionConfig.hostname);
  expect(phases(txn)).toEqual(["create", "InitiateLayerUpload", "UploadLayerPart", "CompleteLayerUpload",
    "InitiateLayerUpload", "UploadLayerPart", "CompleteLayerUpload", "PutImage", "PutSecretValue", "candidate", "connectivity", "migration", "activate"]);
  const responses = (await txn.evidenceFiles("receipts", (path) => path.endsWith("-response.json")))
    .map((text) => JSON.parse(text) as { response: { kind: string }; action: string });
  expect(responses.map(({ response, action }) => [action, response.kind])).toEqual(aws.writes.map(({ phase, action }) =>
    [action, aws.control.lose.has(phase) ? "unknown" : "acknowledged"]));
});

test.each(["during-deploy", "between-deploys"] as const)("refuses a provisioner recreated under the same ARN %s", async (mode) => {
  const cfnRoleArn = "arn:aws:iam::123456789012:role/eden-test-provisioner";
  const txn = await transaction({ ...transactionConfig, cfnRoleArn });
  if (mode === "during-deploy") {
    txn.aws.control.mutation = async (phase) => {
      if (phase === "create") txn.aws.control.provisionerRoleId = "AROA55556666777788889";
    };
  } else {
    const first = await txn.invoke("deploy");
    expect(first.result.ok, first.serialized).toBe(true);
    txn.aws.control.provisionerRoleId = "AROA55556666777788889";
  }
  const start = txn.aws.writes.length;
  const result = await txn.invoke("deploy");
  expect(result.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_SCOPE_MISMATCH" } });
  expect(phases(txn).slice(start)).toEqual(mode === "during-deploy" ? ["create"] : []);
  expect(txn.aws.writes[0]?.request.RoleARN).toBe(cfnRoleArn);
});

test("the exact public CNAME only verifies DNS after HTTPS through that hostname", async () => {
  const txn = await transaction();
  txn.cname.mockResolvedValueOnce([`${txn.aws.alb}.`]);
  const result = await txn.invoke("deploy");
  expect(result.result).toMatchObject({ ok: true, deployment: { dns: { status: "verified" } } });
  expect(txn.healthy.mock.calls).toEqual([
    [txn.aws.alb, transactionConfig.hostname],
    [transactionConfig.hostname, transactionConfig.hostname],
    [txn.aws.alb, transactionConfig.hostname],
  ]);
});

test.each([
  ["migration", 75, "EVE_AWS_FENCE_REFUSED"], ["migration", 76, "EVE_AWS_FENCE_LOST"],
  ["serving", 75, "EVE_AWS_FENCE_REFUSED"], ["serving", 76, "EVE_AWS_FENCE_LOST"],
] as const)("names the exact %s wrapper failure for exit %s", async (role, exitCode, code) => {
  const txn = await transaction();
  const { aws } = txn;
  let failedTask: string | undefined;
  if (role === "migration") {
    aws.control.failMigration = exitCode;
    aws.control.afterWrite = (phase, _action, _request, reply) => {
      if (phase === "migration") failedTask = String((reply.tasks as AwsData[])[0]?.taskArn);
    };
  } else {
    let servingReads = 0;
    aws.control.readback = async (action, _request, original) => {
      const reply = await original();
      if (aws.desired !== 1 || action !== "DescribeTasks") return reply;
      return { ...reply, tasks: (reply.tasks as AwsData[]).map((task) => {
        if (task.group !== `service:${aws.names.service}`) return task;
        if (++servingReads === 1 && exitCode === 76) return task;
        failedTask = String(task.taskArn);
        return { ...task, desiredStatus: "STOPPED", lastStatus: "STOPPED",
          containers: (task.containers as AwsData[]).map((container) => ({ ...container, lastStatus: "STOPPED", exitCode })),
        };
      }) };
    };
  }
  const result = await txn.invoke("deploy");
  expect(failedTask).toBeDefined();
  expect(result.code).toBe(1);
  expect(result.result, result.serialized).toMatchObject({ ok: false, error: {
    code, message: expect.stringContaining(`AWS ${role} task ${failedTask} exited ${exitCode}`),
    remediation: expect.stringMatching(/run deploy to reconcile or destroy/iu),
  }, checks: expect.arrayContaining([expect.objectContaining({ id: "AWS-FENCE", status: "failed" })]) });
  if (exitCode === 75) {
    expect(result.result).toMatchObject({ error: {
      remediation: expect.stringMatching(/EDEN_AWS_FENCE_ENV.*EDEN_AWS_FENCE_CONNECT.*EDEN_AWS_FENCE_BUSY.*EDEN_AWS_FENCE_INIT/u),
    } });
  }
  expect(aws.reads.filter(({ action }) => /^(?:GetLogEvents|FilterLogEvents|StartQuery)$/u.test(action))).toEqual([]);
  expect(result.result).not.toHaveProperty("deployment");
  expect(phases(txn).at(-1)).toBe(role === "migration" ? "migration" : "activate");
  expect(phases(txn).filter((phase) => phase === "migration")).toHaveLength(1);
  expect(txn.healthy).not.toHaveBeenCalled();
  await expect(readlink(txn.current)).rejects.toHaveProperty("code", "ENOENT");
});

test.each(["target-ip", "eni-ip"] as const)("does not promote HTTPS without an exact serving %s", async (mode) => {
  const txn = await transaction();
  txn.aws.control.readback = async (action, request, original) => {
    const answer = await original();
    if (txn.aws.desired !== 1) return answer;
    if (mode === "target-ip" && action === "DescribeTargetHealth") {
      return { TargetHealthDescriptions: [{ Target: { Id: "10.0.0.200", Port: 8080 }, TargetHealth: { State: "healthy" } }] };
    }
    if (mode === "eni-ip" && action === "DescribeNetworkInterfaces" && request.NetworkInterfaceIds !== undefined) {
      return { NetworkInterfaces: (answer.NetworkInterfaces as AwsData[]).map((eni) => ({ ...eni, PrivateIpAddress: "10.0.0.200" })) };
    }
    return answer;
  };
  const result = await txn.invoke("deploy");
  expect(result.result).toMatchObject({ ok: false, error: { code: mode === "target-ip" ? "EVE_AWS_DRIFT" : "EVE_AWS_OWNERSHIP_UNPROVEN" } });
  expect(result.result).not.toHaveProperty("deployment");
  expect(phases(txn).at(-1)).toBe("activate");
  expect(txn.healthy).not.toHaveBeenCalled();
  await expect(readlink(txn.current)).rejects.toHaveProperty("code", "ENOENT");
});

test("preserves the exact promotion after local cleanup fails", async () => {
  const txn = await transaction();
  txn.dispose.mockRejectedValueOnce(Error(`unredacted local error ${canary}`));
  const result = await txn.invoke("deploy");
  expect(result.code).toBe(1);
  expect(result.result).toMatchObject({ ok: false, error: { code: "CLEANUP_UNVERIFIED" },
    deployment: { stackId: txn.aws.stackId, status: "deployed" } });
  const pointer = await readlink(txn.current);
  expect(JSON.parse(await readFile(join(txn.state, pointer, "promotion.json"), "utf8"))).toMatchObject({
    deployment: { stackId: txn.aws.stackId, status: "deployed" },
  });
  expect(phases(txn).at(-1)).toBe("activate");
  expect(txn.dispose).toHaveBeenCalledOnce();
});

test.each([
  ["a different account", "EVE_AWS_SCOPE_MISMATCH", async ({ aws }) => { aws.control.wrongScope = true; }],
  ["a different region", "EVE_AWS_SCOPE_MISMATCH", async ({ root }) => {
    await writeFile(join(root, "aws.json"), JSON.stringify({ ...transactionConfig, region: "us-west-2" }));
  }],
  ["an unrecorded same-name stack", "EVE_AWS_OWNERSHIP_UNPROVEN", async ({ aws }) => { aws.control.reusedStack = true; }],
  ["an incomplete planned-deletion inventory", "EVE_AWS_OWNERSHIP_UNPROVEN", async ({ aws }) => {
    aws.control.readback = async (action, request, original) => action === "ListSecrets"
      ? request.NextToken === undefined ? { SecretList: [], NextToken: "withheld" } : {} : original();
  }],
  ["a repository NotFound for another account", "EVE_AWS_OWNERSHIP_UNPROVEN", async ({ aws }) => {
    aws.control.readback = async (action, _request, original) => {
      if (action === "DescribeRepositories") throw new AwsRequestFailure({ name: "RepositoryNotFoundException",
        message: `The repository with name '${aws.names.repository}' does not exist in the registry with id '999999999999'` });
      return original();
    };
  }],
] satisfies [string, string, (txn: Awaited<ReturnType<typeof transaction>>) => Promise<void>][])(
  "does not write with %s", async (_label, code, inject) => {
    const txn = await transaction();
    await inject(txn);
    const result = await txn.invoke("deploy");
    expect(result.code).toBe(1);
    expect(result.result).toMatchObject({ ok: false, error: { code, remediation: expect.any(String) } });
    expect(txn.aws.writes).toHaveLength(0);
  },
);

test.each(["wrong-token", "foreign-nonce"] as const)("does not accept %s as the lost CreateStack receipt", async (mode) => {
  const txn = await transaction();
  txn.aws.control.lose.add("create");
  txn.aws.control.readback = async (action, _request, original) => {
    const reply = await original();
    if (mode === "wrong-token" && action === "DescribeStackEvents") {
      return { ...reply, StackEvents: (reply.StackEvents as Record<string, unknown>[]).map((event) => ({ ...event, ClientRequestToken: "not-this-write" })) };
    }
    if (mode === "foreign-nonce" && action === "DescribeStacks") {
      const [stack] = reply.Stacks as Record<string, unknown>[];
      return { Stacks: [{ ...stack, Parameters: [{ ParameterKey: "OperationNonce", ParameterValue: "99999999-9999-4999-8999-999999999999" },
        { ParameterKey: "DesiredCount", ParameterValue: "0" }] }] };
    }
    return reply;
  };
  const result = await txn.invoke("deploy");
  expect(result.code).toBe(1);
  expect(result.result).toMatchObject({ ok: false, error: { code: mode === "wrong-token" ? "DEPLOY_INDETERMINATE" : "EVE_DEPLOY_BUSY" } });
  expect(phases(txn)).toEqual(["create"]);
  expect(await readlink(txn.current).catch(() => null)).toBeNull();
});

test.each(["InitiateLayerUpload", "UploadLayerPart"] as const)("does not replay an unobservable lost %s", async (phase) => {
  const txn = await transaction();
  txn.aws.control.lose.add(phase);
  const result = await txn.invoke("deploy");
  expect(result.result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
  expect(phases(txn).filter((write) => write === phase)).toHaveLength(1);
  expect(phases(txn).at(-1)).toBe(phase);
  expect(await readlink(txn.current).catch(() => null)).toBeNull();
});

test.each(["PutSecretValue", "migration"] as const)("does not replay %s when its result never appears", async (phase) => {
  const txn = await transaction();
  txn.aws.control.drop.add(phase);
  const result = await txn.invoke("deploy");
  expect(result.result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
  expect(phases(txn).at(-1)).toBe(phase);
  expect(phases(txn).filter((write) => write === phase)).toHaveLength(1);
  expect(txn.aws.desired).toBe(0);
  await expect(readlink(txn.current)).rejects.toHaveProperty("code", "ENOENT");
});

test.each(["arn", "image", "startedBy"] as const)("refuses a lost job when the exact %s cannot be proved", async (mode) => {
  const txn = await transaction();
  txn.aws.control.lose.add("connectivity");
  txn.aws.control.readback = async (action, _request, original) => {
    const reply = await original();
    if (action !== "DescribeTasks" || phases(txn).at(-1) !== "connectivity") return reply;
    return { ...reply, tasks: (reply.tasks as AwsData[]).map((task) => {
      if (mode === "arn") return { ...task, taskArn: String(task.taskArn).replace("/0000", "/ffff") };
      if (mode === "startedBy") return { ...task, startedBy: "another-request" };
      return { ...task, containers: (task.containers as AwsData[]).map((container) => ({ ...container, imageDigest: imageId })) };
    }) };
  };
  const result = await txn.invoke("deploy");
  expect(result.result).toMatchObject({ ok: false,
    error: { code: mode === "startedBy" ? "DEPLOY_INDETERMINATE" : "EVE_AWS_OWNERSHIP_UNPROVEN" } });
  expect(phases(txn).at(-1)).toBe("connectivity");
  expect(phases(txn).filter((write) => write === "connectivity")).toHaveLength(1);
  expect(txn.aws.desired).toBe(0);
});

test.each(["stopped-only", "startedBy", "acknowledged", "wrong reason", "expired"] as const)(
  "handles a missing job inventory entry from %s without resending RunTask", async (mode) => {
    const txn = await transaction();
    const { aws } = txn;
    let acknowledged: AwsData | undefined;
    let missingReads = 0;
    let inventories = 0;
    aws.control.afterWrite = (phase, _action, _request, reply) => {
      if (phase === "connectivity") [acknowledged] = reply.tasks as AwsData[];
    };
    aws.control.readback = async (action, request, original) => {
      const reply = await original();
      if (acknowledged === undefined || phases(txn).at(-1) !== "connectivity") return reply;
      const taskArn = String(acknowledged.taskArn);
      const missing = mode === "acknowledged" ? taskArn : taskArn.replace(/[^/]+$/u, "f".repeat(32));
      if (action === "ListTasks" && request.startedBy === acknowledged.startedBy) {
        inventories++;
        if (mode === "startedBy") return { ...reply, taskArns: [missing] };
      }
      if (action === "ListTasks" && request.desiredStatus === "STOPPED" && request.nextToken === undefined && missingReads === 0) {
        const taskArns = (reply.taskArns as string[]).filter((arn) => arn !== missing);
        return { ...reply, taskArns: mode === "acknowledged" ? taskArns : [...taskArns, missing] };
      }
      if (action === "DescribeTasks" && (request.tasks as string[]).includes(missing) && missingReads === 0) {
        missingReads++;
        if (mode === "expired") await aws.clock.sleep(6 * 60_000);
        return { ...reply, tasks: (reply.tasks as AwsData[]).filter(({ taskArn }) => taskArn !== missing),
          failures: [{ arn: missing, reason: mode === "wrong reason" ? "ACCESS_DENIED" : "MISSING" }] };
      }
      return reply;
    };
    const result = await txn.invoke("deploy");
    expect(missingReads).toBe(1);
    expect(phases(txn).filter((phase) => phase === "connectivity")).toHaveLength(1);
    if (mode === "stopped-only") {
      expect(result.result, result.serialized).toMatchObject({ ok: true, deployment: { status: "deployed" } });
      expect(inventories).toBe(2);
    } else {
      expect(result.result).toMatchObject({ ok: false, error: {
        code: mode === "expired" ? "DEPLOY_INDETERMINATE" : "EVE_AWS_OWNERSHIP_UNPROVEN",
      } });
      expect(inventories).toBe(1);
      expect(phases(txn).at(-1)).toBe("connectivity");
      await expect(readlink(txn.current)).rejects.toHaveProperty("code", "ENOENT");
    }
  },
);
