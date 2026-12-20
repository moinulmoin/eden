import { readdir, readFile, readlink, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { DescribeSubnetsCommand, EC2Client } from "@aws-sdk/client-ec2";
import { afterEach, expect, test, vi } from "vitest";

import { EVE_AWS_ENTRY_SOURCE } from "../dist/eve-aws-entry.js";
import { type AwsData, AwsRequestFailure } from "../src/eve-aws-api.js";
import { type AwsDeployment, awsFailure } from "../src/eve-aws-contract.js";
import { canary, currentPointer, imageId, phases, prepareAwsRuntime, transaction, transactionConfig, transactionWithLostReplies } from "./fixtures/aws-cli.js";

// A local file-system failure while CURRENT is re-pointed at a promotion: the rename itself, or the check after it.
let pointerFault: "rename" | "realpath" | undefined;
let pointerArmed = false;
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  const denied = () => Object.assign(new Error("permission denied"), { code: "EACCES" });
  return {
    ...fs,
    async rename(...args: Parameters<typeof fs.rename>) {
      const promoting = String(args[1]).endsWith("/targets/preview-fixture/CURRENT");
      if (promoting && pointerFault === "rename") { pointerFault = undefined; throw denied(); }
      await fs.rename(...args);
      if (promoting && pointerFault === "realpath") { pointerFault = undefined; pointerArmed = true; }
    },
    async realpath(...args: Parameters<typeof fs.realpath>) {
      if (pointerArmed && basename(String(args[0])) === "CURRENT") { pointerArmed = false; throw denied(); }
      return fs.realpath(...args);
    },
  };
});

afterEach(() => {
  pointerFault = undefined;
  pointerArmed = false;
});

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
  // The migration job ran the World schema setup, so deploy never claims the database was left as it was.
  expect((first.result as { retained: { id: string; reason: string }[] }).retained.filter(({ id }) => id.startsWith("postgres:")))
    .toEqual([{ id: "postgres:external", reason: "Deploy ran the World schema setup on the external PostgreSQL database. Eden does not delete it." }]);
  expect(healthy.mock.calls).toEqual([[aws.alb, transactionConfig.hostname], [aws.alb, transactionConfig.hostname]]);
  expect(cname).toHaveBeenCalledWith(transactionConfig.hostname);
  expect(phases(txn)).toEqual(["create", "InitiateLayerUpload", "UploadLayerPart", "CompleteLayerUpload",
    "InitiateLayerUpload", "UploadLayerPart", "CompleteLayerUpload", "PutImage", "PutSecretValue", "candidate", "connectivity", "migration", "activate"]);
  expect(aws.writes.filter(({ action }) => action === "RunTask").map(({ request }) => request.taskDefinition))
    .toEqual([aws.resources.ConnectivityDefinition, aws.resources.MigrationDefinition]);
  const responses = (await txn.evidenceFiles("receipts", (path) => path.endsWith("-response.json")))
    .map((text) => JSON.parse(text) as { response: { kind: string }; action: string });
  expect(responses.map(({ response, action }) => [action, response.kind])).toEqual(aws.writes.map(({ phase, action }) =>
    [action, aws.control.lose.has(phase) ? "unknown" : "acknowledged"]));
});

test("a rollback proved before the create's deadline still answers EVE_AWS_CREATE_ROLLED_BACK when its delete ends after it", async () => {
  const txn = await transaction();
  txn.aws.control.rollback = "create";
  txn.aws.control.mutation = async (_phase, action) => {
    if (action === "DeleteStack") await txn.aws.clock.sleep(15 * 60_000);
  };
  const first = await txn.invoke("deploy");
  expect(first.result, first.serialized).toMatchObject({ ok: false, error: { code: "EVE_AWS_CREATE_ROLLED_BACK" } });
  expect(first.result.error!.diagnostics.map(({ code }) => code)).toEqual(["AWS-STACK-ROLLED-BACK", "AWS-RETAINED", "AWS-RETAINED"]);
  expect(phases(txn)).toEqual(["create", "DeleteStack"]);
});

