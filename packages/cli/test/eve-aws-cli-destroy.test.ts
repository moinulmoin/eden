import { readlink } from "node:fs/promises";
import { expect, test } from "vitest";

import { type AwsData, AwsRequestFailure } from "../src/eve-aws-api.js";
import { canary, password, phases, transaction, transactionWithLostReplies } from "./fixtures/aws-cli.js";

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
  expect(await readlink(current).catch(() => null)).toBeNull();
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

test("re-proves native absence on repeated destroy without writing", async () => {
  const txn = await transactionWithLostReplies();
  const { aws, invoke } = txn;
  const deployed = await invoke("deploy");
  expect(deployed.result.ok, deployed.serialized).toBe(true);
  const destroy = await invoke("destroy");
  expect(destroy.result.ok, destroy.serialized).toBe(true);
  const before = aws.writes.length;
  expect((await invoke("destroy")).result).toMatchObject({ ok: true, status: "absent", retained: (destroy.result as { retained: unknown }).retained });
  expect(aws.writes).toHaveLength(before);
  aws.control.readback = async (action, _request, original) => {
    if (action === "DescribeFileSystems") throw new AwsRequestFailure({ name: "AccessDeniedException", message: canary });
    return original();
  };
  expect((await invoke("destroy")).result).toMatchObject({ ok: false, error: { code: "EVE_AWS_OWNERSHIP_UNPROVEN" } });
  expect(aws.writes).toHaveLength(before);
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
  expect(phases(txn).filter((phase) => phase === "DeleteStack")).toHaveLength(1);
  expect(await readlink(txn.current)).toBe(current);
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
  expect(await readlink(txn.current).catch(() => null)).toBe(proved ? null : pointer);
});
