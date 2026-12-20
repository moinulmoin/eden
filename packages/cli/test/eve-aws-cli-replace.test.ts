import { readdir, readlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";

import type { AwsData } from "../src/eve-aws-api.js";
import type { AwsDeployment } from "../src/eve-aws-contract.js";
import { currentPointer, phases, transaction, transactionWithLostReplies } from "./fixtures/aws-cli.js";

test("replaces an exact AWS deployment twice without replaying lost writes", async () => {
  const txn = await transactionWithLostReplies();
  const { aws, invoke, current } = txn;
  const first = await invoke("deploy");
  expect(first.result.ok, first.serialized).toBe(true);
  const oldPointer = await readlink(current);
  for (let round = 0; round < 2; round++) {
    const start = aws.writes.length;
    const replacement = await invoke("deploy");
    expect(replacement.result.ok, replacement.serialized).toBe(true);
    expect(replacement.result).toMatchObject({ ok: true, deployment: { stackId: aws.stackId } });
    const writes = aws.writes.slice(start);
    expect(writes[0]).toMatchObject({ phase: "quiesce", request: { StackName: aws.stackId, UsePreviousTemplate: true } });
    expect(writes[1]!.time - writes[0]!.time).toBeGreaterThanOrEqual(aws.control.drainDelay);
    expect(writes.filter(({ phase }) => phase === "activate")).toHaveLength(1);
  }
  expect(await readlink(current)).not.toBe(oldPointer);
});

test("a candidate update CloudFormation rolls back answers a definite code and the next deploy succeeds", async () => {
  const txn = await transaction();
  const first = await txn.invoke("deploy");
  expect(first.result.ok, first.serialized).toBe(true);
  const previous = await readlink(txn.current);
  const definitions = txn.aws.resources;
  txn.aws.control.rollback = "candidate";
  const start = txn.aws.writes.length;
  const second = await txn.invoke("deploy");
  expect(second.result).toMatchObject({ ok: false, error: {
    code: "EVE_AWS_UPDATE_ROLLED_BACK", source: "aws", diagnostics: [
      { code: "AWS-STACK-ROLLED-BACK", source: "aws", message: "MigrationDefinition AWS::ECS::TaskDefinition UPDATE_FAILED" },
      { code: "AWS-STACK-ROLLED-BACK", source: "aws", message: "ConnectivityDefinition AWS::ECS::TaskDefinition UPDATE_FAILED" },
      { code: "AWS-STACK-ROLLED-BACK", source: "aws", message: "ServiceDefinition AWS::ECS::TaskDefinition UPDATE_FAILED" },
    ],
  } });
  expect(second.serialized).not.toContain("Resource creation cancelled");
  expect(second.result.error?.remediation).toContain("eden deploy --target aws");
  expect(phases(txn).slice(start).at(-1)).toBe("candidate");
  expect(txn.aws.desired).toBe(0);
  expect(txn.aws.status).toBe("UPDATE_ROLLBACK_COMPLETE");
  expect(txn.aws.resources.ServiceDefinition).toBe(definitions.ServiceDefinition);
  expect(await readlink(txn.current)).toBe(previous);
  expect(await txn.evidenceFiles("terminal")).toContainEqual(expect.stringMatching(/"rolledBack": true/));
  txn.aws.control.rollback = undefined;
  const third = await txn.invoke("deploy");
  expect(third.result.ok, third.serialized).toBe(true);
  expect(phases(txn).slice(-4)).toEqual(["candidate", "connectivity", "migration", "activate"]);
  expect(txn.aws.desired).toBe(1);
  expect(txn.aws.resources.ServiceDefinition).not.toBe(definitions.ServiceDefinition);
});

test("a candidate update whose rollback fails stays indeterminate with its diagnostic", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  const previous = await readlink(txn.current);
  txn.aws.control.rollback = "candidate-failed";
  const second = await txn.invoke("deploy");
  expect(second.result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE", source: "aws" } });
  expect(second.result.error?.diagnostics?.slice(0, 2)).toEqual([
    { code: "AWS-STACK-STATUS", source: "aws", message: "UPDATE_ROLLBACK_FAILED" },
    { code: "AWS-STACK-EVENT", source: "aws", message: "UPDATE_ROLLBACK_FAILED" },
  ]);
  expect(second.result.error?.diagnostics).toEqual(expect.arrayContaining([
    { code: "AWS-STACK-UNPROVEN", source: "aws", message: "ServiceDefinition AWS::ECS::TaskDefinition UPDATE_ROLLBACK_FAILED" },
    { code: "AWS-STACK-UNPROVEN", source: "aws", message: "MigrationDefinition AWS::ECS::TaskDefinition UPDATE_FAILED" },
  ]));
  expect(second.serialized).not.toContain("Resource restoration failed");
  expect(await txn.evidenceFiles("terminal")).not.toContainEqual(expect.stringContaining("rolledBack"));
  expect(await readlink(txn.current)).toBe(previous);
});

test("a rollback still in progress at the deadline stays indeterminate with its diagnostic", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  const start = txn.aws.writes.length;
  txn.aws.control.rollback = "candidate-stuck";
  const second = await txn.invoke("deploy");
  expect(second.result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
  expect(second.result.error?.diagnostics).toEqual(expect.arrayContaining([
    { code: "AWS-STACK-STATUS", source: "aws", message: "UPDATE_ROLLBACK_IN_PROGRESS" },
    expect.objectContaining({ code: "AWS-STACK-UNPROVEN", message: "ServiceDefinition AWS::ECS::TaskDefinition UPDATE_FAILED" }),
  ]));
  expect(txn.aws.clock.now() - txn.aws.writes[start]!.time).toBeGreaterThanOrEqual(15 * 60_000);
});

test("a rolled-back status the request's own events contradict stays indeterminate and is never marked not landed", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  const committed = txn.aws.resources.ServiceDefinition;
  let previousTemplate: string | undefined;
  txn.aws.control.readback = async (action, _request, original) => {
    const answer = await original();
    if (action === "GetTemplate" && typeof answer.TemplateBody === "string") previousTemplate ??= String(answer.TemplateBody);
    if (txn.aws.writes.at(-1)?.phase !== "candidate") return answer;
    // Stale reads after the candidate committed: the previous status and template snapshot.
    if (action === "DescribeStacks") {
      return { ...answer, Stacks: (answer.Stacks as AwsData[]).map((stack) => ({ ...stack, StackStatus: "UPDATE_ROLLBACK_COMPLETE" })) };
    }
    return action === "GetTemplate" ? { ...answer, TemplateBody: previousTemplate } : answer;
  };
  const second = await txn.invoke("deploy");
  expect(second.result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE", source: "aws" } });
  expect(second.result.error?.diagnostics).toEqual(expect.arrayContaining([
    { code: "AWS-STACK-STATUS", source: "aws", message: "UPDATE_ROLLBACK_COMPLETE" },
    { code: "AWS-STACK-EVENT", source: "aws", message: "UPDATE_COMPLETE" },
  ]));
  expect(await txn.evidenceFiles("terminal")).not.toContainEqual(expect.stringMatching(/"rolledBack": true/));
  expect(txn.aws.status).toBe("UPDATE_COMPLETE");
  expect(txn.aws.resources.ServiceDefinition).not.toBe(committed);
  // The next deploy proves the committed candidate from reads and finishes it; nothing is resent.
  txn.aws.control.readback = undefined;
  const start = txn.aws.writes.length;
  const third = await txn.invoke("deploy");
  expect(third.result.ok, third.serialized).toBe(true);
  expect(phases(txn).slice(start).at(-1)).toBe("activate");
});

test("a rolled-back status without any event for the request's token is not a rollback of that request", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  txn.aws.control.rollback = "candidate";
  txn.aws.control.readback = async (action, _request, original) =>
    action === "DescribeStackEvents" && txn.aws.writes.at(-1)?.phase === "candidate" ? { StackEvents: [] } : original();
  const second = await txn.invoke("deploy");
  expect(second.result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE", source: "aws", diagnostics: [
    { code: "AWS-STACK-STATUS", source: "aws", message: "UPDATE_ROLLBACK_COMPLETE" },
  ] } });
  expect(await txn.evidenceFiles("terminal")).not.toContainEqual(expect.stringMatching(/"rolledBack": true/));
});