test("a first create CloudFormation rolls back is deleted under the ownership proof and deploys fresh next", async () => {
  const txn = await transaction();
  txn.aws.control.rollback = "create";
  const first = await txn.invoke("deploy");
  expect(first.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_CREATE_ROLLED_BACK", source: "aws" } });
  const { diagnostics } = first.result.error!;
  expect(diagnostics).toHaveLength(3);
  expect(diagnostics[0]).toEqual({ code: "AWS-STACK-ROLLED-BACK", source: "aws", message: "Service AWS::ECS::Service CREATE_FAILED" });
  // The members the rollback skipped deleting are named from the stack's own inventory.
  expect(diagnostics.slice(1).map(({ code }) => code)).toEqual(["AWS-RETAINED", "AWS-RETAINED"]);
  expect(diagnostics[1]?.message).toMatch(/^FileSystem AWS::EFS::FileSystem fs-[a-f0-9]+$/u);
  expect(diagnostics[2]?.message).toMatch(/^LogGroup AWS::Logs::LogGroup \/eden\//u);
  expect(first.serialized).not.toContain("Resource creation cancelled");
  expect(first.result.error?.remediation).toContain("eden deploy --target aws");
  expect(phases(txn)).toEqual(["create", "DeleteStack"]);
  expect(txn.aws.writes[1]?.request).toMatchObject({ StackName: txn.aws.stackId });
  expect(txn.aws.status).toBe("DELETE_COMPLETE");
  await expect(readlink(txn.current)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await txn.evidenceFiles("terminal")).toContainEqual(expect.stringMatching(/"reason": "rolled-back-create"/));
  const rolledBack = txn.aws.stackId;
  txn.aws.control.rollback = undefined;
  // Destroy answers absent and lists what the rollback retained, storage included; the retained log group still holds
  // the next deploy's name until the operator removes it.
  expect(await txn.invoke("destroy")).toMatchObject({ result: { ok: true, status: "absent", retained: expect.arrayContaining([
    { id: diagnostics[1]?.message.split(" ").at(-1), reason: "Encrypted session storage was retained and can still incur charges.", createdAt: expect.any(String) },
    { id: diagnostics[2]?.message.split(" ").at(-1), reason: "The log group was retained.", createdAt: expect.any(String) },
  ]) } });
  expect(await txn.invoke("deploy")).toMatchObject({ result: { ok: false, error: { code: "EVE_AWS_OWNERSHIP_UNPROVEN" } } });
  txn.aws.forgetRetained();
  expect(await txn.invoke("destroy")).toMatchObject({ result: { ok: true, status: "absent", retained: expect.arrayContaining([
    { id: diagnostics[1]?.message.split(" ").at(-1), reason: "Encrypted session storage was retained and can still incur charges.", createdAt: expect.any(String) },
  ]) } });
  const second = await txn.invoke("deploy");
  expect(second.result.ok, second.serialized).toBe(true);
  expect(phases(txn).slice(2)[0]).toBe("create");
  expect(second.result).toMatchObject({ deployment: { stackId: expect.any(String) } });
  expect((second.result as { deployment: AwsDeployment }).deployment.stackId).not.toBe(rolledBack);
});

const storage = "Encrypted session storage was retained and can still incur charges.";
const retainedOf = (result: { error?: { diagnostics?: { code: string; message: string }[] } }) => {
  const { diagnostics } = result.error!;
  return { fileSystem: diagnostics[1]!.message.split(" ").at(-1)!, logGroup: diagnostics[2]!.message.split(" ").at(-1)! };
};
const retainedIds = (result: { retained?: { id: string; reason: string }[] }, reason: string) =>
  (result.retained ?? []).filter((item) => item.reason === reason).map(({ id }) => id).sort();

test("destroy lists the storage every rolled-back first create retained, by fresh reads", async () => {
  const txn = await transaction();
  txn.aws.control.rollback = "create";
  const first = await txn.invoke("deploy");
  expect(first.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_CREATE_ROLLED_BACK" } });
  const firstRetained = retainedOf(first.result);
  // The operator removed the first attempt's log group only; its file system still costs money.
  txn.aws.forgetRetained("log group");
  const second = await txn.invoke("deploy");
  expect(second.result, second.serialized).toMatchObject({ ok: false, error: { code: "EVE_AWS_CREATE_ROLLED_BACK" } });
  const secondRetained = retainedOf(second.result);
  expect(secondRetained.fileSystem).not.toBe(firstRetained.fileSystem);
  const destroyed = await txn.invoke("destroy");
  expect(destroyed.result, destroyed.serialized).toMatchObject({ ok: true, status: "absent", retained: expect.arrayContaining([
    { id: firstRetained.fileSystem, reason: storage, createdAt: expect.any(String) },
    { id: secondRetained.fileSystem, reason: storage, createdAt: expect.any(String) },
    { id: secondRetained.logGroup, reason: "The log group was retained.", createdAt: expect.any(String) },
  ]) });
  expect(retainedIds(destroyed.result, storage)).toEqual([firstRetained.fileSystem, secondRetained.fileSystem].sort());
  // The removed log group is not listed: what AWS still holds is what is named.
  expect(retainedIds(destroyed.result, "The log group was retained.")).toEqual([secondRetained.logGroup]);
});

test("destroy lists a later rolled-back first create's storage beside the tombstone's", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  const destroyed = await txn.invoke("destroy");
  expect(destroyed.result).toMatchObject({ ok: true, status: "destroyed" });
  const [tombstoneStorage] = retainedIds(destroyed.result, storage);
  expect(tombstoneStorage).toMatch(/^fs-/u);
  txn.aws.control.rollback = "create";
  const later = await txn.invoke("deploy");
  expect(later.result, later.serialized).toMatchObject({ ok: false, error: { code: "EVE_AWS_CREATE_ROLLED_BACK" } });
  const laterRetained = retainedOf(later.result);
  expect(laterRetained.fileSystem).not.toBe(tombstoneStorage);
  const absent = await txn.invoke("destroy");
  expect(absent.result, absent.serialized).toMatchObject({ ok: true, status: "absent", retained: expect.arrayContaining([
    { id: tombstoneStorage, reason: storage, createdAt: expect.any(String) },
    { id: laterRetained.fileSystem, reason: storage, createdAt: expect.any(String) },
    { id: laterRetained.logGroup, reason: "The log group was retained.", createdAt: expect.any(String) },
  ]) });
  expect(retainedIds(absent.result, storage)).toEqual([tombstoneStorage, laterRetained.fileSystem].sort());
});

test("destroy reads the retained storage natively instead of recalling the recorded inventory", async () => {
  const txn = await transaction();
  txn.aws.control.rollback = "create";
  // Like a recorded inventory that lost a row: the delete's ListStackResources never names the file system.
  txn.aws.control.readback = async (action, _request, original) => {
    if (action !== "ListStackResources") return original();
    const page = await original();
    return { ...page, StackResourceSummaries: (page.StackResourceSummaries as AwsData[]).filter((row) => row.LogicalResourceId !== "FileSystem") };
  };
  const first = await txn.invoke("deploy");
  expect(first.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_CREATE_ROLLED_BACK" } });
  // The rollback's own diagnostics, built from the same inventory, name the log group only.
  expect(first.result.error!.diagnostics!.filter(({ code }) => code === "AWS-RETAINED")).toHaveLength(1);
  const [{ fileSystemId, logGroupName }] = txn.aws.births;
  txn.aws.control.readback = undefined;
  const readsBefore = txn.aws.reads.length;
  const destroyed = await txn.invoke("destroy");
  expect(destroyed.result, destroyed.serialized).toMatchObject({ ok: true, status: "absent", retained: expect.arrayContaining([
    { id: fileSystemId, reason: storage, createdAt: expect.any(String) }, { id: logGroupName, reason: "The log group was retained.", createdAt: expect.any(String) },
  ]) });
  expect(txn.aws.reads.slice(readsBefore).map(({ action }) => action)).toEqual(expect.arrayContaining(["DescribeFileSystems", "DescribeLogGroups"]));
});

test("an earlier rolled-back create's file system is listed by the later deploy, by destroy and by its rerun until a read shows it gone", async () => {
  const txn = await transaction();
  txn.aws.control.rollback = "create";
  const first = await txn.invoke("deploy");
  const firstRetained = retainedOf(first.result);
  txn.aws.control.rollback = undefined;
  txn.aws.forgetRetained("log group");
  const second = await txn.invoke("deploy");
  expect(second.result.ok, second.serialized).toBe(true);
  const { FileSystem: fileSystem, LogGroup: logGroup } = txn.aws.resources;
  expect(second.result).toMatchObject({ retained: expect.arrayContaining([{ id: firstRetained.fileSystem, reason: storage, createdAt: expect.any(String) }]),
    warnings: expect.arrayContaining([expect.objectContaining({ id: "EVE_AWS_DATA_RETAINED" })]) });
  expect(retainedIds(second.result, storage)).toEqual([firstRetained.fileSystem]);
  // The live stack's own file system and log group under the same instance are not foreign occupants.
  const foreignIds = (result: { warnings?: { id: string }[] }) => (result.warnings ?? []).filter(({ id }) => id === "EVE_AWS_FOREIGN_OCCUPANT").length;
  expect(foreignIds(second.result), second.serialized).toBe(0);
  const destroyed = await txn.invoke("destroy");
  expect(destroyed.result, destroyed.serialized).toMatchObject({ ok: true, status: "destroyed", retained: expect.arrayContaining([
    { id: firstRetained.fileSystem, reason: storage, createdAt: expect.any(String) }, { id: fileSystem, reason: storage, createdAt: expect.any(String) }, { id: logGroup, reason: "The log group was retained.", createdAt: expect.any(String) },
  ]) });
  expect(foreignIds(destroyed.result)).toBe(0);
  expect(retainedIds(destroyed.result, storage)).toEqual([firstRetained.fileSystem, fileSystem].sort());
  const again = await txn.invoke("destroy");
  expect(again.result, again.serialized).toMatchObject({ ok: true, status: "absent" });
  expect(retainedIds(again.result, storage)).toEqual([firstRetained.fileSystem, fileSystem].sort());
  expect(retainedIds(again.result, "The log group was retained.")).toEqual([logGroup]);
  // The operator removes the first attempt's file system: the next reads show it gone and it is no longer listed.
  txn.aws.control.readback = async (action, _request, original) => {
    if (action !== "DescribeFileSystems") return original();
    const page = await original();
    return { ...page, FileSystems: (page.FileSystems as AwsData[]).filter(({ FileSystemId }) => FileSystemId !== firstRetained.fileSystem) };
  };
  const cleared = await txn.invoke("destroy");
  expect(cleared.result).toMatchObject({ ok: true, status: "absent" });
  expect(retainedIds(cleared.result, storage)).toEqual([fileSystem]);
  expect(retainedIds(cleared.result, "The log group was retained.")).toEqual([logGroup]);
});

test("a same-name log group or a file system with a copied instance tag that are not proved ours are foreign occupants, never retained", async () => {
  const txn = await transaction();
  txn.aws.control.rollback = "create";
  const first = await txn.invoke("deploy");
  const firstRetained = retainedOf(first.result);
  const [{ instance }] = txn.aws.births;
  const copied = "fs-" + "f".repeat(17);
  const { account, region } = transactionConfig;
  txn.aws.control.readback = async (action, _request, original) => {
    // A replacement log group under the same name carrying someone else's tags, and a file system that merely carries
    // the instance tag.
    if (action === "CloudWatchLogs:ListTagsForResource") return { tags: { Team: "someone-else" } };
    if (action === "DescribeFileSystems") {
      const page = await original();
      return { ...page, FileSystems: [...(page.FileSystems as AwsData[]), {
        OwnerId: account, FileSystemId: copied, NumberOfMountTargets: 0, LifeCycleState: "available",
        FileSystemArn: `arn:aws:elasticfilesystem:${region}:${account}:file-system/${copied}`,
        Tags: [{ Key: "dev.eden.instance", Value: instance }],
      }] };
    }
    return original();
  };
  const writes = txn.aws.writes.length;
  const destroyed = await txn.invoke("destroy");
  expect(destroyed.result, destroyed.serialized).toMatchObject({ ok: true, status: "absent", retained: expect.arrayContaining([
    { id: firstRetained.fileSystem, reason: storage, createdAt: expect.any(String) },
  ]) });
  expect(retainedIds(destroyed.result, storage)).toEqual([firstRetained.fileSystem]);
  expect(retainedIds(destroyed.result, "The log group was retained.")).toEqual([]);
  const occupants = (destroyed.result as { warnings: { id: string; message: string }[] }).warnings.filter(({ id }) => id === "EVE_AWS_FOREIGN_OCCUPANT");
  expect(occupants.map(({ message }) => message.split(" ")[0])).toEqual(["FileSystem", "LogGroup"]);
  expect(occupants.map(({ message }) => message.split(" ")[2])).toEqual([copied, firstRetained.logGroup]);
  expect(occupants.every(({ remediation }) => remediation.includes("neither lists it as retained nor deletes it"))).toBe(true);
  expect(txn.aws.writes).toHaveLength(writes);
});

test.each(["stack read", "inventory scan"] as const)(
  "an unreadable rolled-back first create (%s) never gates promotion or destroy, and its inventory is reported incomplete, never absent",
  async (fault) => {
    const txn = await transaction();
    txn.aws.control.rollback = "create";
    const first = await txn.invoke("deploy");
    expect(first.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_CREATE_ROLLED_BACK" } });
    const firstRetained = retainedOf(first.result);
    const rolledBackStackId = txn.aws.stackId;
    txn.aws.control.rollback = undefined;
    // The operator removed the retained log group; reads about the abandoned attempt now fail, like a region-scoped
    // policy answering a query for the old attempt's resources after the operator changed regions.
    txn.aws.forgetRetained("log group");
    txn.aws.control.readback = async (action, request, original) => {
      if (fault === "stack read") {
        if (action === "DescribeStacks" && request.StackName === rolledBackStackId) {
          throw new AwsRequestFailure({ name: "AccessDeniedException", message: canary });
        }
      } else if (action === "DescribeFileSystems" && request.FileSystemId === undefined) {
        throw new AwsRequestFailure({ name: "AccessDeniedException", message: canary });
      }
      return original();
    };
    const deploy = await txn.invoke("deploy");
    expect(deploy.result, deploy.serialized).toMatchObject({ ok: true });
    expect(deploy.serialized).not.toContain(canary);
    const { FileSystem: liveFileSystem } = txn.aws.resources;
    if (fault === "inventory scan") {
      // The recorded members are listed as unverified, never as absent: they can still exist and bill.
      expect(retainedIds(deploy.result, storage)).toEqual([]);
      expect(deploy.result).toMatchObject({
        retained: expect.arrayContaining([expect.objectContaining({ reason: expect.stringContaining("could not be read") })]),
        warnings: expect.arrayContaining([expect.objectContaining({ id: "EVE_AWS_RETAINED_INCOMPLETE" })]),
      });
    } else {
      expect(retainedIds(deploy.result, storage)).toEqual([firstRetained.fileSystem]);
    }
    const destroyed = await txn.invoke("destroy");
    expect(destroyed.result, destroyed.serialized).toMatchObject({ ok: true, status: "destroyed",
      retained: expect.arrayContaining([{ id: liveFileSystem, reason: storage, createdAt: expect.any(String) }]) });
  },
);

test("a rolled-back first create under another account or region is unverified from the journal, never read absent", async () => {
  const txn = await transaction();
  txn.aws.control.rollback = "create";
  const first = await txn.invoke("deploy");
  expect(first.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_CREATE_ROLLED_BACK" } });
  const firstRetained = retainedOf(first.result);
  txn.aws.control.rollback = undefined;
  // The operator moved the target to another region: the abandoned attempt's journal is rewritten to the scope it was
  // attempted under. Its retained storage cannot be read with the selected scope at all, so the empty reads of this
  // scope never prove it absent: the journal members are unverified even though the operator already removed them.
  const generations = join(txn.state, "generations");
  for (const generation of await readdir(generations)) {
    const root = join(generations, generation);
    const rewritten = async (file: string) => {
      const before = await readFile(join(root, file), "utf8").catch(() => undefined);
      if (before !== undefined) await writeFile(join(root, file), before.replaceAll("us-east-1", "eu-west-1"));
    };
    await rewritten("intent.json");
    await rewritten("rolled-back.json");
    await rewritten("not-landed.json");
    for (const receipt of await readdir(join(root, "receipts")).catch(() => [] as string[])) await rewritten(join("receipts", receipt));
  }
  txn.aws.forgetRetained("all");
  const deploy = await txn.invoke("deploy");
  expect(deploy.result, deploy.serialized).toMatchObject({ ok: true });
  expect(retainedIds(deploy.result, storage)).toEqual([]);
  const incomplete = (result: { retained?: { id: string; reason: string }[] }) =>
    (result.retained ?? []).filter(({ reason }) => reason.includes("could not be read")).map(({ id }) => id).sort();
  expect(incomplete(deploy.result)).toEqual([firstRetained.fileSystem, firstRetained.logGroup].sort());
  expect(deploy.result).toMatchObject({
    warnings: expect.arrayContaining([expect.objectContaining({ id: "EVE_AWS_RETAINED_INCOMPLETE" })]),
  });
  const destroy = await txn.invoke("destroy");
  expect(destroy.result, destroy.serialized).toMatchObject({ ok: true, status: "destroyed" });
  expect(incomplete(destroy.result)).toEqual([firstRetained.fileSystem, firstRetained.logGroup].sort());
  expect(retainedIds(destroy.result, storage)).toEqual([txn.aws.resources.FileSystem]);
});

test("destroy does not claim proved absence when the retained-storage reads fail", async () => {
  const txn = await transaction();
  txn.aws.control.rollback = "create";
  expect((await txn.invoke("deploy")).result.ok).toBe(false);
  txn.aws.control.rollback = undefined;
  txn.aws.control.readback = async (action, _request, original) => {
    if (action === "DescribeFileSystems") throw new Error("simulated EFS read failure");
    return original();
  };
  const destroyed = await txn.invoke("destroy");
  expect(destroyed.result.ok).toBe(false);
  expect(destroyed.serialized).not.toContain('"status":"absent"');
  expect(txn.aws.fixtureErrors).toEqual([expect.stringContaining("DescribeFileSystems: ")]);
  expect(txn.aws.fixtureErrors[0]).toContain("simulated EFS read failure");
});

const rolledBackCandidate = [
  { code: "AWS-STACK-ROLLED-BACK", source: "aws", message: "MigrationDefinition AWS::ECS::TaskDefinition UPDATE_FAILED" },
  { code: "AWS-STACK-ROLLED-BACK", source: "aws", message: "ConnectivityDefinition AWS::ECS::TaskDefinition UPDATE_FAILED" },
  { code: "AWS-STACK-ROLLED-BACK", source: "aws", message: "ServiceDefinition AWS::ECS::TaskDefinition UPDATE_FAILED" },
];

test("a first deploy whose candidate rolls back answers the definite code, and deploy or destroy both proceed from it", async () => {
  const txn = await transaction();
  txn.aws.control.rollback = "candidate";
  const first = await txn.invoke("deploy");
  expect(first.result).toMatchObject({ ok: false, error: {
    code: "EVE_AWS_UPDATE_ROLLED_BACK", source: "aws",
    message: "CloudFormation rolled back the first candidate update. The stack is back on its first create and is not serving.",
    diagnostics: rolledBackCandidate,
  } });
  expect(txn.aws.status).toBe("UPDATE_ROLLBACK_COMPLETE");
  expect(txn.aws.desired).toBe(0);
  await expect(readlink(txn.current)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await txn.evidenceFiles("terminal")).toContainEqual(expect.stringMatching(/"rolledBack": true/));
  txn.aws.control.rollback = undefined;
  const second = await txn.invoke("deploy");
  expect(second.result.ok, second.serialized).toBe(true);
  expect(second.result).toMatchObject({ deployment: { stackId: txn.aws.stackId } });
  expect(txn.aws.desired).toBe(1);
  const other = await transaction();
  other.aws.control.rollback = "candidate";
  expect(await other.invoke("deploy")).toMatchObject({ result: { ok: false, error: { code: "EVE_AWS_UPDATE_ROLLED_BACK" } } });
  other.aws.control.rollback = undefined;
  expect(await other.invoke("destroy")).toMatchObject({ result: { ok: true, status: "destroyed" } });
  expect(await other.invoke("destroy")).toMatchObject({ result: { ok: true, status: "absent" } });
});

test("a DeleteStack of a rolled-back first create that could not be observed reconciles from reads on the next command", async () => {
  const txn = await transaction();
  txn.aws.control.rollback = "create";
  txn.aws.control.readback = async (action, _request, original) => {
    if (action === "DescribeStacks" && txn.aws.writes.at(-1)?.action === "DeleteStack") throw new Error("simulated interrupted delete observation");
    return original();
  };
  expect(await txn.invoke("deploy")).toMatchObject({ result: { ok: false } });
  expect(txn.aws.status).toBe("DELETE_COMPLETE");
  expect(await txn.evidenceFiles("terminal")).not.toContainEqual(expect.stringMatching(/"rolled-back-create"/));
  txn.aws.control.rollback = undefined;
  txn.aws.control.readback = undefined;
  // The next deploy proves the delete from reads, settles the journal, and then refuses the retained log group's name.
  const second = await txn.invoke("deploy");
  expect(second.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_OWNERSHIP_UNPROVEN", message: "The exact AWS log group name is still occupied." } });
  expect(await txn.evidenceFiles("terminal")).toContainEqual(expect.stringMatching(/"reason": "rolled-back-create"/));
  expect(txn.aws.writes.filter(({ action }) => action === "DeleteStack")).toHaveLength(1);
  txn.aws.forgetRetained();
  expect(await txn.invoke("destroy")).toMatchObject({ result: { ok: true, status: "absent" } });
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  expect(await txn.invoke("destroy")).toMatchObject({ result: { ok: true, status: "destroyed" } });
});

test("a first candidate's rollback that only the next command observes reconciles for deploy and destroy", async () => {
  const interrupted = async () => {
    const txn = await transaction();
    txn.aws.control.rollback = "candidate";
    txn.aws.control.readback = async (action, _request, original) => {
      if (action === "DescribeStackEvents" && txn.aws.writes.at(-1)?.phase === "candidate") throw new Error("simulated interrupted rollback observation");
      return original();
    };
    expect(await txn.invoke("deploy")).toMatchObject({ result: { ok: false, error: { code: "EVE_EXECUTION_FAILED" } } });
    expect(txn.aws.status).toBe("UPDATE_ROLLBACK_COMPLETE");
    txn.aws.control.rollback = undefined;
    txn.aws.control.readback = undefined;
    return txn;
  };
  const txn = await interrupted();
  const second = await txn.invoke("deploy");
  expect(second.result.ok, second.serialized).toBe(true);
  expect(await txn.evidenceFiles("terminal")).toContainEqual(expect.stringMatching(/"rolledBack": true/));
  expect(txn.aws.desired).toBe(1);
  const other = await interrupted();
  expect(await other.invoke("destroy")).toMatchObject({ result: { ok: true, status: "destroyed" } });
  expect(await other.invoke("destroy")).toMatchObject({ result: { ok: true, status: "absent" } });
});

test("a delete of a rolled-back first create is not proved absent by a missing stack record", async () => {
  const txn = await transaction();
  txn.aws.control.rollback = "create";
  txn.aws.control.readback = async (action, request, original) => {
    // The exact stack record reads as missing while its name is free too: not proof of the delete.
    if (action === "DescribeStacks" && String(request.StackName).startsWith("arn:") && txn.aws.status === "DELETE_COMPLETE") {
      throw new AwsRequestFailure({ name: "ValidationError", message: `Stack with id ${String(request.StackName)} does not exist` });
    }
    return original();
  };
  expect(await txn.invoke("deploy")).toMatchObject({ result: { ok: false, error: { code: "DEPLOY_INDETERMINATE" } } });
  expect(await txn.evidenceFiles("terminal")).not.toContainEqual(expect.stringMatching(/"rolled-back-create"/));
  txn.aws.control.readback = undefined;
  txn.aws.forgetRetained();
  expect(await txn.invoke("destroy")).toMatchObject({ result: { ok: true, status: "absent" } });
  expect(await txn.evidenceFiles("terminal")).toContainEqual(expect.stringMatching(/"reason": "rolled-back-create"/));
});

test("a first create still rolling back at the deadline stays indeterminate with its diagnostic", async () => {
  const txn = await transaction();
  txn.aws.control.rollback = "create-stuck";
  expect(await txn.invoke("deploy")).toMatchObject({ result: { ok: false, error: {
    code: "DEPLOY_INDETERMINATE", source: "aws", diagnostics: [
      { code: "AWS-STACK-STATUS", source: "aws", message: "ROLLBACK_IN_PROGRESS" },
      { code: "AWS-STACK-EVENT", source: "aws", message: "ROLLBACK_IN_PROGRESS" },
      { code: "AWS-STACK-EVENT", source: "aws", message: "CREATE_FAILED" },
      { code: "AWS-STACK-EVENT", source: "aws", message: "CREATE_IN_PROGRESS" },
      { code: "AWS-STACK-UNPROVEN", source: "aws", message: "Service AWS::ECS::Service CREATE_FAILED" },
    ],
  } } });
  expect(txn.aws.writes.map(({ action }) => action)).toEqual(["CreateStack"]);
});

test("an interruption between the recorded rollback and its delete reconciles on the next deploy without recording twice", async () => {
  const txn = await transaction();
  txn.aws.control.rollback = "create";
  let reads = 0;
  txn.aws.control.readback = async (action, _request, original) => {
    // The second status read of the rolled-back stack is the delete's guard; it does not complete.
    if (action === "DescribeStacks" && txn.aws.status === "ROLLBACK_COMPLETE" && ++reads === 2) throw new Error("simulated interrupted delete guard");
    return original();
  };
  expect(await txn.invoke("deploy")).toMatchObject({ result: { ok: false } });
  expect(txn.aws.writes.map(({ action }) => action)).toEqual(["CreateStack"]);
  const receipts = await txn.evidenceFiles("receipts", (path) => path.endsWith("-result.json"));
  expect(receipts).toHaveLength(1);
  txn.aws.control.rollback = undefined;
  txn.aws.control.readback = undefined;
  // The next deploy sends the delete once, settles the journal, then refuses the retained log group's name.
  const second = await txn.invoke("deploy");
  expect(second.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_OWNERSHIP_UNPROVEN" } });
  expect(phases(txn).slice(0, 2)).toEqual(["create", "DeleteStack"]);
  txn.aws.forgetRetained();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  expect(phases(txn).slice(0, 3)).toEqual(["create", "DeleteStack", "create"]);
  expect((await txn.evidenceFiles("receipts", (path) => path.includes("0001-foundation-result"))).length).toBeGreaterThan(1);
});

test("a DeleteStack that never landed is not resent and stays indeterminate for deploy and destroy", async () => {
  const txn = await transaction();
  txn.aws.control.rollback = "create";
  txn.aws.control.drop.add("DeleteStack");
  expect(await txn.invoke("deploy")).toMatchObject({ result: { ok: false, error: { code: "DEPLOY_INDETERMINATE" } } });
  expect(txn.aws.status).toBe("ROLLBACK_COMPLETE");
  txn.aws.control.drop.clear();
  expect(await txn.invoke("deploy")).toMatchObject({ result: { ok: false, error: { code: "DEPLOY_INDETERMINATE" } } });
  expect(await txn.invoke("destroy")).toMatchObject({ result: { ok: false, error: { code: "DEPLOY_INDETERMINATE" } } });
  expect(txn.aws.writes.filter(({ action }) => action === "DeleteStack")).toHaveLength(1);
});

test("an interrupted rollback observation lets the next deploy delete the rolled-back create and deploy fresh", async () => {
  const txn = await transaction();
  txn.aws.control.rollback = "create";
  txn.aws.control.readback = async (action, _request, original) => {
    if (action === "DescribeStackEvents") throw new Error("simulated interrupted event read");
    return original();
  };
  expect(await txn.invoke("deploy")).toMatchObject({ result: { ok: false, error: { code: "EVE_EXECUTION_FAILED" } } });
  expect(txn.aws.status).toBe("ROLLBACK_COMPLETE");
  expect(txn.aws.writes.map(({ action }) => action)).toEqual(["CreateStack"]);
  txn.aws.control.rollback = undefined;
  txn.aws.control.readback = undefined;
  const second = await txn.invoke("deploy");
  expect(second.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_OWNERSHIP_UNPROVEN" } });
  expect(phases(txn).slice(0, 2)).toEqual(["create", "DeleteStack"]);
  expect(await txn.evidenceFiles("terminal")).toContainEqual(expect.stringMatching(/"reason": "rolled-back-create"/));
  txn.aws.forgetRetained();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  expect(phases(txn).at(-1)).toBe("activate");
});

test("deploys with the shipped entry, which the candidate template carries once", async () => {
  const txn = await transaction(transactionConfig, "shipped");
  const result = await txn.invoke("deploy");
  expect(result.result, result.serialized).toMatchObject({ ok: true, command: "eden deploy", deployment: { status: "deployed" } });
  expect(txn.aws.fixtureErrors).toEqual([]);
  expect(phases(txn).at(-1)).toBe("activate");
  const body = txn.aws.writes.find(({ phase }) => phase === "candidate")?.request.TemplateBody;
  expect(typeof body === "string" && body.length).toBeGreaterThan(0);
  expect(String(body).split(JSON.stringify(EVE_AWS_ENTRY_SOURCE))).toHaveLength(2);
  expect(JSON.parse(String(body)).Mappings).toEqual({ EdenEntry: { Source: { Value: EVE_AWS_ENTRY_SOURCE } } });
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

test("an ACM certificate expiring after inspection leaves the serving release in place", async () => {
  const txn = await transaction();
  const { aws } = txn;
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  const current = await readlink(txn.current);
  const { nonce } = aws;
  const start = aws.writes.length;
  const expires = aws.clock.now() + 1;
  const descriptions: number[] = [];
  aws.control.readback = async (action, _request, original) => {
    const reply = await original();
    if (action === "DescribeCertificate") {
      descriptions.push(aws.clock.now());
      return { Certificate: { ...reply.Certificate as AwsData, NotAfter: new Date(expires) } };
    }
    if (action === "DescribeStacks" && descriptions.length !== 0 && aws.clock.now() < expires) await aws.clock.sleep(1);
    return reply;
  };
  const outcome = await txn.invoke("deploy");
  expect(outcome.code).toBe(1);
  expect(outcome.result).toMatchObject({ ok: false,
    checks: expect.arrayContaining([expect.objectContaining({ id: "AWS-NETWORK", status: "failed" })]),
    error: { code: "EVE_AWS_NETWORK_INVALID", remediation: expect.stringContaining("rerun preflight") },
  });
  expect(descriptions).toEqual([expires - 1, expires]);
  expect(aws.writes).toHaveLength(start);
  expect(aws.nonce).toBe(nonce);
  expect(aws.desired).toBe(1);
  expect(await readlink(txn.current)).toBe(current);

  expect((await txn.invoke("destroy")).result).toMatchObject({ ok: true, status: "destroyed" });
  expect(descriptions).toHaveLength(2);
});

test.each([
  ["DescribeSubnets", "UnauthorizedOperation", 403, "EVE_AWS_ACCESS_FAILED"],
  ["DescribeSubnets", "Client.UnauthorizedOperation", 403, "EVE_AWS_ACCESS_FAILED"],
  ["DescribeCertificate", "AccessDeniedException", 403, "EVE_AWS_ACCESS_FAILED"],
  ["DescribeCertificate", "NotAuthorized", 401, "EVE_AWS_ACCESS_FAILED"],
  ["DescribeCertificate", "scope", undefined, "EVE_AWS_SCOPE_MISMATCH"],
  ["DescribeCertificate", "AccessDeniedException", undefined, "EVE_AWS_ACCESS_FAILED"],
] as const)("reports %s %s (HTTP %s) as %s", async (read, refusal, httpStatusCode, code) => {
  const txn = await transaction();
  txn.aws.control.readback = async (action, _request, original) => {
    if (action !== read) return original();
    if (refusal === "scope") throw awsFailure("EVE_AWS_SCOPE_MISMATCH", "The selected AWS principal changed during the read.");
    throw new AwsRequestFailure({
      name: refusal, message: canary, $fault: "client",
      ...(httpStatusCode === undefined ? {} : { $metadata: { httpStatusCode, requestId: "fixture-network-read" }, $response: { statusCode: httpStatusCode } }),
    });
  };
  const outcome = await txn.invoke("preflight");
  expect(outcome.code).toBe(1);
  expect(outcome.result).toMatchObject({ ok: false, error: { code,
    remediation: expect.stringContaining(code === "EVE_AWS_SCOPE_MISMATCH" ? "recorded AWS account"
      : httpStatusCode === undefined ? "Retry eden preflight" : "permission for the named AWS read"),
  } });
  expect(txn.aws.writes).toHaveLength(0);
  expect(outcome.serialized).not.toContain(canary);
});

test("reports an EC2 AWSQuery denial without a request-ID header as an access failure", async () => {
  const txn = await transaction();
  const client = new EC2Client({
    region: transactionConfig.region, maxAttempts: 1, credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
    requestHandler: { async handle() {
      const body = `<Response><Errors><Error><Code>UnauthorizedOperation</Code><Message>${canary}</Message></Error></Errors>` +
        "<RequestID>44663311-abcd-4d3a-90a9-aaaaaaaaaaaa</RequestID></Response>";
      return { response: { statusCode: 403, headers: { "content-type": "text/xml" }, body: Buffer.from(body) } };
    } },
  });
  txn.aws.control.readback = async (action, _request, original) => {
    if (action !== "DescribeSubnets") return original();
    try {
      await client.send(new DescribeSubnetsCommand({ SubnetIds: [...transactionConfig.subnets] }));
    } catch (error: unknown) {
      throw new AwsRequestFailure(error);
    }
    throw new Error("The offline EC2 denial was not rejected.");
  };
  try {
    const outcome = await txn.invoke("preflight");
    expect(outcome.code).toBe(1);
    expect(outcome.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_ACCESS_FAILED",
      message: "AWS denied the required DescribeSubnets read.", remediation: expect.stringContaining("Restore permission") } });
    expect(txn.aws.writes).toEqual([]);
  } finally {
    client.destroy();
  }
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
      remediation: expect.stringMatching(/EDEN_AWS_FENCE_ENV.*EDEN_AWS_FENCE_CONFIG.*EDEN_AWS_FENCE_INIT.*EDEN_AWS_FENCE_CONNECT.*EDEN_AWS_FENCE_KEEPALIVE.*EDEN_AWS_FENCE_POOLED.*EDEN_AWS_FENCE_BUSY/u),
    } });
  } else {
    expect(result.result).toMatchObject({ error: {
      remediation: expect.stringContaining("lost proof after acquiring the lock"),
    } });
  }
  expect(result.result).toMatchObject({ error: {
    remediation: expect.stringMatching(/direct Postgres endpoint.*pooler.*old.*session.*server lifetime.*safe pooler restart.*Do not steal the lock/u),
  } });
  expect(aws.reads.filter(({ action }) => /^(?:GetLogEvents|FilterLogEvents|StartQuery)$/u.test(action))).toEqual([]);
  expect(result.result).not.toHaveProperty("deployment");
  // A serving failure after activation quiesces and drains the exact candidate before the fence code returns.
  expect(phases(txn).slice(-2)).toEqual(role === "migration" ? ["connectivity", "migration"] : ["activate", "quiesce"]);
  expect(aws.desired).toBe(0);
  if (role === "serving") {
    expect(result.result.error!.message).toContain("Eden quiesced the candidate to desired 0; it is not serving.");
    expect(result.result.error!.diagnostics).toContainEqual(expect.objectContaining({ code: "AWS-QUIESCED",
      message: expect.stringContaining("proved its tasks stopped and its network drained") }));
  }
  expect(phases(txn).filter((phase) => phase === "migration")).toHaveLength(1);
  expect(txn.healthy).not.toHaveBeenCalled();
  await expect(readlink(txn.current)).rejects.toHaveProperty("code", "ENOENT");
});

test.each(["quiesced", "unproved"] as const)("an env-file race after the first HTTPS check returns EVE_ENV_FILE_RACE only once the candidate is %s", async (mode) => {
  const txn = await transaction();
  const { aws } = txn;
  let raced = false;
  txn.healthy.mockImplementation(async () => {
    if (!raced) await writeFile(join(txn.root, "runtime.input"), "CHANGED=1\n");
    raced = true;
    return true;
  });
  if (mode === "unproved") {
    aws.control.readback = async (action, _request, original) => {
      const answer = await original();
      return raced && action === "DescribeTargetHealth" && aws.desired === 1
        ? { TargetHealthDescriptions: [{ Target: { Id: "10.0.0.200", Port: 8080 }, TargetHealth: { State: "healthy" } }] } : answer;
    };
  }
  const result = await txn.invoke("deploy");
  expect(result.code).toBe(1);
  expect(result.result).not.toHaveProperty("deployment");
  await expect(readlink(txn.current)).rejects.toHaveProperty("code", "ENOENT");
  if (mode === "quiesced") {
    expect(result.result, result.serialized).toMatchObject({ ok: false, error: { code: "EVE_ENV_FILE_RACE",
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: "AWS-QUIESCED" })]) } });
    expect(phases(txn).slice(-2)).toEqual(["activate", "quiesce"]);
    expect(aws.desired).toBe(0);
  } else {
    // The candidate cannot be re-proved, so nothing is changed blindly and the answer says it may still serve.
    expect(result.result, result.serialized).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE",
      message: expect.stringContaining("EVE_ENV_FILE_RACE"),
      remediation: expect.stringMatching(/eden destroy --target aws.*may serve and bill/u),
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: "EVE_ENV_FILE_RACE" })]) } });
    expect(result.result.error!.message).toContain("It may still serve and bill.");
    expect(phases(txn).at(-1)).toBe("activate");
    expect(aws.desired).toBe(1);
  }
});

