import { lstat, readlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";

import { type AwsData, AwsRequestFailure, awsClock, beforeDeadline, withTransientReadRetry } from "../src/eve-aws-api.js";
import { canary, password, phases, transaction, transactionWithLostReplies } from "./fixtures/aws-cli.js";

test.each(["destroyed", "absent"] as const)("preserves %s after a real target lock release failure", async (status) => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  if (status === "absent") expect((await txn.invoke("destroy")).result.ok).toBe(true);
  const lock = join(txn.state, "../../locks/preview-fixture.lock");
  if (status === "destroyed") {
    txn.aws.control.afterWrite = async (phase) => {
      if (phase === "DeleteStack") await writeFile(lock, "changed reservation");
    };
  } else {
    txn.aws.control.readback = async (action, _request, original) => {
      if (action === "DescribeStackEvents") await writeFile(lock, "changed reservation");
      return original();
    };
  }
  const outcome = await txn.invoke("destroy");
  expect(outcome.code).toBe(1);
  expect(outcome.result).toMatchObject({ ok: false, status, error: { code: "CLEANUP_UNVERIFIED" } });
  await expect(lstat(txn.current)).rejects.toHaveProperty("code", "ENOENT");
  expect(await txn.evidenceFiles("terminal", (path) => path.endsWith("/tombstone.json"))).toHaveLength(1);
  expect(phases(txn).filter((phase) => phase === "DeleteStack")).toHaveLength(1);
});

test("destroys an exact AWS deployment and all three recorded images without replaying lost writes", async () => {
  const txn = await transactionWithLostReplies();
  const { aws, invoke, current } = txn;
  for (let round = 0; round < 3; round++) {
    const deployed = await invoke("deploy");
    expect(deployed.result.ok, deployed.serialized).toBe(true);
  }

  const destroy = await invoke("destroy");
  expect(destroy.result.ok, destroy.serialized).toBe(true);
  expect(destroy.result).toMatchObject({ ok: true, status: "destroyed", retained: expect.arrayContaining([
    expect.objectContaining({ id: aws.resources.FileSystem }), expect.objectContaining({ id: aws.resources.LogGroup }),
  ]) });
  await expect(lstat(current)).rejects.toHaveProperty("code", "ENOENT");
  expect(aws.writes.filter(({ phase }) => phase === "BatchDeleteImage")).toHaveLength(3);
  expect(aws.writes.find(({ phase }) => phase === "DeleteStack")?.request).toEqual({
    StackName: aws.stackId, ClientRequestToken: expect.any(String),
  });
  const terminal = await txn.evidenceFiles("terminal");
  expect(terminal.map((text) => JSON.parse(text) as AwsData).filter((item) => item.deployment)).toHaveLength(3);
  expect(terminal.map((text) => JSON.parse(text) as AwsData).filter((item) => item.deleted)).toHaveLength(1);
  const records = [...terminal, ...await txn.evidenceFiles("receipts")].join("\n");
  expect(records).not.toContain(canary);
  expect(records).not.toContain(password);
  expect(records).not.toContain("mock private AWS diagnostic");
});

test.each(["wrong-repository", "wrong-registry", "default-registry"] as const)("requires the selected ECR repository before removing a tag (%s)", async (mode) => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  const pointer = await readlink(txn.current);
  let imageTag: string | undefined;
  txn.aws.control.mutation = async (phase, _action, input) => {
    if (phase !== "BatchDeleteImage") return;
    imageTag = String((input.imageIds as AwsData[])[0]!.imageTag);
    if (mode === "wrong-repository") input.repositoryName = "not-the-selected-repository";
    else if (mode === "wrong-registry") input.registryId = "999999999999";
    else delete input.registryId;
  };
  const outcome = await txn.invoke("destroy");
  if (mode === "default-registry") {
    expect(outcome.result, outcome.serialized).toMatchObject({ ok: true, status: "destroyed" });
    await expect(lstat(txn.current)).rejects.toHaveProperty("code", "ENOENT");
  } else {
    expect(outcome.code).toBe(1);
    expect(outcome.result).toMatchObject({ ok: false, status: "indeterminate", error: { code: "DEPLOY_INDETERMINATE" } });
    expect(phases(txn).at(-1)).toBe("BatchDeleteImage");
    expect(phases(txn)).not.toContain("DeleteStack");
    expect(await readlink(txn.current)).toBe(pointer);
    expect(imageTag).toBeDefined();
    const images = await txn.aws.api.read("ListImages", { registryId: txn.aws.config.account, repositoryName: txn.aws.names.repository });
    expect(images.imageIds).toContainEqual(expect.objectContaining({ imageTag }));
  }
});

