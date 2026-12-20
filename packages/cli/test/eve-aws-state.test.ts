import { spawnSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

import { awsProjectId, awsResourceNames } from "../src/eve-aws-contract.js";
import {
  acquireAwsTargetLock, awsLayout, openAwsJournal, readAwsCurrent, readAwsHistory, releaseAwsTargetLock,
  type AwsIntent, type AwsPhaseReceipt, type AwsPromotion,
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

// The CLI pins the instance before the first intent; the journal's history proof requires that pinned birth record.
async function pinBirth(root: string, intent: AwsIntent): Promise<void> {
  const targetRoot = join(root, ".eden/eve-deploy/providers/aws/targets/preview-example");
  await mkdir(targetRoot, { recursive: true });
  await writeFile(join(targetRoot, "birth-initial.json"), `${JSON.stringify({
    schemaVersion: 1, target: "aws", priorDestroy: null,
    identity: { projectId: intent.projectId, environment: intent.environment, name: intent.name, instance: intent.instance },
  }, null, 2)}\n`);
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

test("a size-limited journal write never leaves a torn receipt, and the retry publishes in full", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-aws-state-efbig-")));
  try {
    // Like the audit's file-size-limited write: the child runs the shipped journal with a file size limit the
    // receipt exceeds. Whatever it leaves, the final receipt path is either absent or the complete JSON, and the
    // retry publishes it in full rather than failing EEXIST on a torn file.
    const dist = (name: string) => JSON.stringify(join(import.meta.dirname, `../dist/${name}`).replaceAll("\\", "/"));
    const script = join(root, "child.mjs");
    await writeFile(script, `
import { awsLayout, openAwsJournal } from ${dist("eve-aws-state.js")};
import { awsProjectId, awsResourceNames } from ${dist("eve-aws-contract.js")};
const [projectRoot, mode] = process.argv.slice(2);
const instance = "11111111-1111-4111-8111-111111111111";
const names = awsResourceNames({ projectRoot, environment: "preview", name: "example", instance });
const sha = "a".repeat(64);
const token = "44444444-4444-4444-8444-444444444444";
const layout = awsLayout({ projectRoot, environment: "preview", name: "example" });
const intent = {
  projectId: awsProjectId(projectRoot), instance, environment: "preview", name: "example",
  schemaVersion: 1, target: "aws", generationId: "aws-33333333-3333-4333-8333-333333333333",
  priorGenerationId: null, operationNonce: "22222222-2222-4222-8222-222222222222",
  scope: { account: "123456789012", region: "us-east-1", cfnRoleArn: null },
  network: { hostname: "eve.example.test", vpc: "vpc-11223344", subnets: ["subnet-11223344", "subnet-55667788"],
    certificateArn: "arn:aws:acm:us-east-1:123456789012:certificate/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
  stackId: null, stackName: names.stack, templateDigest: sha, operation: "deploy",
  candidate: { imageId: "sha256:" + sha, sourceDigest: sha, outputDigest: sha },
  databaseFingerprint: sha, secretVersion: token, secretKeys: ["WORKFLOW_POSTGRES_URL"],
};
const journal = await openAwsJournal(layout, intent, mode);
const arns = Array.from({ length: 40 }, (_, index) =>
  "arn:aws:ecs:us-east-1:123456789012:task/" + names.cluster + "/" + String(index + 1).padStart(32, "0"));
await journal.writeReceipt("request", {
  sequence: 1, requestToken: token, phase: "quiesce", action: "UpdateStack",
  fields: { stackId: "arn:aws:cloudformation:us-east-1:123456789012:stack/" + names.stack + "/" + token,
    templateDigest: sha, desiredCount: 0, predecessorTaskArns: arns },
});
console.log("child done");
`);
    // The first run writes under the limit, like the audit's file-size-limited write; the retry runs after the
    // operator fixed the environment, so it is not limited.
    const run = (mode: "start" | "recover") => mode === "recover"
      ? spawnSync(process.execPath, [script, root, mode], { encoding: "utf8" })
      : spawnSync("sh", ["-c", `ulimit -f 4; exec "$@"`, "sh", process.execPath, script, root, mode], { encoding: "utf8" });
    const receiptPath = join(root,
      ".eden/eve-deploy/providers/aws/targets/preview-example/generations/aws-33333333-3333-4333-8333-333333333333/receipts/0001-quiesce-request.json");
    const first = run("start");
    expect(first.stderr).not.toContain("Cannot find module");
    const torn = await readFile(receiptPath, "utf8").catch(() => undefined);
    expect(torn === undefined || torn.endsWith("}\n"), `the receipt is absent or complete: ${torn?.length}`).toBe(true);
    const retry = run("recover");
    expect(retry.stdout, retry.stderr).toContain("child done");
    const published = await readFile(receiptPath, "utf8");
    expect(JSON.parse(published)).toMatchObject({ phase: "quiesce", action: "UpdateStack", sequence: 1 });
    expect(published.length).toBeGreaterThan(4096);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a staged file an interrupted write left in the journal is not evidence and never blocks the next command", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-aws-state-staged-")));
  try {
    const { layout, intent, receipt, stackId } = fixture(root);
    await pinBirth(root, intent);
    const journal = await openAwsJournal(layout, intent, "start");
    await journal.writeReceipt("request", receipt);
    // What an interrupted atomic publish leaves: a dotfile of partial content in the receipts directory. It is not a
    // receipt; the journal reads past it and the mutation's response and result still publish.
    await writeFile(join(journal.root, "receipts/.eden-write-88888888-8888-4888-8888-888888888888.tmp"), "{\n  \"schemaVersion\": 1,");
    const history = await readAwsHistory(layout);
    expect(history.generations).toHaveLength(1);
    expect(history.generations[0]?.pending?.phase).toBe("foundation");
    const recovered = await openAwsJournal(layout, intent, "recover");
    await recovered.writeResponse(receipt, { kind: "acknowledged" });
    expect(JSON.parse(await readFile(join(journal.root, "receipts/0001-foundation-response.json"), "utf8")))
      .toMatchObject({ response: { kind: "acknowledged" } });
    await recovered.writeReceipt("result", { ...receipt, fields: { ...receipt.fields, stackId } });
    expect((await readAwsHistory(layout)).generations[0]?.receipts).toHaveLength(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a receipt write that fails before publishing changes nothing the journal proves", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-aws-state-chmod-")));
  try {
    const { layout, intent, receipt, stackId } = fixture(root);
    await pinBirth(root, intent);
    const journal = await openAwsJournal(layout, intent, "start");
    if (process.platform === "win32") return;
    await chmod(join(journal.root, "receipts"), 0o500);
    try {
      await expect(journal.writeReceipt("request", receipt)).rejects.toMatchObject({ code: "EVE_AWS_OWNERSHIP_UNPROVEN" });
    } finally {
      await chmod(join(journal.root, "receipts"), 0o700);
    }
    expect(await readdir(join(journal.root, "receipts"))).toEqual([]);
    const recovered = await openAwsJournal(layout, intent, "recover");
    await recovered.writeReceipt("request", receipt);
    await recovered.writeReceipt("result", { ...receipt, fields: { ...receipt.fields, stackId } });
    const history = await readAwsHistory(layout);
    expect(history.generations[0]?.receipts).toHaveLength(1);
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