test.each(["CURRENT removed", "another promotion.json present", "rename denied", "pointer unverified"] as const)(
  "a promotion that fails with %s still answers for the activated candidate", async (fault) => {
    const txn = await transaction();
    const { aws } = txn;
    if (fault === "CURRENT removed") expect((await txn.invoke("deploy")).result.ok).toBe(true);
    const generations = join(txn.state, "generations");
    const before = new Set(await readdir(generations).catch(() => []));
    let checks = 0;
    txn.healthy.mockImplementation(async () => {
      // The second HTTPS check is the last read before the promotion is written.
      if (++checks !== 2) return true;
      if (fault === "CURRENT removed") await unlink(txn.current);
      if (fault === "another promotion.json present") {
        const [own] = (await readdir(generations)).filter((name) => !before.has(name));
        await writeFile(join(generations, own!, "promotion.json"), "{}\n");
      }
      if (fault === "rename denied") pointerFault = "rename";
      if (fault === "pointer unverified") pointerFault = "realpath";
      return true;
    });
    const result = await txn.invoke("deploy");
    expect(result.code).toBe(1);
    if (fault === "CURRENT removed" || fault === "another promotion.json present") {
      // Neither CURRENT nor a promotion record of this deploy names the candidate: it is quiesced like any other failure.
      expect(result.result, result.serialized).toMatchObject({ ok: false, error: { code: "EVE_AWS_OWNERSHIP_UNPROVEN",
        message: expect.stringContaining(fault === "CURRENT removed" ? "AWS CURRENT no longer names the expected prior generation"
          : "The AWS evidence file could not be written exclusively"),
        diagnostics: expect.arrayContaining([expect.objectContaining({ code: "AWS-QUIESCED" })]) } });
      expect(phases(txn).slice(-2)).toEqual(["activate", "quiesce"]);
      expect(aws.desired).toBe(0);
      return;
    }
    // This deploy's promotion record, or the pointer, may already name the candidate: it is not quiesced blindly.
    expect(result.result, result.serialized).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE",
      message: expect.stringContaining("It may still serve and bill."),
      remediation: expect.stringContaining("eden destroy --target aws") } });
    expect(result.serialized).not.toContain("AWS-QUIESCED");
    expect(phases(txn).at(-1)).toBe("activate");
    expect(aws.desired).toBe(1);
    // The recovery steps the answer names work: destroy reconciles the promotion and removes the stack.
    const destroyed = await txn.invoke("destroy");
    expect(destroyed.result, destroyed.serialized).toMatchObject({ ok: true, status: "destroyed" });
  },
);