test("re-proves native absence on repeated destroy without writing", async () => {
  const txn = await transactionWithLostReplies();
  const { aws, invoke } = txn;
  const deployed = await invoke("deploy");
  expect(deployed.result.ok, deployed.serialized).toBe(true);
  const destroy = await invoke("destroy");
  expect(destroy.result.ok, destroy.serialized).toBe(true);
  const before = aws.writes.length;
  aws.control.readback = async (action, _request, original) => {
    const reply = await original();
    if (action !== "DescribeLogGroups") return reply;
    return { logGroups: (reply.logGroups as AwsData[]).map((group) => ({ ...group, retentionInDays: 30 })) };
  };
  expect(destroy.result).toMatchObject({ retained: expect.arrayContaining([{ id: aws.resources.LogGroup, reason: "The log group was retained.", createdAt: expect.any(String) }]) });
  expect((destroy.result as { retained: { id: string; reason: string }[] }).retained.filter(({ id }) => id.startsWith("postgres:")))
    .toEqual([{ id: expect.stringMatching(/^postgres:/u), reason: "Eden does not delete the external PostgreSQL database." }]);
  // Retained storage names its creation time as AWS reports it, so a manual delete can tell it from a same-name replacement.
  const kept = (destroy.result as { retained: { id: string; reason: string; createdAt?: string }[] }).retained;
  const fileSystem = kept.find(({ id }) => id.startsWith("fs-"))!;
  const fsRead = await aws.api.read("DescribeFileSystems", { FileSystemId: fileSystem.id });
  expect(fileSystem.createdAt).toBe(new Date((fsRead.FileSystems as AwsData[])[0]!.CreationTime as Date).toISOString());
  const logRead = await aws.api.read("DescribeLogGroups", { logGroupNamePrefix: aws.resources.LogGroup });
  const logBirth = (logRead.logGroups as AwsData[]).find(({ logGroupName }) => logGroupName === aws.resources.LogGroup)!.creationTime as number;
  expect(kept.find(({ id }) => id === aws.resources.LogGroup)?.createdAt).toBe(new Date(logBirth).toISOString());
  expect(kept.filter(({ createdAt }) => createdAt !== undefined).map(({ id }) => id).sort()).toEqual([fileSystem.id, aws.resources.LogGroup].sort());
  expect((await invoke("destroy")).result).toMatchObject({ ok: true, status: "absent", retained: (destroy.result as { retained: unknown }).retained });
  expect(aws.writes).toHaveLength(before);
  aws.control.readback = async (action, _request, original) => {
    if (action === "DescribeFileSystems") throw new AwsRequestFailure({ name: "AccessDeniedException", message: canary });
    return original();
  };
  expect((await invoke("destroy")).result).toMatchObject({ ok: false, error: { code: "EVE_AWS_OWNERSHIP_UNPROVEN" } });
  expect(aws.writes).toHaveLength(before);
});

test("names the birth its retained list covers; a later birth's destroy does not list an earlier destroyed birth again", async () => {
  const txn = await transaction();
  const retainedOf = (result: unknown) => (result as { retained: { id: string }[] }).retained.map(({ id }) => id);
  const birthOf = (result: unknown) => {
    const warning = (result as { warnings: { id: string; message: string }[] }).warnings.find(({ id }) => id === "EVE_AWS_DATA_RETAINED");
    return /The retained list covers birth (\S+) and every rolled-back first create a fresh read still finds; storage an earlier destroy listed for an earlier birth is not listed again\./u
      .exec(warning?.message ?? "")?.[1];
  };
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  const first = await txn.invoke("destroy");
  expect(first.result, first.serialized).toMatchObject({ ok: true, status: "destroyed" });
  const [a] = txn.aws.births;
  expect(retainedOf(first.result)).toEqual(expect.arrayContaining([a!.fileSystemId, a!.logGroupName]));
  const firstBirth = birthOf(first.result);
  expect(firstBirth).toBeDefined();

  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  const second = await txn.invoke("destroy");
  expect(second.result, second.serialized).toMatchObject({ ok: true, status: "destroyed" });
  const b = txn.aws.births.at(-1)!;
  expect(retainedOf(second.result)).toEqual(expect.arrayContaining([b.fileSystemId, b.logGroupName]));
  expect(retainedOf(second.result)).not.toContain(a!.fileSystemId);
  expect(birthOf(second.result)).toBeDefined();
  expect(birthOf(second.result)).not.toBe(firstBirth);
  const rerun = await txn.invoke("destroy");
  expect(rerun.result, rerun.serialized).toMatchObject({ ok: true, status: "absent" });
  expect(birthOf(rerun.result)).toBe(birthOf(second.result));
});