test("a rolled-back update whose service points at the unrecorded revision is drift, not a definite rollback", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  txn.aws.control.rollback = "candidate";
  txn.aws.control.readback = async (action, _request, original) => {
    const answer = await original();
    if (action !== "DescribeServices" || txn.aws.writes.at(-1)?.phase !== "candidate") return answer;
    return { ...answer, services: (answer.services as AwsData[]).map((service) => ({
      ...service, taskDefinition: `${service.taskDefinition.slice(0, -2)}:2`,
    })) };
  };
  const second = await txn.invoke("deploy");
  expect(second.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_DRIFT" } });
  expect(await txn.evidenceFiles("terminal")).not.toContainEqual(expect.stringMatching(/"rolledBack": true/));
});

test("an activation CloudFormation rolls back answers its own definite code and the next deploy completes", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  const previous = await readlink(txn.current);
  txn.aws.control.rollback = "activate";
  const second = await txn.invoke("deploy");
  expect(second.result).toMatchObject({ ok: false, error: {
    code: "EVE_AWS_UPDATE_ROLLED_BACK", message: "CloudFormation rolled back the activation. The new revision stays at desired 0 and is not serving.",
    diagnostics: [{ code: "AWS-STACK-ROLLED-BACK", source: "aws", message: "Service AWS::ECS::Service UPDATE_FAILED" }],
  } });
  expect(txn.aws.desired).toBe(0);
  expect(await readlink(txn.current)).toBe(previous);
  txn.aws.control.rollback = undefined;
  await txn.aws.clock.sleep(34_000);
  const third = await txn.invoke("deploy");
  expect(third.result.ok, third.serialized).toBe(true);
  expect(txn.aws.desired).toBe(1);
});