test("an activation whose commit is not proved says the service may serve and bill", async () => {
  const txn = await transaction();
  const { aws } = txn;
  aws.control.readback = async (action, _request, original) => {
    const reply = await original();
    return action === "DescribeStackEvents" && aws.desired === 1 ? { StackEvents: [] } : reply;
  };
  const result = await txn.invoke("deploy");
  expect(result.result, result.serialized).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE",
    message: expect.stringContaining("It may still serve and bill."),
    remediation: expect.stringMatching(/eden destroy --target aws.*eden deploy --target aws/u),
    diagnostics: expect.arrayContaining([expect.objectContaining({ code: "DEPLOY_INDETERMINATE",
      message: "AWS did not prove the outcome of the recorded request." })]) } });
  expect(phases(txn).at(-1)).toBe("activate");
  expect(aws.desired).toBe(1);
  expect(txn.healthy).not.toHaveBeenCalled();
});

test.each(["first", "second"] as const)("does not promote a running task ECS intends to stop in the %s serving proof", async (proof) => {
  const txn = await transaction();
  const { aws } = txn;
  let stopping = proof === "first";
  txn.healthy.mockImplementation(async () => { stopping = true; return true; });
  aws.control.readback = async (action, _request, original) => {
    const reply = await original();
    if (!stopping || aws.desired !== 1 || action !== "DescribeTasks") return reply;
    return { ...reply, tasks: (reply.tasks as AwsData[]).map((task) =>
      task.group === `service:${aws.names.service}` ? { ...task, desiredStatus: "STOPPED" } : task) };
  };
  const result = await txn.invoke("deploy");
  expect(result.result, result.serialized).toMatchObject({ ok: false, error: { code: "EVE_HEALTH_FAILED" } });
  expect(result.result).not.toHaveProperty("deployment");
  expect(txn.healthy).toHaveBeenCalledTimes(proof === "first" ? 0 : 1);
  expect(phases(txn).slice(-2)).toEqual(["activate", "quiesce"]);
  expect(aws.desired).toBe(0);
  await expect(readlink(txn.current)).rejects.toHaveProperty("code", "ENOENT");
}, 60_000);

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
  if (mode === "target-ip") {
    // The activation's own reads find a foreign backend: the candidate is not proved, so it is not quiesced blindly.
    expect(result.result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE",
      message: expect.stringContaining("It may still serve and bill."),
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: "EVE_AWS_DRIFT" })]) } });
    expect(phases(txn).at(-1)).toBe("activate");
    expect(txn.aws.desired).toBe(1);
  } else {
    expect(result.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_OWNERSHIP_UNPROVEN",
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: "AWS-QUIESCED" })]) } });
    expect(phases(txn).slice(-2)).toEqual(["activate", "quiesce"]);
    expect(txn.aws.desired).toBe(0);
  }
  expect(result.result).not.toHaveProperty("deployment");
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
  expect(result.result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE", ...(mode === "wrong-token" ? {} : {
    message: expect.stringContaining("CreateStack got no AWS answer and may still land; the reads did not prove its outcome: EVE_DEPLOY_BUSY:") }) } });
  expect(phases(txn)).toEqual(["create"]);
  expect(await currentPointer(txn.current)).toBeNull();
});