test("preserves a pinned role mismatch after DeleteStack without clearing CURRENT", async () => {
  const txn = await transaction();
  const { aws } = txn;
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  const current = await readlink(txn.current);
  let stack: AwsData | undefined;
  aws.control.readback = async (action, request, original) => {
    if (action !== "DescribeStacks" || request.StackName !== aws.stackId) return original();
    if (aws.status === "DELETE_COMPLETE") {
      if (stack === undefined) throw new Error("The fixture must have captured the exact stack.");
      return { Stacks: [{ ...stack, StackStatus: aws.status, RoleARN: "arn:aws:iam::123456789012:role/other-role" }] };
    }
    const reply = await original();
    [stack] = reply.Stacks as AwsData[];
    return reply;
  };
  const outcome = await txn.invoke("destroy");
  expect(outcome.code).toBe(1);
  expect(outcome.result).toMatchObject({ ok: false, error: {
    code: "EVE_AWS_SCOPE_MISMATCH", remediation: expect.stringContaining("recorded AWS account"),
  } });
  expect(await readlink(txn.current)).toBe(current);
  aws.control.readback = undefined;
  expect((await txn.invoke("destroy")).result).toMatchObject({ ok: true, status: "absent" });
  await expect(lstat(txn.current)).rejects.toHaveProperty("code", "ENOENT");
  expect(phases(txn).filter((phase) => phase === "DeleteStack")).toHaveLength(1);
});

test.each([
  ["another owner", "EVE_DESTROY_ABSENCE_UNPROVEN"],
  ["another nonce", "EVE_DEPLOY_BUSY"],
] as const)("refuses a deleted stack record with %s and keeps CURRENT", async (mode, code) => {
  const txn = await transaction();
  const { aws } = txn;
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  const current = await readlink(txn.current);
  let stack: AwsData | undefined;
  aws.control.readback = async (action, request, original) => {
    if (action !== "DescribeStacks" || request.StackName !== aws.stackId) return original();
    if (aws.status !== "DELETE_COMPLETE") {
      const reply = await original();
      [stack] = reply.Stacks as AwsData[];
      return reply;
    }
    if (stack === undefined) throw new Error("The fixture must have captured the exact stack.");
    const tags = (stack.Tags as AwsData[]).map((tag) => mode === "another owner" && tag.Key === "dev.eden.instance"
      ? { ...tag, Value: "00000000-0000-4000-8000-000000000000" } : tag);
    const parameters = (stack.Parameters as AwsData[]).map((parameter) => mode === "another nonce" && parameter.ParameterKey === "OperationNonce"
      ? { ...parameter, ParameterValue: "00000000-0000-4000-8000-000000000000" } : parameter);
    return { Stacks: [{ ...stack, StackStatus: aws.status, Tags: tags, Parameters: parameters }] };
  };
  const outcome = await txn.invoke("destroy");
  expect(outcome.code).toBe(1);
  expect(outcome.result).toMatchObject({ ok: false, error: { code } });
  expect(outcome.result).not.toMatchObject({ status: "destroyed" });
  expect(await readlink(txn.current)).toBe(current);
  aws.control.readback = undefined;
  expect((await txn.invoke("destroy")).result).toMatchObject({ ok: true, status: "absent" });
  await expect(lstat(txn.current)).rejects.toHaveProperty("code", "ENOENT");
  expect(phases(txn).filter((phase) => phase === "DeleteStack")).toHaveLength(1);
});