test("the request's events are read only back to the operation before it, however many older pages the stack has", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  txn.aws.control.rollback = "candidate";
  const stackId = txn.aws.stackId;
  let pages: AwsData[] | undefined;
  txn.aws.control.readback = async (action, request, original) => {
    if (action !== "DescribeStackEvents" || txn.aws.writes.at(-1)?.phase !== "candidate") return original();
    if (pages === undefined) {
      if (request.NextToken !== undefined) return original();
      const first = (await original()).StackEvents as AwsData[];
      const rest = (await txn.aws.api.read("DescribeStackEvents", { StackName: stackId, NextToken: "more-events" })).StackEvents as AwsData[];
      // 120 older operations' stack events follow this request's own, one event per page.
      pages = [...first, ...rest, ...Array.from({ length: 120 }, (_, index) => ({
        StackId: stackId, ClientRequestToken: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        ResourceType: "AWS::CloudFormation::Stack", PhysicalResourceId: stackId, LogicalResourceId: "eden", ResourceStatus: "UPDATE_COMPLETE",
      }))];
    }
    const index = Number(request.NextToken ?? 0);
    return { StackEvents: [pages![index]!], ...(index + 1 < pages!.length ? { NextToken: String(index + 1) } : {}) };
  };
  const second = await txn.invoke("deploy");
  expect(second.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_UPDATE_ROLLED_BACK" } });
  expect(await txn.evidenceFiles("terminal")).toContainEqual(expect.stringMatching(/"rolledBack": true/));
});