test.each(["InitiateLayerUpload", "UploadLayerPart"] as const)("does not replay an unobservable lost %s", async (phase) => {
  const txn = await transaction();
  txn.aws.control.lose.add(phase);
  const result = await txn.invoke("deploy");
  expect(result.result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
  expect(phases(txn).filter((write) => write === phase)).toHaveLength(1);
  expect(phases(txn).at(-1)).toBe(phase);
  expect(await currentPointer(txn.current)).toBeNull();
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

const quiesceTokens = (txn: Awaited<ReturnType<typeof transaction>>) =>
  txn.aws.writes.filter(({ phase }) => phase === "quiesce").map(({ request }) => request.ClientRequestToken);

test("resends once, under the same token and the full guard, a stack update that got no AWS answer on a settled stack with no event under its token", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  let sent = 0;
  const readsAt: number[] = [];
  txn.aws.control.mutation = async (phase) => {
    if (phase !== "quiesce") return;
    readsAt.push(txn.aws.reads.length);
    if (sent++ === 0) txn.aws.control.drop.add("quiesce");
    else txn.aws.control.drop.delete("quiesce");
  };
  const second = await txn.invoke("deploy");
  expect(second.result, second.serialized).toMatchObject({ ok: true });
  const [token, resent] = quiesceTokens(txn);
  expect(quiesceTokens(txn)).toHaveLength(2);
  expect(resent).toBe(token);
  const guardedBetween = txn.aws.reads.slice(readsAt[0], readsAt[1]).map(({ action }) => action);
  expect(guardedBetween).toEqual(expect.arrayContaining(["DescribeStackEvents", "GetStackPolicy", "GetTemplate", "DescribeServices", "DescribeCertificate"]));
  // The resend's acknowledgement is the recorded response.
  const responses = (await txn.evidenceFiles("receipts", (path) => path.endsWith("-quiesce-response.json")))
    .map((text) => (JSON.parse(text) as { response: unknown }).response);
  expect(responses).toEqual([{ kind: "acknowledged" }]);
});

test("ends DEPLOY_INDETERMINATE when the update and its one resend get no AWS answer, and the next command does not infer it never landed", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  const serving = await readlink(txn.current);
  txn.aws.control.drop.add("quiesce");
  const failed = await txn.invoke("deploy");
  expect(failed.code).toBe(1);
  expect(failed.result, failed.serialized).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE",
    message: expect.stringContaining("UpdateStack got no AWS answer when sent, nor when resent once under the same ClientRequestToken"),
    diagnostics: [{ code: "AWS-WRITE-FAILED", source: "aws", message: "UpdateStack: TimeoutError" },
      { code: "AWS-WRITE-FAILED", source: "aws", message: "UpdateStack: TimeoutError" }] } });
  expect(failed.serialized).not.toContain("mock private AWS diagnostic");
  expect(quiesceTokens(txn)).toHaveLength(2);
  expect(new Set(quiesceTokens(txn)).size).toBe(1);
  expect(txn.aws.desired).toBe(1);
  expect(await readlink(txn.current)).toBe(serving);
  const responses = (await txn.evidenceFiles("receipts", (path) => path.endsWith("-quiesce-response.json")))
    .map((text) => (JSON.parse(text) as { response: unknown }).response);
  expect(responses).toEqual([{ kind: "unknown", failure: "TimeoutError", resend: { kind: "unknown", failure: "TimeoutError" } }]);
  expect(await txn.evidenceFiles("terminal")).not.toContainEqual(expect.stringContaining("not-landed"));

  txn.aws.control.drop.clear();
  const writes = txn.aws.writes.length;
  const next = await txn.invoke("deploy");
  expect(next.result, next.serialized).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE" } });
  expect(txn.aws.writes).toHaveLength(writes);
  expect(await readlink(txn.current)).toBe(serving);
});

