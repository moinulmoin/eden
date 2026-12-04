import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

import { awsProjectId, awsResourceNames } from "../src/eve-aws-contract.js";
import {
  acquireAwsTargetLock, awsLayout, openAwsJournal, readAwsCurrent, releaseAwsTargetLock, type AwsIntent, type AwsPhaseReceipt, type AwsPromotion,
} from "../src/eve-aws-state.js";

const operationNonce = "22222222-2222-4222-8222-222222222222";
const generationId = "aws-33333333-3333-4333-8333-333333333333";
const token = "44444444-4444-4444-8444-444444444444";
const hostname = "eve.example.test";
const value = "fixture-value-that-must-not-persist";
const sha = "a".repeat(64);
const digest = `sha256:${sha}`;

function fixture(projectRoot: string) {
  const selector = { projectRoot, environment: "preview" as const, name: "example" };
  const instance = "11111111-1111-4111-8111-111111111111";
  const names = awsResourceNames({ ...selector, instance });
  const stackId = `arn:aws:cloudformation:us-east-1:123456789012:stack/${names.stack}/${token}`;
  const layout = awsLayout(selector);
  const intent: AwsIntent = {
    projectId: awsProjectId(projectRoot), instance,
    environment: selector.environment, name: selector.name,
    schemaVersion: 1, target: "aws", generationId, priorGenerationId: null, operationNonce,
    scope: { account: "123456789012", region: "us-east-1", cfnRoleArn: null },
    network: {
      hostname, vpc: "vpc-11223344", subnets: ["subnet-11223344", "subnet-55667788"],
      certificateArn: "arn:aws:acm:us-east-1:123456789012:certificate/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    },
    stackId: null, stackName: names.stack, templateDigest: sha, operation: "deploy",
    candidate: { imageId: digest, sourceDigest: sha, outputDigest: sha },
    databaseFingerprint: sha, secretVersion: token, secretKeys: ["WORKFLOW_POSTGRES_URL"],
  };
  const receipt: AwsPhaseReceipt = {
    sequence: 1, requestToken: token, phase: "foundation", action: "CreateStack",
    fields: { templateDigest: sha, desiredCount: 0 },
  };
  const resources = [
    { logicalId: "FileSystem", kind: "AWS::EFS::FileSystem", id: "fs-11223344" },
    { logicalId: "TaskRole", kind: "AWS::IAM::Role", id: names.taskRole, birth: { roleId: "AROA11112222333344445" } },
    { logicalId: "TaskMountPolicy", kind: "AWS::IAM::RolePolicy", id: `eden-sessions|${names.taskRole}`, parentId: names.taskRole },
  ] as const;
  const promotion: AwsPromotion = {
    deployment: {
      status: "deployed", origin: `https://${hostname}`, stackId, imageDigest: digest,
      dns: { status: "pending", record: { name: hostname, type: "CNAME", value: "eden-000.us-east-1.elb.amazonaws.com" } },
      taskDefinitionArn: `arn:aws:ecs:us-east-1:123456789012:task-definition/${names.serviceFamily}:1`,
      taskArn: `arn:aws:ecs:us-east-1:123456789012:task/${names.cluster}/${"1".repeat(32)}`,
    },
    templateDigest: sha, secretArn: `arn:aws:secretsmanager:us-east-1:123456789012:secret:${names.secret}-abc123`,
    imageTag: generationId, eniId: "eni-11223344", resources,
  };
  return { layout, intent, receipt, stackId, promotion };
}

test("writes only private AWS evidence and clears only the pointer named by a verified destroy", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-aws-state-")));
  try {
    const { layout, intent, receipt, stackId, promotion } = fixture(root);
    const dockerCurrent = join(root, ".eden/eve-deploy/providers/docker/targets/preview-example/CURRENT");
    const cfCurrent = join(root, ".eden/eve-deploy/targets/preview-example/CURRENT");
    for (const path of [dockerCurrent, cfCurrent]) {
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, "not AWS\n");
    }
    const lock = await acquireAwsTargetLock(layout, "deploy", operationNonce);
    expect(lock.path).toBe(join(root, ".eden/eve-deploy/providers/aws/locks/preview-example.lock"));
    await expect(acquireAwsTargetLock(layout, "deploy", operationNonce)).rejects.toMatchObject({ code: "EVE_DEPLOY_BUSY" });
    const journal = await openAwsJournal(layout, { ...intent, runtimeValues: { WORKFLOW_POSTGRES_URL: value } } as AwsIntent, "start");
    const intentPath = join(journal.root, "intent.json");
    expect(journal.root).toBe(join(root, `.eden/eve-deploy/providers/aws/targets/preview-example/generations/${generationId}`));
    const stored = await readFile(intentPath, "utf8");
    expect(stored).not.toContain(value);
    expect(JSON.parse(stored)).toMatchObject({ target: "aws", generationId, operationNonce, secretKeys: ["WORKFLOW_POSTGRES_URL"] });
    if (process.platform !== "win32") expect((await lstat(intentPath)).mode & 0o777).toBe(0o600);
    await expect(journal.writeReceipt("result", { ...receipt, fields: { stackId } })).rejects.toMatchObject({ code: "EVE_AWS_OWNERSHIP_UNPROVEN" });
    await expect(journal.writeReceipt("request", { ...receipt, requestToken: operationNonce })).rejects.toMatchObject({ code: "EVE_AWS_OWNERSHIP_UNPROVEN" });
    await journal.writeReceipt("request", receipt);
    await expect(journal.writeReceipt("request", { ...receipt, fields: { stackId } })).rejects.toMatchObject({ code: "EVE_AWS_OWNERSHIP_UNPROVEN" });
    await expect(journal.writeReceipt("result", { ...receipt, requestToken: "88888888-8888-4888-8888-888888888888", fields: { stackId } })).rejects.toMatchObject({ code: "EVE_AWS_OWNERSHIP_UNPROVEN" });
    const resumed = await openAwsJournal(layout, intent, "recover");
    const fields = { ...receipt.fields, stackId, response: { SecretString: value } };
    await resumed.writeReceipt("result", { ...receipt, fields });
    const observed = await readFile(join(journal.root, "receipts/0001-foundation-result.json"), "utf8");
    expect(JSON.parse(observed)).toMatchObject({ requestToken: token, phase: "foundation", fields: { stackId } });
    expect(observed).not.toContain(value);
    const pointerPath = await resumed.promote(promotion, undefined);
    expect(await readlink(pointerPath)).toBe(`generations/${generationId}`);
    const current = await readAwsCurrent(layout);
    expect(current?.generationId).toBe(generationId);
    const destroy = await openAwsJournal(layout, {
      ...intent, stackId, operation: "destroy", generationId: "aws-55555555-5555-4555-8555-555555555555",
      priorGenerationId: generationId,
    }, "start");
    const tombstone = { deleted: promotion.resources.slice(1), retained: promotion.resources.slice(0, 1) };
    await expect(destroy.tombstone(tombstone, "stale")).rejects.toMatchObject({ code: "EVE_AWS_OWNERSHIP_UNPROVEN" });
    expect(await readAwsCurrent(layout)).toEqual(current);
    await destroy.tombstone(tombstone, current?.pointer);
    expect(await readAwsCurrent(layout)).toBeUndefined();
    expect(JSON.parse(await readFile(join(destroy.root, "tombstone.json"), "utf8"))).toMatchObject(tombstone);
    expect(await readFile(dockerCurrent, "utf8")).toBe("not AWS\n");
    expect(await readFile(cfCurrent, "utf8")).toBe("not AWS\n");
    expect(await releaseAwsTargetLock(layout, lock)).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("AWS evidence refuses linked ancestors, receipt directories, and forged CURRENT", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-aws-state-links-")));
  try {
    const { layout, intent, receipt } = fixture(root);
    await mkdir(join(root, "foreign"));
    await symlink(join(root, "foreign"), join(root, ".eden"));
    await expect(openAwsJournal(layout, intent, "start")).rejects.toMatchObject({ code: "EVE_AWS_OWNERSHIP_UNPROVEN" });
    await rm(join(root, ".eden"));
    const journal = await openAwsJournal(layout, intent, "start");
    const receipts = join(journal.root, "receipts");
    await rm(receipts, { recursive: true });
    await symlink(join(root, "foreign"), receipts);
    await expect(journal.writeReceipt("request", receipt)).rejects.toMatchObject({ code: "EVE_AWS_OWNERSHIP_UNPROVEN" });
    const current = join(layout.targetRoot, "CURRENT");
    await symlink(journal.root, current);
    await expect(readAwsCurrent(layout)).rejects.toMatchObject({ code: "EVE_AWS_OWNERSHIP_UNPROVEN" });
    expect(await lstat(join(root, "foreign")).then((info) => info.isDirectory())).toBe(true);
    await expect(lstat(join(root, "foreign", "0001-foundation-request.json"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