test("a stack policy with any member Eden does not render is drift before any write, for deploy and destroy", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  const start = txn.aws.writes.length;
  txn.aws.control.readback = async (action, _request, original) => {
    const answer = await original();
    if (action !== "GetStackPolicy" || typeof answer.StackPolicyBody !== "string") return answer;
    const policy = JSON.parse(answer.StackPolicyBody) as { Statement: Record<string, unknown>[] };
    policy.Statement[1]!.Condition = { StringEquals: { ResourceType: ["AWS::S3::Bucket"] } };
    return { ...answer, StackPolicyBody: JSON.stringify(policy) };
  };
  expect(await txn.invoke("deploy")).toMatchObject({ result: { ok: false, error: { code: "EVE_AWS_DRIFT" } } });
  expect(await txn.invoke("destroy")).toMatchObject({ result: { ok: false, error: { code: "EVE_AWS_DRIFT" } } });
  expect(txn.aws.writes).toHaveLength(start);
});

test("a stack created with rollback disabled refuses the replacement update the way CloudFormation does", async () => {
  const txn = await transaction();
  txn.aws.control.mutation = async (_phase, action, request) => {
    if (action === "CreateStack") request.DisableRollback = true;
  };
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  const second = await txn.invoke("deploy");
  expect(second.result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE", source: "aws" } });
  expect(second.result.error?.diagnostics?.[0]).toEqual({ code: "AWS-STACK-STATUS", source: "aws", message: "UPDATE_FAILED" });
  expect(second.result.error?.diagnostics).toEqual(expect.arrayContaining([
    { code: "AWS-STACK-UNPROVEN", source: "aws", message: "ServiceDefinition AWS::ECS::TaskDefinition UPDATE_FAILED" },
  ]));
  expect(txn.aws.writes.find(({ action }) => action === "CreateStack")?.request).not.toHaveProperty("DisableRollback");
  expect(txn.aws.status).toBe("UPDATE_FAILED");
});

test.each(["current-changed", "promotion-exists"] as const)("refuses to publish a deployment when %s", async (mode) => {
  const txn = await transaction();
  const first = await txn.invoke("deploy");
  expect(first.result.ok, first.serialized).toBe(true);
  const previous = await readlink(txn.current);
  txn.cname.mockImplementationOnce(async () => {
    if (mode === "current-changed") await unlink(txn.current);
    else {
      const dir = join(txn.state, "generations");
      const [newGeneration] = (await readdir(dir)).filter((name) => `generations/${name}` !== previous);
      await writeFile(join(dir, newGeneration!, "promotion.json"), '{"owner":"existing"}\n', { flag: "wx" });
    }
    return [];
  });
  const replacement = await txn.invoke("deploy");
  expect(replacement.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_OWNERSHIP_UNPROVEN" } });
  expect(replacement.result).not.toHaveProperty("deployment");
  expect(phases(txn).filter((phase) => phase === "activate")).toHaveLength(2);
  expect(await currentPointer(txn.current)).toBe(mode === "current-changed" ? null : previous);
  if (mode === "promotion-exists") expect(await txn.evidenceFiles("terminal")).toContain('{"owner":"existing"}\n');
});

test("does not treat a disappeared predecessor as stopped", async () => {
  const txn = await transaction();
  const first = await txn.invoke("deploy");
  expect(first.result.ok, first.serialized).toBe(true);
  const { taskArn } = (first.result as { deployment: AwsDeployment }).deployment;
  const previous = await readlink(txn.current);
  const start = txn.aws.writes.length;
  txn.aws.control.drainDelay = 1000;
  txn.aws.control.lose.add("quiesce");
  txn.aws.control.readback = async (action, _request, original) => {
    const answer = await original();
    if (txn.aws.desired !== 0 || txn.aws.writes.length === start) return answer;
    if (action === "ListTasks") return { ...answer, taskArns: (answer.taskArns as string[]).filter((arn) => arn !== taskArn) };
    if (action === "DescribeTasks" && (answer.tasks as AwsData[]).some((task) => task.taskArn === taskArn)) {
      return { tasks: (answer.tasks as AwsData[]).filter((task) => task.taskArn !== taskArn), failures: [{ arn: taskArn, reason: "MISSING" }] };
    }
    return answer;
  };
  const second = await txn.invoke("deploy");
  expect(second.result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE",
    message: expect.stringContaining("UpdateStack got no AWS answer and may still land; the reads did not prove its outcome: EVE_AWS_OWNERSHIP_UNPROVEN:") } });
  expect(phases(txn).slice(start)).toEqual(["quiesce"]);
  expect(txn.aws.desired).toBe(0);
  expect(await readlink(txn.current)).toBe(previous);
});