test("an event under the token from a child resource alone proves a stack update with no AWS answer landed; it is observed, never resent", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  const priorNonce = txn.aws.nonce;
  txn.aws.control.lose.add("quiesce");
  // The first reads after the lost reply see the stack still on its committed state and only a child resource's event
  // under the request's token.
  let window: "stack" | "events" | "closed" = "stack";
  txn.aws.control.readback = async (action, _request, original) => {
    const reply = await original();
    if (window === "closed" || phases(txn).at(-1) !== "quiesce") return reply;
    const token = txn.aws.writes.at(-1)!.request.ClientRequestToken;
    if (action === "DescribeStacks") {
      if (window === "events") {
        window = "closed";
        return reply;
      }
      window = "events";
      const [stack] = reply.Stacks as AwsData[];
      return { Stacks: [{ ...stack, Parameters: [{ ParameterKey: "OperationNonce", ParameterValue: priorNonce },
        { ParameterKey: "DesiredCount", ParameterValue: "1" }] }] };
    }
    if (action === "DescribeStackEvents") {
      const events = (reply.StackEvents as AwsData[]).filter((event) => event.ClientRequestToken !== token);
      return { ...reply, StackEvents: [{ StackId: txn.aws.stackId, ClientRequestToken: token, LogicalResourceId: "Service",
        ResourceType: "AWS::ECS::Service", ResourceStatus: "UPDATE_IN_PROGRESS", PhysicalResourceId: "service" }, ...events] };
    }
    return reply;
  };
  const second = await txn.invoke("deploy");
  expect(second.result, second.serialized).toMatchObject({ ok: true });
  expect(window).toBe("closed");
  expect(quiesceTokens(txn)).toHaveLength(1);
});