test.each(["unknown-delete", "unreadable-absence"] as const)("preserves CURRENT for destroy with %s", async (mode) => {
  const txn = await transaction();
  const first = await txn.invoke("deploy");
  expect(first.result.ok, first.serialized).toBe(true);
  const current = await readlink(txn.current);
  if (mode === "unknown-delete") txn.aws.control.drop.add("DeleteStack");
  else txn.aws.control.readback = async (action, _request, original) => {
    if (txn.aws.status === "DELETE_COMPLETE" && action === "DescribeFileSystems") {
      throw new AwsRequestFailure({ name: "AccessDeniedException", message: canary });
    }
    return original();
  };
  const result = await txn.invoke("destroy");
  expect(result.result).toMatchObject({ ok: false, status: "indeterminate",
    error: { code: mode === "unknown-delete" ? "DEPLOY_INDETERMINATE" : "EVE_DESTROY_ABSENCE_UNPROVEN" } });
  if (mode === "unreadable-absence") {
    expect(result.result).toMatchObject({ error: { diagnostics: [
      { code: "AWS-READ-FAILED", source: "aws", message: "DescribeFileSystems: AccessDenied" },
    ] } });
    expect(result.serialized).not.toContain(canary);
  }
  expect(phases(txn).filter((phase) => phase === "DeleteStack")).toHaveLength(1);
  expect(await readlink(txn.current)).toBe(current);
});

test.each(["denied", "timeout"] as const)("keeps CURRENT after an unreadable task response even with an absent cluster (%s)", async (kind) => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  const clusterArn = txn.aws.resources.Cluster;
  const pointer = await readlink(txn.current);
  txn.aws.control.readback = async (action, request, original) => {
    if (txn.aws.status === "DELETE_COMPLETE" && action === "DescribeTasks" && request.cluster === clusterArn) {
      if (kind === "timeout") throw new Error(canary);
      throw new AwsRequestFailure({ name: "AccessDeniedException", message: canary, $fault: "client",
        $metadata: { httpStatusCode: 403, requestId: "synthetic-ecs-response" }, $response: { statusCode: 403 } });
    }
    return original();
  };
  const outcome = await txn.invoke("destroy");
  expect(outcome.code).toBe(1);
  expect(outcome.result).toMatchObject({ ok: false, status: "indeterminate", error: {
    code: "EVE_DESTROY_ABSENCE_UNPROVEN",
    diagnostics: [{ code: "AWS-READ-FAILED", source: "aws", message: `DescribeTasks: ${kind === "denied" ? "AccessDenied HTTP 403" : "unlisted error"}` }],
  } });
  expect(outcome.serialized).not.toContain(canary);
  expect(await txn.aws.api.read("DescribeClusters", { clusters: [clusterArn] })).toEqual({
    clusters: [], failures: [{ arn: clusterArn, reason: "MISSING" }],
  });
  expect(await readlink(txn.current)).toBe(pointer);
  expect(phases(txn).filter((phase) => phase === "DeleteStack")).toHaveLength(1);
});

test.each([true, false])("only accepts a deleted-cluster task refusal with exact absence (proved: %s)", async (proved) => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  const clusterArn = txn.aws.resources.Cluster;
  const pointer = await readlink(txn.current);
  txn.aws.control.readback = async (action, request, original) => {
    if (txn.aws.status === "DELETE_COMPLETE" && action === "DescribeTasks" && request.cluster === clusterArn) {
      throw new AwsRequestFailure({ name: "ClusterNotFoundException", message: canary, $fault: "client",
        $metadata: { httpStatusCode: 400, requestId: "synthetic-ecs-response" }, $response: { statusCode: 400 } });
    }
    if (!proved && txn.aws.status === "DELETE_COMPLETE" && action === "DescribeClusters" && String(request.clusters) === clusterArn) {
      return { clusters: [{ clusterArn, clusterName: txn.aws.names.cluster, status: "ACTIVE" }], failures: [] };
    }
    return original();
  };
  const { result } = await txn.invoke("destroy");
  expect(result).toMatchObject(proved ? { ok: true, status: "destroyed" } : {
    ok: false, status: "indeterminate", error: { code: "EVE_DESTROY_ABSENCE_UNPROVEN" },
  });
  expect(phases(txn).filter((phase) => phase === "DeleteStack")).toHaveLength(1);
  if (proved) await expect(lstat(txn.current)).rejects.toHaveProperty("code", "ENOENT");
  else expect(await readlink(txn.current)).toBe(pointer);
});

