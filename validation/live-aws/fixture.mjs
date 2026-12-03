import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { URL } from "node:url";
import { arnSuffix, isAwsError, pages, pinScope, refersTo, sameTags, tagList, until } from "./aws.mjs";
import { deleteOrphan, deleteStack, logArn, readLogGroup, readStack, stackMembers, stackName } from "./sweep.mjs";

const bundle = new URL("./fixture/rds-roots.crt", import.meta.url);
const template = new URL("./fixture.json", import.meta.url);
const user = "eden_fixture";
const database = "eden";
const sgId = /^sg-(?:[0-9a-f]{8}|[0-9a-f]{17})$/u;

export async function fixtureCa(region) {
  const bytes = await readFile(bundle, "utf8");
  assert(createHash("sha256").update(bytes).digest("hex") === "ededeb143900f5350699f1b1d92a5d5bc0848c5cd6a7f66e46616489ca4f7cfe");
  const certs = bytes.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/gu) ?? [];
  const ca = certs.map((pem) => [pem, new X509Certificate(pem)]).filter(([, cert]) =>
    cert.subject.split("\n").includes(`CN=Amazon RDS ${region} Root CA RSA2048 G1`));
  assert(ca.length === 1 && ca[0][1].ca && ca[0][1].subject === ca[0][1].issuer &&
    ca[0][1].verify(ca[0][1].publicKey), "The fixture does not bundle an RDS root for this region.");
  return ca[0][0] + "\n";
}

export function stackOutputs(stack) {
  assert(Array.isArray(stack.row.Outputs));
  const outputs = Object.fromEntries(stack.row.Outputs.map(({ OutputKey, OutputValue }) => {
    assert(typeof OutputKey === "string" && typeof OutputValue === "string" && OutputValue);
    return [OutputKey, OutputValue];
  }));
  assert(Object.keys(outputs).length === stack.row.Outputs.length);
  return outputs;
}

function hasTags(item, expected) {
  return Object.entries(expected).every(([key, value]) => item.tags[key] === value);
}

async function createEvent(aws, stack, token) {
  return (await pages(aws, "cfn", "describeStackEvents", { StackName: stack.id }, "StackEvents"))
    .some((event) => event.StackId === stack.id && event.PhysicalResourceId === stack.id &&
      event.LogicalResourceId === stack.name && event.ResourceType === "AWS::CloudFormation::Stack" &&
      event.ClientRequestToken === token && event.ResourceStatus === "CREATE_IN_PROGRESS");
}

async function fixtureStack(aws, scope, receipt) {
  const stack = await readStack(aws, scope, receipt.id);
  assert(stack && stack.name === receipt.name && hasTags(stack, receipt.tags) &&
    !stack.row.RoleARN && !stack.row.ParentId && !stack.row.RootId);
  assert(await createEvent(aws, stack, receipt.token), "The fixture create receipt was not confirmed.");
  if (receipt.birth !== undefined) assert(stack.birth === receipt.birth);
  receipt.birth = stack.birth;
  return stack;
}

export async function readDatabase(aws, scope, id) {
  const parameter = { DBInstanceIdentifier: id };
  let response;
  try { response = await aws.call("rds", "describeDBInstances", parameter); } catch (error) {
    if ((isAwsError(error, "DBInstanceNotFoundFault", 404) || isAwsError(error, "DBInstanceNotFound", 404)) &&
      refersTo(error, /\beden-aws-live-[0-9a-f]{32}\b/gu, id)) return null;
    throw error;
  }
  assert(response.Marker === undefined && response.DBInstances?.length === 1);
  const db = response.DBInstances[0];
  assert(db.DBInstanceIdentifier === id && db.DBInstanceArn === `arn:aws:rds:${scope.region}:${scope.account}:db:${id}` &&
    typeof db.DbiResourceId === "string" && /^db-[A-Z0-9]+$/u.test(db.DbiResourceId));
  return db;
}

function rememberDatabase(scope, receipt, db) {
  assert(receipt.databaseResource === undefined || receipt.databaseResource === db.DbiResourceId);
  receipt.databaseResource = db.DbiResourceId;
  const secret = db.MasterUserSecret?.SecretArn;
  assert(receipt.secretArn === undefined || receipt.secretArn === secret);
  if (secret !== undefined) {
    assert(arnSuffix(scope, "secretsmanager", secret, /^secret:rds![\w/+=.@-]+$/u));
    receipt.secretArn = secret;
  }
}