test("sends nothing more, and says the first write may still land, when the full guard refuses after a stack update got no AWS answer", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  txn.aws.control.drop.add("quiesce");
  txn.aws.control.readback = async (action, _request, original) =>
    action === "GetStackPolicy" && phases(txn).at(-1) === "quiesce" ? { StackPolicyBody: "{}" } : original();
  const failed = await txn.invoke("deploy");
  expect(failed.code).toBe(1);
  expect(failed.result, failed.serialized).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE",
    message: expect.stringMatching(/^UpdateStack got no AWS answer and may still land; it was not resent because its guard refused: EVE_AWS_DRIFT: /u),
    remediation: expect.stringMatching(/the unanswered UpdateStack may still land\. For EVE_AWS_DRIFT: .+ Then run the same command again/u),
    diagnostics: [{ code: "AWS-WRITE-FAILED", source: "aws", message: "UpdateStack: TimeoutError" }] } });
  expect(quiesceTokens(txn)).toHaveLength(1);
  expect(txn.aws.desired).toBe(1);
  const responses = (await txn.evidenceFiles("receipts", (path) => path.endsWith("-quiesce-response.json")))
    .map((text) => (JSON.parse(text) as { response: unknown }).response);
  expect(responses).toEqual([{ kind: "unknown", failure: "TimeoutError" }]);
});

test("stays DEPLOY_INDETERMINATE without a resend when reads cannot settle a stack update with no AWS answer", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  txn.aws.control.drop.add("quiesce");
  txn.aws.control.readback = async (action, _request, original) => {
    if (action === "DescribeStackEvents" && phases(txn).at(-1) === "quiesce") {
      throw new AwsRequestFailure({ name: "TimeoutError", message: "private interrupted reply" });
    }
    return original();
  };
  const failed = await txn.invoke("deploy");
  expect(failed.code).toBe(1);
  expect(failed.result, failed.serialized).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE",
    diagnostics: [{ code: "AWS-WRITE-FAILED", source: "aws", message: "UpdateStack: TimeoutError" }] } });
  expect(quiesceTokens(txn)).toHaveLength(1);
  expect(txn.aws.desired).toBe(1);
});