test("a failed exact migration stays at zero and never restarts the old release", async () => {
  const txn = await transaction();
  const first = await txn.invoke("deploy");
  expect(first.result.ok, first.serialized).toBe(true);
  const previous = await readlink(txn.current);
  const start = txn.aws.writes.length;
  txn.aws.control.failMigration = 75;
  txn.aws.control.lose.add("migration");
  const second = await txn.invoke("deploy");
  expect(second.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_FENCE_REFUSED" } });
  expect(second.result).not.toHaveProperty("deployment");
  expect(phases(txn).slice(start).at(-1)).toBe("migration");
  expect(phases(txn).slice(start)).not.toContain("activate");
  expect(txn.aws.desired).toBe(0);
  expect(await readlink(txn.current)).toBe(previous);
  const end = txn.aws.writes.length;
  txn.aws.control.failMigration = 0;
  await txn.aws.clock.sleep(34_000);
  const recovered = await txn.invoke("deploy");
  expect(recovered.result.ok, recovered.serialized).toBe(true);
  const forwarded = txn.aws.writes.slice(end);
  expect(forwarded[0]?.phase).toBe("quiesce");
  expect(forwarded.slice(-4).map(({ phase }) => phase)).toEqual(["candidate", "connectivity", "migration", "activate"]);
  expect((recovered.result as { deployment: AwsDeployment }).deployment.taskDefinitionArn)
    .not.toBe((first.result as { deployment: AwsDeployment }).deployment.taskDefinitionArn);
  expect(new Set(txn.aws.writes.filter(({ phase }) => phase === "migration").map(({ request }) => request.clientToken)).size).toBe(3);
  expect(await readlink(txn.current)).not.toBe(previous);
});

test("deploys while the load balancer's second node interface appears and attaches after CREATE_COMPLETE", async () => {
  const txn = await transaction();
  const seen: string[] = [];
  txn.aws.control.albEniSettle = () => {
    const next = seen.length === 0 ? "missing" : seen.length === 1 ? "available" : "attached";
    seen.push(next);
    return next as "missing" | "available" | "attached";
  };
  const first = await txn.invoke("deploy");
  expect(first.result.ok, first.serialized).toBe(true);
  expect(seen.slice(0, 3)).toEqual(["missing", "available", "attached"]);
  expect(txn.aws.fixtureErrors).toEqual([]);
  const stackReads = txn.aws.reads.filter(({ action }) => action === "DescribeNetworkInterfaces").length;
  expect(stackReads).toBeGreaterThanOrEqual(3);
});

test("a load balancer whose node interfaces never attach still ends with the stable code after the deadline", async () => {
  const txn = await transaction();
  txn.aws.control.albEniSettle = () => "missing";
  const first = await txn.invoke("deploy");
  expect(first.result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
  expect(phases(txn)).not.toContain("candidate");
});

test.each([
  ["attached to a foreign owner while another node interface covers its subnet", { Attachment: { InstanceOwnerId: "amazon-eks", Status: "attached" }, Status: "in-use" }],
  ["attached but not in use", { Attachment: { InstanceOwnerId: "amazon-elb", Status: "attached" }, Status: "attaching" }],
  ["in use with no attachment", { Attachment: undefined }],
  ["outside the configured subnets", { SubnetId: "subnet-99998888" }],
])("a load balancer node interface that is %s refuses at once", async (_case, patch) => {
  const txn = await transaction();
  txn.aws.control.readback = async (action, _request, original) => {
    const reply = await original();
    if (action !== "DescribeNetworkInterfaces") return reply;
    const rows = (reply as { NetworkInterfaces: AwsData[] }).NetworkInterfaces;
    const alb = rows.filter((eni) => typeof eni.Description === "string" && eni.Description.startsWith("ELB "));
    return { NetworkInterfaces: rows.map((eni) => eni === alb[0] ? { ...eni, ...patch } : eni) };
  };
  const result = await txn.invoke("deploy");
  expect(result.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_DRIFT" } });
  expect(phases(txn)).not.toContain("candidate");
});

test("a pending node interface is not skipped while attached ones already cover every subnet", async () => {
  const txn = await transaction();
  txn.aws.control.readback = async (action, _request, original) => {
    const reply = await original();
    if (action !== "DescribeNetworkInterfaces") return reply;
    const rows = (reply as { NetworkInterfaces: AwsData[] }).NetworkInterfaces;
    const alb = rows.find((eni) => typeof eni.Description === "string" && eni.Description.startsWith("ELB "))!;
    return { NetworkInterfaces: [...rows, { ...alb, NetworkInterfaceId: "eni-dddd3333", PrivateIpAddress: "10.0.3.7",
      Status: "available", Attachment: undefined }] };
  };
  const result = await txn.invoke("deploy");
  expect(result.result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
  expect(phases(txn)).not.toContain("candidate");
});

test("a load balancer node interface that is wrong refuses at once rather than after the deadline", async () => {
  const txn = await transaction();
  txn.aws.control.readback = async (action, _request, original) => {
    const reply = await original();
    if (action !== "DescribeNetworkInterfaces") return reply;
    const rows = (reply as { NetworkInterfaces: AwsData[] }).NetworkInterfaces;
    return { NetworkInterfaces: rows.map((eni) => typeof eni.Description === "string" && eni.Description.startsWith("ELB ")
      ? { ...eni, RequesterId: "amazon-eks" } : eni) };
  };
  const first = await txn.invoke("deploy");
  expect(first.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_DRIFT" } });
});

test.each(["stale-nonce", "foreign-reference", "changed-policy"] as const)("refuses a recorded deployment with %s before quiescing", async (mode) => {
  const txn = await transaction();
  const first = await txn.invoke("deploy");
  expect(first.result.ok, first.serialized).toBe(true);
  const start = txn.aws.writes.length;
  txn.aws.control.readback = async (action, _request, original) => {
    if (mode === "foreign-reference" && action === "DescribeSecurityGroupReferences") {
      return { SecurityGroupReferenceSet: [{ GroupId: txn.aws.resources.TaskSecurityGroup, ReferencingVpcId: "vpc-99999999" }] };
    }
    if (mode === "changed-policy" && action === "GetStackPolicy") return { StackPolicyBody: "{}" };
    const reply = await original();
    if (mode === "stale-nonce" && action === "DescribeStacks") {
      const [stack] = reply.Stacks as Record<string, unknown>[];
      return { Stacks: [{ ...stack, Parameters: [{ ParameterKey: "OperationNonce", ParameterValue: "99999999-9999-4999-8999-999999999999" },
        { ParameterKey: "DesiredCount", ParameterValue: "1" }] }] };
    }
    return reply;
  };
  const result = await txn.invoke("deploy");
  expect(result.result).toMatchObject({ ok: false, error: { code: mode === "stale-nonce" ? "EVE_DEPLOY_BUSY" : "EVE_AWS_DRIFT" } });
  expect(txn.aws.writes).toHaveLength(start);
  expect(txn.aws.desired).toBe(1);
});