export async function startDatabase(aws, scope, tracks, runId, tags) {
  const name = "eden-aws-live-" + runId.replaceAll("-", "");
  const receipt = { name, tags, token: runId };
  tracks.stack = receipt;
  const source = await readFile(template, "utf8");
  await pinScope(aws, scope);
  const created = await aws.call("cfn", "createStack", {
    StackName: name, ClientRequestToken: runId, TemplateBody: source, Tags: tagList(tags),
    Parameters: [
      { ParameterKey: "Vpc", ParameterValue: scope.vpc },
      { ParameterKey: "Subnets", ParameterValue: scope.subnets.join(",") },
      { ParameterKey: "DatabaseId", ParameterValue: name },
    ],
  });
  assert(stackName(scope, created.StackId) === name);
  receipt.id = created.StackId;
  const stack = await until(async () => {
    const current = await readStack(aws, scope, receipt.id);
    if (!current || current.state === "CREATE_IN_PROGRESS") return false;
    assert(current.state === "CREATE_COMPLETE", "The fixture stack did not commit.");
    return fixtureStack(aws, scope, receipt);
  }, { timeout: 45 * 60_000, interval: 5_000 });
  const out = stackOutputs(stack);
  assert(out.DatabaseId === name && sgId.test(out.DatabaseSecurityGroupId) && sgId.test(out.ClientSecurityGroupId) &&
    out.DatabaseSecurityGroupId !== out.ClientSecurityGroupId);
  const members = await stackMembers(aws, stack.id);
  assert([["Database", "AWS::RDS::DBInstance", name],
    ["DatabaseSecurityGroup", "AWS::EC2::SecurityGroup", out.DatabaseSecurityGroupId],
    ["ClientSecurityGroup", "AWS::EC2::SecurityGroup", out.ClientSecurityGroupId],
  ].every(([logical, type, id]) => members.some((member) => member.logical === logical && member.type === type && member.id === id)));
  const db = await readDatabase(aws, scope, name);
  assert(db && db.DBInstanceStatus === "available" && db.Engine === "postgres" && /^16(?:\.|$)/u.test(db.EngineVersion) &&
    db.DBInstanceClass === "db.t4g.micro" && db.AllocatedStorage === 20 && db.DBName === database && db.MasterUsername === user &&
    db.PubliclyAccessible === false && db.MultiAZ === false && db.BackupRetentionPeriod === 0 && db.StorageEncrypted === true &&
    db.DBSubnetGroup?.VpcId === scope.vpc && db.DBSubnetGroup.Subnets?.length === 2 &&
    new Set(db.DBSubnetGroup.Subnets.map(({ SubnetIdentifier }) => SubnetIdentifier)).size === 2 &&
    db.DBSubnetGroup.Subnets.every(({ SubnetIdentifier }) => scope.subnets.includes(SubnetIdentifier)) &&
    db.VpcSecurityGroups?.length === 1 &&
    db.VpcSecurityGroups[0].VpcSecurityGroupId === out.DatabaseSecurityGroupId &&
    db.CACertificateIdentifier === "rds-ca-rsa2048-g1" && db.Endpoint?.Port === 5432 &&
    typeof db.Endpoint?.Address === "string" && /^[0-9a-z.-]+$/u.test(db.Endpoint.Address) &&
    db.Endpoint.Address.endsWith(`.${scope.region}.rds.amazonaws.com`));
  const { SecurityGroups } = await aws.call("ec2", "describeSecurityGroups", {
    GroupIds: [out.DatabaseSecurityGroupId, out.ClientSecurityGroupId],
  });
  assert(SecurityGroups?.length === 2 && SecurityGroups.every((group) => group.OwnerId === scope.account && group.VpcId === scope.vpc));
  const client = SecurityGroups.find((group) => group.GroupId === out.ClientSecurityGroupId);
  const server = SecurityGroups.find((group) => group.GroupId === out.DatabaseSecurityGroupId);
  assert(client?.IpPermissions?.length === 0 && server?.IpPermissions?.length === 1);
  const [ingress] = server.IpPermissions;
  assert(ingress.IpProtocol === "tcp" && ingress.FromPort === 5432 && ingress.ToPort === 5432 &&
    ingress.UserIdGroupPairs?.length === 1 && ingress.UserIdGroupPairs[0].GroupId === out.ClientSecurityGroupId &&
    !ingress.IpRanges?.length && !ingress.Ipv6Ranges?.length && !ingress.PrefixListIds?.length);
  rememberDatabase(scope, receipt, db);
  const secretArn = receipt.secretArn;
  assert(secretArn);
  await pinScope(aws, scope);
  const secret = await aws.call("secrets", "getSecretValue", { SecretId: secretArn, VersionStage: "AWSCURRENT" });
  assert(secret.ARN === secretArn && typeof secret.SecretString === "string");
  const parsed = JSON.parse(secret.SecretString);
  assert(parsed.username === user && typeof parsed.password === "string" && parsed.password.length >= 12 &&
    [...parsed.password].every((character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) < 127));
  const password = encodeURIComponent(parsed.password);
  const url = new URL(`postgresql://${user}:${password}@${db.Endpoint.Address}:5432/${database}`);
  url.searchParams.set("sslmode", "verify-full");
  url.searchParams.set("sslrootcert", "/workspace/rds-roots.crt");
  return {
    clientGroup: out.ClientSecurityGroupId, dbUrl: url.toString(),
    needles: [...new Set([parsed.password, JSON.stringify(parsed.password).slice(1, -1), password, url.toString()])],
  };
}

