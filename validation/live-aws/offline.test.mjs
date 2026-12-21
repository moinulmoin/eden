import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";
import { expiryKey, harnessTags, managerKey, runKey } from "./aws.mjs";
import { assertCleanRecords, assertNoSecrets } from "../live-docker/secrets.mjs";
import { redact } from "./run.mjs";
import { exportLogEvents, sweep } from "./sweep.mjs";

// Offline smoke coverage of the harness's two safety properties: sweep selects a resource only when it carries the
// harness's exact identity tags — a canonical expiry, a v4 run id and the manager value — and harness output never
// carries secret material. These run nowhere near AWS: every answer below is a stub of the shape AWS returns.
const scope = {
  account: "123456789012", region: "us-east-1", profile: "sandbox-deploy", fixtureProfile: "sandbox-fixture",
  vpc: "vpc-0123456789abcdef0", subnets: ["subnet-0123456789abcdef1", "subnet-0123456789abcdef2"],
  hostname: "eve.example.test", certificateArn: "arn:aws:acm:us-east-1:123456789012:certificate/11111111-2222-4444-8888-555555555555",
};
const runId = "abb34f12-aaaa-4aaa-aaaa-0123456789ab";
const expired = harnessTags(runId, "2000-01-01T00:00:00.000Z");
const unexpired = harnessTags(runId, "2999-01-01T00:00:00.000Z");
const kv = (tags) => Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));

const arn = (service, path) => `arn:aws:${service}:${scope.region}:${scope.account}:${path}`;
const birth = new Date("2026-01-01T00:00:00.000Z");