test("a stack read that fails after a stack update got no AWS answer still answers that the update may land", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  txn.aws.control.drop.add("quiesce");
  txn.aws.control.readback = async (action, _request, original) => {
    if (action === "DescribeStacks" && phases(txn).at(-1) === "quiesce") {
      throw new AwsRequestFailure({ name: "TimeoutError", message: "private interrupted reply" });
    }
    return original();
  };
  const failed = await txn.invoke("deploy");
  expect(failed.code).toBe(1);
  expect(failed.result, failed.serialized).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE",
    message: expect.stringMatching(/^UpdateStack got no AWS answer and may still land; the reads did not prove its outcome: an AWS read failed \(DescribeStacks: TimeoutError\)/u),
    remediation: expect.stringContaining("the unanswered UpdateStack may still land"),
    diagnostics: [{ code: "AWS-WRITE-FAILED", source: "aws", message: "UpdateStack: TimeoutError" },
      { code: "AWS-READ-FAILED", source: "aws", message: "DescribeStacks: TimeoutError" }] } });
  expect(failed.serialized).not.toContain("private interrupted reply");
  expect(quiesceTokens(txn)).toHaveLength(1);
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
  expect(result.result).toMatchObject({ ok: false, error: { code: "DEPLOY_INDETERMINATE", ...(mode === "startedBy" ? {} : {
    message: expect.stringContaining("RunTask got no AWS answer and may still land; the reads did not prove its outcome: EVE_AWS_OWNERSHIP_UNPROVEN:") }) } });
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

test.each([
  ["a device", { devices: [{ hostPath: "/dev/null", containerPath: "/dev/null" }] }],
  ["a tmpfs mount", { tmpfs: [{ containerPath: "/tmp", size: 64 }] }],
] as const)("refuses a live task definition carrying %s the template did not commit", async (_label, patch) => {
  const txn = await transaction();
  txn.aws.control.readback = async (action, _request, original) => {
    const answer = await original();
    if (action !== "DescribeTaskDefinition") return answer;
    const definition = answer.taskDefinition as AwsData;
    return { ...answer, taskDefinition: { ...definition, containerDefinitions: (definition.containerDefinitions as AwsData[]).map((container) =>
      ({ ...container, linuxParameters: { ...container.linuxParameters as AwsData, ...patch } })) } };
  };
  const result = await txn.invoke("deploy");
  expect(result.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_DRIFT", message: expect.stringContaining("task definition") } });
  expect(result.result).not.toHaveProperty("deployment");
  await expect(readlink(txn.current)).rejects.toHaveProperty("code", "ENOENT");
});

test("a task interface that stays attached after its job holds the drain until the deadline", async () => {
  const txn = await transaction();
  txn.aws.control.taskEniPhase = () => "attached";
  const result = await txn.invoke("deploy");
  expect(result.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_OWNERSHIP_UNPROVEN", message: "The completed job's task network has not drained." } });
  expect(phases(txn).at(-1)).toBe("connectivity");
  await expect(readlink(txn.current)).rejects.toHaveProperty("code", "ENOENT");
});

test("a task interface without its ECS identity is drift at once, attached or not", async () => {
  const txn = await transaction();
  txn.aws.control.readback = async (action, _request, original) => {
    const answer = await original();
    if (action !== "DescribeNetworkInterfaces") return answer;
    return { ...answer, NetworkInterfaces: (answer.NetworkInterfaces as AwsData[]).map((eni) =>
      typeof eni.Description === "string" && eni.Description.includes(":attachment/") ? { ...eni, RequesterManaged: false } : eni) };
  };
  const result = await txn.invoke("deploy");
  expect(result.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_DRIFT", message: expect.stringContaining("task network interface identity") } });
  expect(result.result).not.toHaveProperty("deployment");
  await expect(readlink(txn.current)).rejects.toHaveProperty("code", "ENOENT");
});

test("deploys while Fargate is still reclaiming the finished jobs' interfaces", async () => {
  const txn = await transaction();
  txn.aws.control.taskEniPhase = () => "leftover";
  const result = await txn.invoke("deploy");
  expect(result.result).toMatchObject({ ok: true, deployment: { taskArn: expect.any(String) } });
  expect(phases(txn).slice(-4)).toEqual(["candidate", "connectivity", "migration", "activate"]);
});

test("refuses an attached task interface that no ECS task proves", async () => {
  const txn = await transaction();
  txn.aws.control.readback = async (action, _request, original) => {
    const answer = await original();
    if (action !== "DescribeNetworkInterfaces") return answer;
    const interfaces = answer.NetworkInterfaces as AwsData[];
    const task = interfaces.find((eni) => typeof eni.Description === "string" && eni.Description.includes(":attachment/"));
    if (task === undefined) return answer;
    return { ...answer, NetworkInterfaces: [...interfaces, { ...task, NetworkInterfaceId: "eni-00000000000000001", PrivateIpAddress: "10.0.1.250",
      Status: "in-use", Attachment: { ...task.Attachment as AwsData, Status: "attached" } }] };
  };
  const result = await txn.invoke("deploy");
  expect(result.result).toMatchObject({ ok: false, error: {
    code: "EVE_AWS_OWNERSHIP_UNPROVEN", message: "An attached task network interface is not proved by an ECS task.",
  } });
  expect(result.result).not.toHaveProperty("deployment");
  expect(phases(txn).at(-1)).toBe("connectivity");
  await expect(readlink(txn.current)).rejects.toHaveProperty("code", "ENOENT");
});

test("does not retry a read once the caller's observation deadline has passed", async () => {
  const txn = await transaction();
  txn.aws.control.taskEniPhase = () => "attached";
  let drainStart: number | undefined;
  let late = 0;
  txn.aws.control.readback = async (action, _request, original) => {
    if (action === "DescribeTasks" && txn.aws.writes.some(({ phase }) => phase === "connectivity")) {
      drainStart ??= txn.aws.clock.now();
      if (txn.aws.clock.now() >= drainStart + 119_000) {
        late++;
        await txn.aws.clock.sleep(1_000);
        throw new AwsRequestFailure({ name: "TimeoutError", message: canary });
      }
    }
    return original();
  };
  const result = await txn.invoke("deploy");
  expect(result.result).toMatchObject({ ok: false, error: {
    code: "EVE_AWS_OWNERSHIP_UNPROVEN", diagnostics: [{ code: "AWS-READ-FAILED", source: "aws", message: "DescribeTasks: TimeoutError" }],
  } });
  expect(late).toBe(1);
});

test("a serving task without its native tags never proves the release", async () => {
  const txn = await transaction();
  txn.aws.control.readback = async (action, _request, original) => {
    const reply = await original();
    if (action !== "DescribeTasks") return reply;
    return { ...reply, tasks: (reply.tasks as AwsData[]).map((task) => {
      if (!String(task.group).startsWith("service:")) return task;
      const untagged = { ...task };
      delete untagged.tags;
      return untagged;
    }) };
  };
  const result = await txn.invoke("deploy");
  expect(result.code).toBe(1);
  expect(result.result, result.serialized).toMatchObject({ ok: false });
  expect(result.result).not.toHaveProperty("deployment");
  expect(phases(txn)).toEqual(expect.arrayContaining(["connectivity", "migration", "activate"]));
  expect(await currentPointer(txn.current)).toBeNull();
});

test("a secret write to another SecretId changes no version and never promotes", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  const previous = await currentPointer(txn.current);
  const versions = async () => (await txn.aws.api.read("ListSecretVersionIds", { SecretId: txn.aws.secretArn })).Versions;
  const before = await versions();
  const start = txn.aws.writes.length;
  txn.aws.control.mutation = async (_phase, action, request) => {
    if (action === "PutSecretValue") request.SecretId = `${txn.aws.names.secret}-other`;
  };
  const result = await txn.invoke("deploy");
  expect(result.code).toBe(1);
  expect(result.result).toMatchObject({ ok: false });
  expect(result.result).not.toHaveProperty("deployment");
  expect(await versions()).toEqual(before);
  expect(phases(txn).slice(start)).not.toContain("activate");
  expect(await currentPointer(txn.current)).toBe(previous);
});