export async function writeRuntimeFiles(scratch, auth, dbUrl) {
  const env = join(scratch, "runtime.env");
  const withoutDb = join(scratch, "without-db.env");
  const authLine = `EVE_COMPAT_AUTH_TOKEN=${auth}\n`;
  await writeFile(env, authLine + `WORKFLOW_POSTGRES_URL=${dbUrl}\n`, { mode: 0o600, flag: "wx" });
  await writeFile(withoutDb, authLine, { mode: 0o600, flag: "wx" });
  return { env, withoutDb };
}

export async function createLookalike(aws, scope, tracks, name, tags) {
  const id = logArn(scope, name);
  await pinScope(aws, scope);
  assert(await readLogGroup(aws, scope, id) === null);
  const receipt = { id };
  tracks.lookalikes.push(receipt);
  await aws.call("logs", "createLogGroup", { logGroupName: name, tags });
  const exact = await until(() => readLogGroup(aws, scope, id), { timeout: 30_000 });
  assert(sameTags(exact.tags, tags));
  receipt.log = exact;
}

export async function assertLookalikes(aws, scope, tracks) {
  for (const { id, log } of tracks.lookalikes) {
    const exact = await readLogGroup(aws, scope, id);
    assert(log && exact && exact.birth === log.birth && sameTags(exact.tags, log.tags));
  }
}

export async function removeDatabase(aws, scope, receipt) {
  await pinScope(aws, scope);
  if (!receipt.id) {
    const found = await until(async () => {
      const stacks = await pages(aws, "cfn", "listStacks", {}, "StackSummaries");
      const matches = stacks.filter(({ StackName, StackStatus }) => StackName === receipt.name && StackStatus !== "DELETE_COMPLETE");
      assert(matches.length <= 1);
      if (!matches.length) return false;
      const id = matches[0].StackId;
      const exact = await fixtureStack(aws, scope, { ...receipt, id });
      return exact.id;
    }, { timeout: 45_000 });
    receipt.id = found;
  }
  const stack = await until(async () => {
    const exact = await fixtureStack(aws, scope, receipt);
    return !exact.state.endsWith("_IN_PROGRESS") && exact;
  }, { timeout: 45 * 60_000, interval: 5_000 });
  const db = await readDatabase(aws, scope, receipt.name);
  if (db) {
    assert((await stackMembers(aws, stack.id)).some(({ logical, type, id }) =>
      logical === "Database" && type === "AWS::RDS::DBInstance" && id === receipt.name));
    rememberDatabase(scope, receipt, db);
  }
  await deleteStack(aws, scope, stack);
  await until(async () => await readDatabase(aws, scope, receipt.name) === null, { timeout: 45_000 });
  const snapshots = await pages(aws, "rds", "describeDBSnapshots", {
    DBInstanceIdentifier: receipt.name, SnapshotType: "manual",
  }, "DBSnapshots", "Marker");
  assert(snapshots.length === 0, "A fixture DB snapshot remains.");
  if (receipt.databaseResource) {
    let backups;
    try {
      backups = await pages(aws, "rds", "describeDBInstanceAutomatedBackups", {
        DbiResourceId: receipt.databaseResource,
      }, "DBInstanceAutomatedBackups", "Marker");
    } catch (error) {
      if ((!isAwsError(error, "DBInstanceAutomatedBackupNotFoundFault", 404) &&
        !isAwsError(error, "DBInstanceAutomatedBackupNotFound", 404)) ||
        !refersTo(error, /\bdb-[A-Z0-9]+\b/gu, receipt.databaseResource)) throw error;
      backups = [];
    }
    assert(backups.length === 0, "Fixture automated backups remain.");
  }
  if (receipt.secretArn) await until(async () => {
    try { await aws.call("secrets", "describeSecret", { SecretId: receipt.secretArn }); } catch (error) {
      if (isAwsError(error, "ResourceNotFoundException", 400)) return true;
      throw error;
    }
    return false;
  }, { timeout: 45_000 });
}

export async function removeLookalike(aws, scope, receipt) {
  assert(receipt.log, "The log group create did not yield a birth receipt.");
  await deleteOrphan(aws, scope, receipt.log);
}