// One fake account: stacks, file systems and log groups keyed by id, each with the exact read shapes the sweeper
// validates. A delete write flips the fake the way AWS does: the stack settles DELETE_COMPLETE with the delete's
// token on its events, the native object stops answering.
function fakeAccount() {
  const writes = [];
  const stacks = new Map();
  const files = new Map();
  const groups = new Map();
  const events = new Map();
  const addStack = (name, tags, kinds = ["AWS::ECR::Repository", "AWS::EFS::FileSystem"]) => {
    const id = arn("cloudformation", `stack/${name}/${runId}`);
    const members = kinds.map((type, index) => ({
      LogicalResourceId: `${type.replaceAll("AWS::", "").replaceAll("::", "")}Member${index}`, ResourceType: type,
      PhysicalResourceId: type === "AWS::EFS::FileSystem" ? "fs-00000000000000001"
        : type === "AWS::Logs::LogGroup" ? "/eden/live/template-members"
        : type === "AWS::ECS::Service" ? `arn:aws:ecs:${scope.region}:${scope.account}:service/eden-cluster-member/${name}-member-${index}`
        : `${name}-member-${index}`, ResourceStatus: "CREATE_COMPLETE",
    }));
    stacks.set(id, { StackId: id, StackName: name, StackStatus: "CREATE_COMPLETE", CreationTime: birth, Tags: kv(tags), members });
    return id;
  };
  const addFile = (id, tags) => {
    files.set(id, {
      FileSystemId: id, OwnerId: scope.account, FileSystemArn: arn("elasticfilesystem", `file-system/${id}`),
      CreationTime: birth, NumberOfMountTargets: 0, LifeCycleState: "available", Tags: kv(tags),
    });
    return id;
  };
  const addGroup = (name, tags) => {
    const id = arn("logs", `log-group:${name}`);
    groups.set(id, { row: { logGroupName: name, arn: id + ":*", creationTime: +birth }, tags });
    return { id, name };
  };
  const stackRows = () => [...stacks.values()].filter((row) => row.StackStatus !== "DELETE_COMPLETE")
    .map(({ StackId, StackName, StackStatus }) => ({ StackId, StackName, StackStatus }));
  const findStack = (id) => [...stacks.values()].find((row) => row.StackId === id || row.StackName === id);
  const api = {
    region: scope.region,
    async call(service, operation, input) {
      const fault = (name, status, message) => {
        throw Object.assign(new Error(message), { name, $metadata: { httpStatusCode: status } });
      };
      if (service === "sts" && operation === "getCallerIdentity") {
        return { Account: scope.account, Arn: `arn:aws:iam::${scope.account}:user/harness`, UserId: "AIDAHARNESS" };
      }
      if (service === "cfn" && operation === "listStacks") return { StackSummaries: stackRows() };
      if (service === "cfn" && operation === "describeStacks") {
        const row = findStack(input.StackName);
        if (!row) fault("ValidationError", 400, `Stack with id ${input.StackName} does not exist`);
        return { Stacks: [{ ...row, Tags: (row.Tags ?? []).map((tag) => ({ ...tag })) }] };
      }
      if (service === "cfn" && operation === "listStackResources") {
        return { StackResourceSummaries: (findStack(input.StackName)?.members ?? []).map((member) => ({ ...member })) };
      }
      if (service === "cfn" && operation === "describeStackEvents") {
        return { StackEvents: events.get(input.StackName) ?? [] };
      }
      if (service === "cfn" && operation === "deleteStack") {
        writes.push([operation, input.StackName]);
        const row = findStack(input.StackName);
        assert(row, "The fake was asked to delete a stack it does not know.");
        row.StackStatus = "DELETE_COMPLETE";
        row.members = row.members.map((member) => ({ ...member, ResourceStatus: "DELETE_COMPLETE" }));
        events.set(row.StackId, [{
          StackId: row.StackId, PhysicalResourceId: row.StackId, ResourceType: "AWS::CloudFormation::Stack",
          LogicalResourceId: row.StackName, ClientRequestToken: input.ClientRequestToken, ResourceStatus: "DELETE_COMPLETE",
        }]);
        return {};
      }
      if (service === "ecs" && operation === "describeServices") {
        // Every service reads back fully drained: the sweep proofs apply to a stack Eden already stopped serving.
        return { failures: [], services: (input.services ?? []).map((serviceArn) => ({
          serviceArn, clusterArn: input.cluster, desiredCount: 0, runningCount: 0, pendingCount: 0, deployments: [],
        })) };
      }
      if (service === "efs" && operation === "describeFileSystems") {
        if (input.FileSystemId === undefined) return { FileSystems: [...files.values()] };
        const row = files.get(input.FileSystemId);
        if (!row) fault("FileSystemNotFound", 404, `File system ${input.FileSystemId} does not exist`);
        return { FileSystems: [row] };
      }
      if (service === "efs" && operation === "describeMountTargets") return { MountTargets: [] };
      if (service === "efs" && operation === "describeAccessPoints") return { AccessPoints: [] };
      if (service === "efs" && operation === "describeReplicationConfigurations") {
        fault("ReplicationNotFound", 404, `No replication configuration for ${input.FileSystemId}`);
      }
      if (service === "efs" && operation === "deleteFileSystem") {
        writes.push([operation, input.FileSystemId]);
        files.delete(input.FileSystemId);
        return {};
      }
      if (service === "logs" && operation === "describeLogGroups") {
        if (Array.isArray(input.logGroupIdentifiers)) {
          return { logGroups: [...groups.values()].filter((row) => input.logGroupIdentifiers.includes(row.row.logGroupName))
            .map((row) => ({ ...row.row })) };
        }
        return { logGroups: [...groups.values()].map((row) => ({ ...row.row })) };
      }
      if (service === "logs" && operation === "listTagsForResource") {
        const row = groups.get(input.resourceArn);
        return { tags: row?.tags ?? {} };
      }
      if (service === "logs" && operation === "describeSubscriptionFilters") return { subscriptionFilters: [] };
      if (service === "logs" && operation === "describeMetricFilters") return { metricFilters: [] };
      if (service === "logs" && operation === "deleteLogGroup") {
        writes.push([operation, input.logGroupName]);
        for (const [id, row] of groups) if (row.row.logGroupName === input.logGroupName) groups.delete(id);
        return {};
      }
      throw new Error(`The fake has no answer for ${service}.${operation}.`);
    },
  };
  return { api, writes, addStack, addFile, addGroup };
}

const mistags = (base) => ({
  untagged: {},
  "partial-tags": { [managerKey]: base[managerKey] },
  "wrong-manager": { ...base, [managerKey]: "someone-else" },
  "non-canonical-expiry": { ...base, [expiryKey]: "2000-01-01T00:00:00+00:00" },
  "non-v4-run": { ...base, [runKey]: base[runKey].replace("-4aaa-", "-aaaa-") },
});