test.each(["log group deleted", "log group replaced"] as const)("repeat destroy answers absent with the file system after the operator removed or replaced the retained log group (%s)", async (mode) => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  const first = await txn.invoke("destroy");
  expect(first.result, first.serialized).toMatchObject({ ok: true, status: "destroyed" });
  const { FileSystem: fileSystem, LogGroup: logGroup } = txn.aws.resources;
  if (mode === "log group deleted") txn.aws.forgetRetained("log group");
  else {
    // Like the operator deleting the retained log group and a new one taking its name: the later creation time
    // proves the replacement, so the run reports the group's state as unreadable-in-place, never as absent.
    const [original] = txn.aws.reads.filter(({ action }) => action === "DescribeLogGroups");
    expect(original).toBeDefined();
    const creationTime = 1770000000000 + 86_400_000;
    txn.aws.control.readback = async (action, _request, original) => {
      const reply = await original();
      if (action !== "DescribeLogGroups") return reply;
      return { logGroups: (reply.logGroups as AwsData[]).map((group) =>
        group.logGroupName === logGroup ? { ...group, creationTime } : group) };
    };
  }
  const repeat = await txn.invoke("destroy");
  if (mode === "log group deleted") {
    expect(repeat.result, repeat.serialized).toMatchObject({ ok: true, status: "absent",
      retained: expect.arrayContaining([{ id: fileSystem, reason: "Encrypted session storage was retained and can still incur charges.", createdAt: expect.any(String) }]) });
    const ids = (repeat.result as { retained: { id: string }[] }).retained.map(({ id }) => id);
    expect(ids).not.toContain(logGroup);
  } else {
    expect(repeat.result, repeat.serialized).toMatchObject({ ok: false, status: "failed", error: { code: "EVE_AWS_OWNERSHIP_UNPROVEN" } });
  }
});

test("retries a transport failure on an ECS read inside the destroy and completes", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  let dropped = 0;
  txn.aws.control.readback = async (action, _request, original) => {
    if (action === "DescribeServices" && dropped < 2) {
      dropped++;
      throw new AwsRequestFailure({ name: "TimeoutError", message: canary });
    }
    return original();
  };
  expect((await txn.invoke("destroy")).result).toMatchObject({ ok: true, status: "destroyed" });
  expect(dropped).toBe(2);
  expect(phases(txn).filter((phase) => phase === "quiesce")).toHaveLength(1);
  await expect(readlink(txn.current)).rejects.toHaveProperty("code", "ENOENT");
});

test("does not retry a transient read once the observation deadline passes during the retry pause", async () => {
  let reads = 0;
  const transport = withTransientReadRetry({
    assertScope: async () => {}, write: async () => ({}),
    read: async () => { reads++; throw new AwsRequestFailure({ name: "TimeoutError", message: canary }); },
  });
  let failure: unknown;
  await beforeDeadline(awsClock, 200, async () => {
    try {
      await transport.read("DescribeServices", {});
    } catch (error: unknown) {
      failure = error;
    }
    return true;
  });
  expect(reads).toBe(1);
  expect(failure).toBeInstanceOf(AwsRequestFailure);
  expect(failure).toMatchObject({ action: "DescribeServices" });
});

test.each([
  ["TimeoutError", {}, "TimeoutError"],
  ["ThrottlingException", { $metadata: { httpStatusCode: 400 } }, "Throttling HTTP 400"],
] as const)("names the kind of an ECS read that stays unreadable after two retries: %s", async (name, extra, shown) => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  let calls = 0;
  txn.aws.control.readback = async (action, _request, original) => {
    if (action === "DescribeServices") {
      calls++;
      throw new AwsRequestFailure({ name, message: canary, ...extra });
    }
    return original();
  };
  const outcome = await txn.invoke("destroy");
  expect(outcome.result).toMatchObject({ ok: false, error: {
    code: "EVE_AWS_OWNERSHIP_UNPROVEN", message: "AWS did not confirm the exact ECS or Application Auto Scaling read.",
    diagnostics: [{ code: "AWS-READ-FAILED", source: "aws", message: `DescribeServices: ${shown}` }],
  } });
  expect(outcome.serialized).not.toContain(canary);
  expect(calls).toBe(3);
  expect(typeof (await readlink(txn.current))).toBe("string");
});

test("names the ECS read when an exact inventory read stays unreadable through destroy", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  txn.aws.control.readback = async (action, _request, original) => {
    if (action === "DescribeNetworkInterfaces") throw new AwsRequestFailure({ name: "TimeoutError", message: canary });
    return original();
  };
  const outcome = await txn.invoke("destroy");
  expect(outcome.result).toMatchObject({ ok: false, error: {
    code: "EVE_AWS_OWNERSHIP_UNPROVEN", message: "AWS did not prove the exact DescribeNetworkInterfaces for this stack.",
    diagnostics: [{ code: "AWS-READ-FAILED", source: "aws", message: "DescribeNetworkInterfaces: TimeoutError" }],
  } });
  expect(outcome.serialized).not.toContain(canary);
  expect(typeof (await readlink(txn.current))).toBe("string");
});