test("sweep deletes only resources carrying the exact harness identity tags", async () => {
  const fake = fakeAccount();
  const good = fake.addStack("eden-preview-good", expired);
  const goodFs = fake.addFile("fs-00000000000000002", expired);
  fake.addGroup("/eden/live/good", expired);
  fake.addStack("eden-preview-unexpired", unexpired);
  fake.addFile("fs-00000000000000003", unexpired);
  fake.addGroup("/eden/live/unexpired", unexpired);
  for (const [suffix, tags] of Object.entries(mistags(expired))) {
    fake.addStack(`eden-preview-${suffix}`, tags);
    fake.addFile(`fs-00000000abcdef${(16 + Object.keys(mistags(expired)).indexOf(suffix)).toString(16)}f`, tags);
    fake.addGroup(`/eden/live/${suffix}`, tags);
  }
  const dry = await sweep(fake.api, scope);
  assert(dry.ok && dry.inventoryComplete && fake.writes.length === 0, `dry run wrote: ${JSON.stringify(fake.writes)}`);
  const result = await sweep(fake.api, scope, { apply: true });
  assert(result.ok, JSON.stringify(result.error));
  assert.deepEqual(result.removed, [
    { kind: "stack", id: good },
    { kind: "efs", id: goodFs },
    { kind: "logs", id: arn("logs", "log-group:/eden/live/good") },
  ]);
  // Every write names a proved resource: no mistagged or unexpired stack, file system or log group is ever deleted.
  assert.deepEqual(fake.writes, [
    ["deleteStack", good],
    ["deleteFileSystem", goodFs],
    ["deleteLogGroup", "/eden/live/good"],
  ]);
  const remaining = result.remaining.map(({ id }) => id);
  assert(remaining.length === 1 + 1 + 1, `expected only the unexpired resources to remain listed: ${remaining.join(", ")}`);
  assert(result.remaining.every(({ reason }) => reason === "unexpired"));
});

test("sweep deletes a stack holding every resource kind the Eden template renders", async () => {
  // The kind list comes from the template source itself, so a kind the template grows cannot drift out of the
  // sweeper's allow-list: a missing one would strand a live run's cleanup with AWS_SWEEP_STACK_KIND_UNKNOWN.
  const source = await readFile(fileURLToPath(new URL("../../packages/cli/src/eve-aws-template.ts", import.meta.url)), "utf8");
  const kinds = [...source.matchAll(/resource\("(AWS::[^"]+)"/gu)].map((match) => match[1]);
  assert(kinds.length >= 15, `the template renders fewer kinds than expected: ${kinds.length}`);
  const fake = fakeAccount();
  const full = fake.addStack("eden-preview-template-members", expired, kinds);
  const result = await sweep(fake.api, scope, { apply: true });
  assert(result.ok, JSON.stringify(result.error));
  assert(fake.writes.some(([operation]) => operation === "deleteStack"), `sweep never deleted the full-kind stack: ${JSON.stringify(fake.writes)}`);
  assert(result.removed.some(({ id }) => id === full), "the full-kind stack was not in the removed list");
});

test("sweep refuses rather than treating a changed tag set as proof", async () => {
  const fake = fakeAccount();
  // The exact identity, but the expiry still ahead: nothing may go, and nothing writes.
  fake.addStack("eden-preview-held", unexpired);
  const result = await sweep(fake.api, scope, { apply: true });
  assert(result.ok && result.removed.length === 0 && fake.writes.length === 0);
});

test("harness redaction removes secret material in plain and JSON-escaped form", () => {
  const needle = 'synthetic%"\\password.28';
  const escaped = JSON.stringify(needle).slice(1, -1);
  const needles = [...new Set([needle, escaped])].sort((a, b) => b.length - a.length);
  assert(escaped !== needle, "the test needle must escape differently inside JSON");
  const serialized = JSON.stringify({ note: `the password is ${needle}`, nested: ["x" + needle + "y"] });
  const clean = redact(serialized, needles);
  assertNoSecrets(clean, [needle, escaped], "redacted harness output");
  assert(!clean.includes(escaped) && clean.includes("<redacted>"));
  assertNoSecrets(redact("prefix " + needle + " suffix", needles), [needle], "redacted plain text");
});

test("exported log events are redacted before they are written and read back clean", async (t) => {
  const needle = 'synthetic%"\\password.28';
  const escaped = JSON.stringify(needle).slice(1, -1);
  const needles = [needle, escaped];
  const directory = await mkdtemp(join(tmpdir(), "eden-live-aws-smoke-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fakeLogs = {
    region: scope.region,
    async call(service, operation) {
      assert(service === "logs" && operation === "filterLogEvents");
      return { events: [
        { logStreamName: "eve/1", message: `eve started with ${needle}`, timestamp: 1770000000000 },
        { logStreamName: "eve/1", message: "nothing secret here", timestamp: 1770000001000 },
      ] };
    },
  };
  const redacting = (text) => redact(text, [...new Set(needles)].sort((a, b) => b.length - a.length));
  const path = await exportLogEvents(fakeLogs, "/eden/live/run", { directory, redact: redacting });
  const written = await readFile(path, "utf8");
  assertNoSecrets(written, needles, "exported log events");
  assert(!written.includes(escaped));
  const parsed = JSON.parse(written);
  assert(parsed.events.length === 2 && parsed.events[0].message.includes("<redacted>"));
  await assertCleanRecords(directory, needles);
});
