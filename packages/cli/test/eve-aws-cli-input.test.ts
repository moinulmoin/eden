import { link, mkdir, mkdtemp, readFile, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test, vi } from "vitest";

import { EveCliError } from "../src/eve.js";
import { parseAwsConfig, readAwsConfig } from "../src/eve-aws-config.js";
import { AwsRequestFailure } from "../src/eve-aws-api.js";
import { AWS_FENCE_REFUSED_ENV_KEYS, AWS_GENERATION_ID, AWS_POSTGRES_ENV_OVERRIDES, awsFailure, type AwsDeployment } from "../src/eve-aws-contract.js";
import {
  buildEveCandidateMock, canary, dbUrl, evidence, fakeProvider, fixture, imageId, invoke, jsonOutcome, password, prepareAwsRuntime, transaction, type Provider, unexpected,
} from "./fixtures/aws-cli.js";

const retained = [{ id: "fs-11223344", reason: "The owned file system is retained." }];

const awsConfig = {
  account: "123456789012",
  region: "us-east-1",
  vpc: "vpc-11223344",
  subnets: ["subnet-11223344", "subnet-55667788"],
  hostname: "eve.example.test",
  certificateArn: "arn:aws:acm:us-east-1:123456789012:certificate/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
};

test("refuses a cfnRoleArn with one fast config error and no AWS access, whatever its value", async () => {
  for (const value of [
    "arn:aws:iam::123456789012:role/eden-test-provisioner", "not-an-arn", null, 42,
  ]) {
    const { settings } = await fixture();
    const configFlag = settings.config.split("=", 2)[1]!;
    await writeFile(configFlag, JSON.stringify({ ...awsConfig, cfnRoleArn: value }));
    const provider = fakeProvider();
    const outcome = await jsonOutcome(["deploy", ...Object.values(settings)], provider);
    expect(outcome.code).toBe(1);
    expect(outcome.result).toMatchObject({ ok: false, error: {
      code: "EVE_AWS_CONFIG_INVALID",
      message: expect.stringContaining("cfnRoleArn"),
      remediation: expect.stringContaining("nonsecret AWS config"),
    } });
    expect(provider).not.toHaveBeenCalled();
  }
  expect(() => parseAwsConfig(JSON.stringify({ cfnRoleArn: "anything", account: 1 }))).toThrow(expect.objectContaining({
    code: "EVE_AWS_CONFIG_INVALID", message: expect.stringContaining("cfnRoleArn"),
  }));
});

test("the nonsecret AWS file resolves from cwd and preserves explicit optional inputs", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-aws-config-")));
  try {
    const details = { ...awsConfig, profile: "eden-sandbox", dbSecurityGroup: "sg-11223344" };
    const path = join(root, "aws.json");
    await writeFile(path, JSON.stringify(details));
    await expect(readAwsConfig(root, "aws.json")).resolves.toEqual(details);
    expect(parseAwsConfig(JSON.stringify(awsConfig))).toEqual(awsConfig);
    await writeFile(path, Buffer.from([0xff]));
    await expect(readAwsConfig(root, path)).rejects.toMatchObject({
      code: "EVE_AWS_CONFIG_INVALID", remediation: expect.stringContaining("nonsecret AWS config and retry"),
    });
    await expect(readAwsConfig(root, "missing.json")).rejects.toMatchObject({ code: "EVE_AWS_CONFIG_INVALID" });
    await expect(readAwsConfig(root, ".")).rejects.toMatchObject({ code: "EVE_AWS_CONFIG_INVALID" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  ["array", "[]"],
  ["invalid JSON", "fixture-do-not-print"],
  ["unknown credential field", JSON.stringify({ ...awsConfig, fixture_do_not_print: "fixture-do-not-print" })],
  ["unknown AWS endpoint field", JSON.stringify({ ...awsConfig, endpoint: "https://fixture-do-not-print.invalid" })],
  ["duplicate decoded key", JSON.stringify(awsConfig).replace("{", '{"\u0061ccount":"fixture-do-not-print",')],
  ["nested key hidden by a duplicate field", JSON.stringify(awsConfig).replace("{", '{"account":{"fixture-do-not-print":1,"fixture-do-not-print":2},')],
  ["numeric account", JSON.stringify({ ...awsConfig, account: 123456789012 })],
  ["empty profile", JSON.stringify({ ...awsConfig, profile: "" })],
  ["null option", JSON.stringify({ ...awsConfig, dbSecurityGroup: null })],
  ["invalid region", JSON.stringify({ ...awsConfig, region: "https://us-east-1" })],
  ["wrong VPC type", JSON.stringify({ ...awsConfig, vpc: "subnet-11223344" })],
  ["one subnet", JSON.stringify({ ...awsConfig, subnets: ["subnet-11223344"] })],
  ["same subnet twice", JSON.stringify({ ...awsConfig, subnets: ["subnet-11223344", "subnet-11223344"] })],
  ["invalid SG ID", JSON.stringify({ ...awsConfig, dbSecurityGroup: "sg-abc" })],
  ["IP hostname", JSON.stringify({ ...awsConfig, hostname: "127.0.0.1" })],
  ["wildcard hostname", JSON.stringify({ ...awsConfig, hostname: "*.example.test" })],
  ["uppercase hostname", JSON.stringify({ ...awsConfig, hostname: "EVE.example.test" })],
  ["port in hostname", JSON.stringify({ ...awsConfig, hostname: "eve.example.test:443" })],
  ["URI hostname", JSON.stringify({ ...awsConfig, hostname: "https://eve.example.test/path" })],
  ["trailing dot", JSON.stringify({ ...awsConfig, hostname: "eve.example.test." })],
  ["ALB rule hostname limit", JSON.stringify({ ...awsConfig, hostname: `${"a".repeat(63)}.${"b".repeat(63)}.test` })],
  ["nonletter final label", JSON.stringify({ ...awsConfig, hostname: "eve.example.xn--p1ai" })],
  ["malformed certificate ARN", JSON.stringify({ ...awsConfig, certificateArn: "arn:aws:acm:us-east-1:123456789012:certificate/not-an-id" })],
])("refuses %s with one safe config error and a next action", (_label, text) => {
  expect(() => parseAwsConfig(text)).toThrow(expect.objectContaining({
    code: "EVE_AWS_CONFIG_INVALID", source: "aws",
    message: expect.not.stringContaining("fixture-do-not-print"),
    remediation: expect.stringContaining("retry"),
  }));
});

test.each([
  { certificateArn: awsConfig.certificateArn.replace("123456789012", "321098765432") },
  { certificateArn: awsConfig.certificateArn.replace("us-east-1", "us-west-2") },
])("refuses another certificate ARN scope even if the syntax is valid", (fields) => {
  expect(() => parseAwsConfig(JSON.stringify({ ...awsConfig, ...fields }))).toThrow(expect.objectContaining({
    code: "EVE_AWS_SCOPE_MISMATCH", remediation: expect.stringContaining("account and region"),
  }));
});

test.each(["DescribeRouteTables", "DescribeCertificate"].flatMap((action) => (["503", "timeout"] as const).map((kind) => [action, kind] as const)))(
  "reports the failed %s read with retry guidance for %s", async (action, kind) => {
    const txn = await transaction();
    txn.aws.control.readback = async (sent, _request, original) => {
      if (sent === action) throw new AwsRequestFailure(kind === "503"
        ? { name: "ServiceUnavailable", message: canary, $fault: "server",
          $metadata: { httpStatusCode: 503, requestId: "synthetic-read-response" }, $response: { statusCode: 503 } }
        : Object.assign(new Error(canary), { name: "TimeoutError" }));
      return original();
    };
    const outcome = await txn.invoke("preflight");
    expect(outcome.code).toBe(1);
    expect(outcome.result).toMatchObject({ ok: false, error: {
      code: "EVE_AWS_ACCESS_FAILED", message: `AWS could not complete the required ${action} read.`,
      remediation: expect.stringContaining("Retry eden preflight --target aws"),
    } });
    expect(outcome.serialized).not.toContain(canary);
    expect(outcome.result).not.toHaveProperty("cause");
    expect(txn.aws.writes).toEqual([]);
  },
);
const deployment: AwsDeployment = {
  status: "deployed", origin: "https://eve.example.test",
  dns: { status: "pending", record: { name: "eve.example.test", type: "CNAME", value: "eden-1.us-east-1.elb.amazonaws.com" } },
  stackId: "arn:aws:cloudformation:us-east-1:123456789012:stack/eden-example/11111111-1111-4111-8111-111111111111",
  taskDefinitionArn: "arn:aws:ecs:us-east-1:123456789012:task-definition/eden-example-service:1",
  taskArn: `arn:aws:ecs:us-east-1:123456789012:task/eden-example/${"b".repeat(32)}`,
  imageDigest: `sha256:${"d".repeat(64)}`,
};

test("prints each warning in human output", async () => {
  const { settings } = await fixture();
  const flags = Object.entries(settings).filter(([key]) => key !== "envFile").map(([, flag]) => flag);
  const provider = fakeProvider({
    async destroy(request, _options, checks, _state, emit) {
      emit({ command: "eden destroy", target: "aws", ok: true, environment: request.environment, name: request.name,
        status: "destroyed", retained, checks, warnings: [{ id: "EVE_AWS_DATA_RETAINED", message: "Eden retained storage.", remediation: "Delete it by hand." }] });
    },
  });
  const outcome = await invoke(["destroy", ...flags], provider);
  expect(outcome.code).toBe(0);
  expect(outcome.stdout.join("")).toContain("! EVE_AWS_DATA_RETAINED — Eden retained storage.\n  → Delete it by hand.");
});

test.each((["destroyed", "absent"] as const).flatMap((status) => (["JSON", "text"] as const).map((format) => [status, format] as const)))(
  "keeps proved destroy status %s after cleanup fails in %s", async (status, format) => {
    const { settings } = await fixture();
    const flags = Object.entries(settings).filter(([key]) => key !== "envFile").map(([, flag]) => flag);
    const provider = fakeProvider({
      async destroy(request, _options, checks, _state, emit) {
        emit({ command: "eden destroy", target: "aws", ok: true, environment: request.environment, name: request.name,
          status, retained, checks, warnings: [] });
        throw new EveCliError({ code: "CLEANUP_UNVERIFIED", source: "aws",
          message: "The operation lock could not be released.", remediation: "Inspect the exact operation lock." });
      },
    });
    const argv = ["destroy", ...flags];
    if (format === "JSON") {
      const outcome = await jsonOutcome(argv, provider);
      expect(outcome.code).toBe(1);
      expect(outcome.result).toMatchObject({ ok: false, status, retained,
        error: { code: "CLEANUP_UNVERIFIED", remediation: "Inspect the exact operation lock." } });
    } else {
      const outcome = await invoke(argv, provider);
      expect(outcome.code).toBe(1);
      expect(outcome.stdout).toEqual([]);
      expect(outcome.stderr.join("")).toContain(`The AWS target is proved ${status}.`);
      expect(outcome.stderr.join("")).toContain("CLEANUP_UNVERIFIED");
      expect(outcome.stderr.join("")).toContain("Inspect the exact operation lock.");
    }
  },
);

test.each([
  ["target", "EVE_TARGET_INVALID"], ["project", "EVE_PROJECT_INVALID"], ["environment", "EVE_ENV_INVALID"],
  ["name", "EVE_NAME_REQUIRED"], ["config", "EVE_AWS_CONFIG_INVALID"], ["envFile", "EVE_ENV_FILE_INVALID"],
] as const)("AWS deploy refuses missing %s without selecting a provider", async (missing, code) => {
  const { settings } = await fixture();
  const provider = fakeProvider();
  const flags = Object.entries(settings).filter(([key]) => key !== missing).map(([, flag]) => flag);
  const outcome = await jsonOutcome(["deploy", ...flags], provider);
  expect(outcome.code).toBe(1);
  expect(outcome.result).toMatchObject({
    command: "eden deploy", ok: false, target: "aws", candidate: null,
    environment: missing === "environment" ? null : "preview", name: missing === "name" ? null : "fixture",
    error: { code, remediation: expect.any(String) },
  });
  expect(outcome.result).not.toHaveProperty("deployment");
  expect(provider).not.toHaveBeenCalled();
});

test("refuses another target and never echoes an unknown flag or prints human failures to stdout", async () => {
  const provider = fakeProvider();
  const wrong = await jsonOutcome(["preflight", "--target", "docker"], provider);
  expect(wrong.result).toMatchObject({ ok: false, error: { code: "EVE_TARGET_INVALID" } });
  const human = await invoke(["preflight", `--${canary}`], provider);
  expect(human.code).toBe(1);
  expect(human.stdout).toEqual([]);
  expect(human.stderr.join("")).toContain("EVE_OPTION_UNKNOWN");
  expect(human.stderr.join("")).not.toContain(canary);
  expect(provider).not.toHaveBeenCalled();
});

test("destroy accepts only explicit selectors and never reads an env file or builds an image", async () => {
  const { root, settings: { envFile, ...flags } } = await fixture();
  const destroy = vi.fn<Provider["destroy"]>(async ({ environment, name }, _options, checks, _state, emit) => {
    emit({ command: "eden destroy", target: "aws", ok: true, environment, name, status: "absent", retained, checks, warnings: [] });
  });
  const provider = fakeProvider({ destroy, checkAccess: unexpected, inspectTarget: unexpected });
  const withEnvFile = await jsonOutcome(["destroy", ...Object.values(flags), envFile], provider);
  expect(withEnvFile.result).toMatchObject({
    ok: false, status: "failed", retained: [], error: { code: "EVE_ENV_FILE_UNSUPPORTED" },
  });
  expect(provider).not.toHaveBeenCalled();
  const withoutEnvFile = await jsonOutcome(["destroy", ...Object.values(flags)], provider);
  expect(withoutEnvFile.code).toBe(0);
  expect(withoutEnvFile.result).toEqual({
    command: "eden destroy", target: "aws", ok: true, environment: "preview", name: "fixture",
    status: "absent", checks: [], warnings: [], retained,
  });
  expect(destroy.mock.calls[0]?.[0]).toEqual({ projectRoot: root, environment: "preview", name: "fixture" });
});

test.each([
  [`DATABASE_URL=${dbUrl}\n`, "EVE_AWS_POSTGRES_UNAVAILABLE"],
  [`WORKFLOW_POSTGRES_URL=${dbUrl.replace("verify-full", "require")}\n`, "EVE_AWS_POSTGRES_UNAVAILABLE"],
  [`WORKFLOW_POSTGRES_URL=${dbUrl.replace("db.example.test", "db-pooler.example.test")}\n`, "EVE_AWS_POSTGRES_UNAVAILABLE"],
  [`WORKFLOW_POSTGRES_URL=${dbUrl}&sslmode=disable\n`, "EVE_AWS_POSTGRES_UNAVAILABLE"],
  [`WORKFLOW_POSTGRES_URL=${dbUrl}&host=other.example.test\n`, "EVE_AWS_POSTGRES_UNAVAILABLE"],
  [`WORKFLOW_POSTGRES_URL=${dbUrl.replace("db.example.test", "192.0.2.18")}\n`, "EVE_AWS_POSTGRES_UNAVAILABLE"],
  [`WORKFLOW_POSTGRES_URL=${dbUrl.replace("db.example.test", "[2001:db8::18]")}\n`, "EVE_AWS_POSTGRES_UNAVAILABLE"],
  [`WORKFLOW_POSTGRES_URL=${dbUrl.replace(/:[^@]+@/u, "://user:@")}\n`, "EVE_AWS_POSTGRES_UNAVAILABLE"],
  [`WORKFLOW_POSTGRES_URL=${dbUrl.replace("/eden?", "/edén?")}\n`, "EVE_AWS_POSTGRES_UNAVAILABLE"],
  [`WORKFLOW_POSTGRES_URL=${dbUrl}&sslnegotiation=direct\n`, "EVE_AWS_POSTGRES_UNAVAILABLE"],
  [`WORKFLOW_POSTGRES_URL=${dbUrl}&keepAlive=true\n`, "EVE_AWS_POSTGRES_UNAVAILABLE"],
  [`WORKFLOW_POSTGRES_URL=${dbUrl}&keepAliveInitialDelayMillis=1000\n`, "EVE_AWS_POSTGRES_UNAVAILABLE"],
  [`WORKFLOW_POSTGRES_URL=${dbUrl.replace("%2Fworkspace%2Frds-roots.crt", "rds-roots.crt")}\n`, "EVE_AWS_POSTGRES_UNAVAILABLE"],
  [`WORKFLOW_POSTGRES_URL=${dbUrl.replace("%2Fworkspace%2Frds-roots.crt", ".%2Fcerts%2Frds-roots.crt")}\n`, "EVE_AWS_POSTGRES_UNAVAILABLE"],
  [`WORKFLOW_POSTGRES_URL=${dbUrl.replace("%2Fworkspace%2Frds-roots.crt", "")}\n`, "EVE_AWS_POSTGRES_UNAVAILABLE"],
  [`WORKFLOW_POSTGRES_URL=${dbUrl}&application_name=50%\n`, "EVE_AWS_POSTGRES_UNAVAILABLE"],
  [`WORKFLOW_POSTGRES_URL=${dbUrl}&application_name=\u017f\n`, "EVE_AWS_POSTGRES_UNAVAILABLE"],
  [`WORKFLOW_POSTGRES_URL=${dbUrl.replace("rds-roots.crt", "rds%zzroots.crt")}\n`, "EVE_AWS_POSTGRES_UNAVAILABLE"],
  [`WORKFLOW_POSTGRES_URL=${dbUrl.replace("sslrootcert=%2Fworkspace%2Frds-roots.crt", "SSLROOTCERT=rds-roots.crt")}\n`, "EVE_AWS_POSTGRES_UNAVAILABLE"],
  [`WORKFLOW_POSTGRES_URL=${dbUrl.replace("sslrootcert=", "SslRootCert=")}\n`, "EVE_AWS_POSTGRES_UNAVAILABLE"],
  [`WORKFLOW_POSTGRES_URL=${dbUrl}\nAWS_CONTAINER_CREDENTIALS_RELATIVE_URI=${canary}\n`, "EVE_ENV_RESERVED_VARIABLE"],
  [`WORKFLOW_POSTGRES_URL=${dbUrl}\nEXTRA=${"é".repeat(32768)}\n`, "EVE_ENV_FILE_INVALID"],
] as const)("rejects invalid database or protected env case %# before provider access", async (contents, code) => {
  const { settings } = await fixture(contents);
  const provider = fakeProvider();
  const outcome = await jsonOutcome(["preflight", ...Object.values(settings)], provider);
  expect(outcome.code).toBe(1);
  expect(outcome.result).toMatchObject({ ok: false, candidate: null, error: { code, remediation: expect.any(String) } });
  expect(provider).not.toHaveBeenCalled();
});

test.each([
  ["an absolute", dbUrl],
  ["no", dbUrl.replace("&sslrootcert=%2Fworkspace%2Frds-roots.crt", "")],
  ["an already encoded password and an encoded absolute", dbUrl.replace(password, "p%40ss")],
])("preflight accepts %s sslrootcert in the database URL", async (_case, url) => {
  const { settings } = await fixture(`WORKFLOW_POSTGRES_URL=${url}\n`);
  const provider = fakeProvider();
  const outcome = await jsonOutcome(["preflight", ...Object.values(settings)], provider);
  expect(outcome.result, outcome.serialized).toMatchObject({ ok: true });
});

test("a relative sslrootcert stops an update before AWS drains the serving release", async () => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  const serving = await readlink(txn.current);
  const writes = txn.aws.writes.length;
  await writeFile(join(txn.root, "runtime.input"), `WORKFLOW_POSTGRES_URL=${dbUrl.replace("%2Fworkspace%2Frds-roots.crt", "rds-roots.crt")}\n`);
  const outcome = await txn.invoke("deploy");
  expect(outcome.code).toBe(1);
  expect(outcome.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_POSTGRES_UNAVAILABLE", remediation: expect.stringContaining("sslrootcert") } });
  expect(txn.aws.writes).toHaveLength(writes);
  expect(txn.aws.desired).toBe(1);
  expect(await readlink(txn.current)).toBe(serving);
});

test.each([
  ["a stray % in a query value", `${dbUrl}&application_name=50%`, false],
  ["a bare % in the password", dbUrl.replace(password, "pa%ss"), false],
  ["an upper-case relative SSLROOTCERT", dbUrl.replace("sslrootcert=%2Fworkspace%2Frds-roots.crt", "SSLROOTCERT=rds-roots.crt"), false],
  ["an already encoded password with an encoded absolute sslrootcert", dbUrl.replace(password, "p%40ss"), true],
] as const)("%s on an update (accepted: %s)", async (_case, url, accepted) => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  const serving = await readlink(txn.current);
  const writes = txn.aws.writes.length;
  await writeFile(join(txn.root, "runtime.input"), `WORKFLOW_POSTGRES_URL=${url}\n`);
  const outcome = await txn.invoke("deploy");
  if (accepted) {
    expect(outcome.result, outcome.serialized).toMatchObject({ ok: true });
    expect(outcome.serialized).not.toContain("p%40ss");
    return;
  }
  expect(outcome.code).toBe(1);
  expect(outcome.result).toMatchObject({ ok: false, error: {
    code: "EVE_AWS_POSTGRES_UNAVAILABLE", remediation: expect.stringMatching(/sslmode and sslrootcert in lower case.*encode a literal % as %25 and keep existing %XX escapes/u),
  } });
  expect(txn.aws.writes).toHaveLength(writes);
  expect(txn.aws.desired).toBe(1);
  expect(await readlink(txn.current)).toBe(serving);
});

test("preflight matches the task wrapper's exported refused keys and Postgres predicate", async () => {
  const wrapper = await readFile(new URL("../src/eve-aws-entry.ts", import.meta.url), "utf8");
  const keys = /export const EVE_AWS_REFUSED_ENV_KEYS = Object\.freeze\((\[[^\]]+\]) as const\);/u.exec(wrapper)?.[1];
  expect(keys).toBeDefined();
  expect(JSON.parse(keys!.replace(/,\s*\]$/u, "]"))).toEqual(AWS_FENCE_REFUSED_ENV_KEYS);
  const wrapperRule = /Object\.keys\(process\.env\)\.some\(\(name\) =>\s*(\/\^[^\r\n]+\$\/u)\.test\(name\)/u.exec(wrapper)?.[1];
  expect(AWS_POSTGRES_ENV_OVERRIDES.toString()).toBe(wrapperRule);
});

test.each([
  "PGHOST", "PGHOSTADDR", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD", "PGPASSFILE",
  "PGSERVICE", "PGSERVICEFILE", "PGSSL", "PGSSLMODE", "PGSSLROOTCERT", "PGSSLCERT", "PGSSLKEY",
  "PGSSLNEGOTIATION", "PGSSL_FUTURE_SETTING", "PGOPTIONS", "PGREPLICATION", "PGBINARY",
  "PGCLIENT_ENCODING", "PGAPPNAME", "PGCONNECT_TIMEOUT", "NODE_PG_FORCE_NATIVE",
  ...AWS_FENCE_REFUSED_ENV_KEYS, "LD_PRELOAD", "DYLD_INSERT_LIBRARIES",
])("rejects the wrapper's reserved env name %s before provider access", async (key) => {
  const { settings } = await fixture(`WORKFLOW_POSTGRES_URL=${dbUrl}\n${key}=${canary}\n`);
  const provider = fakeProvider();
  const outcome = await jsonOutcome(["preflight", ...Object.values(settings)], provider);
  expect(outcome.code).toBe(1);
  expect(outcome.result).toMatchObject({
    ok: false, candidate: null,
    error: { code: "EVE_ENV_RESERVED_VARIABLE", remediation: expect.any(String) },
  });
  expect(provider).not.toHaveBeenCalled();
});

test("refuses an env file with a second hard link before it can enter the source snapshot", async () => {
  const { root, settings } = await fixture();
  await link(join(root, "runtime.input"), join(root, "authored-input.txt"));
  const provider = fakeProvider();
  const outcome = await jsonOutcome(["preflight", ...Object.values(settings)], provider);
  expect(outcome.result).toMatchObject({ ok: false, candidate: null, error: { code: "EVE_ENV_FILE_INVALID" } });
  expect(provider).not.toHaveBeenCalled();
});

test.each([
  ["AWS_SHARED_CREDENTIALS_FILE", "ci/aws.ini"],
  ["AWS_CONFIG_FILE", ".aws/config"],
  ["AWS_WEB_IDENTITY_TOKEN_FILE", "ci/token"],
  ["web_identity_token_file of profile ci", "ci/token"],
] as const)("preflight and deploy refuse %s inside the project before the build; destroy still runs", async (source, file) => {
  const { root, settings } = await fixture();
  await mkdir(join(root, dirname(file)), { recursive: true });
  await writeFile(join(root, file), `${canary}\n`);
  const outside = await mkdtemp(join(tmpdir(), "eden-aws-outside-"));
  try {
    if (source.startsWith("AWS_")) vi.stubEnv(source, join(root, file));
    else {
      await writeFile(join(outside, "config"), `[profile ci]\nrole_arn = arn:aws:iam::123456789012:role/ci\nweb_identity_token_file = ${join(root, file)}\n`);
      await writeFile(join(outside, "credentials"), "");
      vi.stubEnv("AWS_CONFIG_FILE", join(outside, "config"));
      vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", join(outside, "credentials"));
      await writeFile(join(root, "aws.json"), JSON.stringify({ ...JSON.parse(await readFile(join(root, "aws.json"), "utf8")), profile: "ci" }));
    }
    for (const command of ["preflight", "deploy"]) {
      const provider = fakeProvider();
      const outcome = await jsonOutcome([command, ...Object.values(settings)], provider);
      expect(outcome.code).toBe(1);
      expect(outcome.result).toMatchObject({ ok: false, candidate: null, error: {
        code: "EVE_AWS_CREDENTIALS_IN_PROJECT",
        message: `${source} resolves inside the project at ${file}, and the project is copied into the image.`,
        remediation: "Move the named AWS credential, config, web-identity or token-cache file out of the project, point the named variable or profile setting at its new path, then rerun the same command.",
      } });
      expect(provider).not.toHaveBeenCalled();
    }
    const flags = Object.entries(settings).filter(([key]) => key !== "envFile").map(([, flag]) => flag);
    const destroy = await jsonOutcome(["destroy", ...flags], fakeProvider({
      async destroy(request, _options, checks, _state, emit) {
        emit({ command: "eden destroy", target: "aws", ok: true, environment: request.environment, name: request.name,
          status: "absent", retained: [], checks, warnings: [] });
      },
    }));
    expect(destroy.result).toMatchObject({ ok: true, status: "absent" });
  } finally {
    vi.unstubAllEnvs();
    await rm(outside, { recursive: true, force: true });
  }
});

test("preflight and deploy refuse a web-identity token reached through a source_profile chain", async () => {
  const { root, settings } = await fixture();
  await mkdir(join(root, "ci"), { recursive: true });
  await writeFile(join(root, "ci/token"), `${canary}\n`);
  const outside = await mkdtemp(join(tmpdir(), "eden-aws-outside-"));
  try {
    await writeFile(join(outside, "credentials"), `[base]\nrole_arn = arn:aws:iam::123456789012:role/base\nweb_identity_token_file = ${join(root, "ci/token")}\n`);
    await writeFile(join(outside, "config"), "[profile ci]\nrole_arn = arn:aws:iam::123456789012:role/ci\nsource_profile = base\n");
    vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", join(outside, "credentials"));
    vi.stubEnv("AWS_CONFIG_FILE", join(outside, "config"));
    await writeFile(join(root, "aws.json"), JSON.stringify({ ...JSON.parse(await readFile(join(root, "aws.json"), "utf8")), profile: "ci" }));
    for (const command of ["preflight", "deploy"]) {
      const provider = fakeProvider();
      const outcome = await jsonOutcome([command, ...Object.values(settings)], provider);
      expect(outcome.code).toBe(1);
      expect(outcome.result).toMatchObject({ ok: false, candidate: null, error: {
        code: "EVE_AWS_CREDENTIALS_IN_PROJECT",
        message: `web_identity_token_file of profile base resolves inside the project at ci/token, and the project is copied into the image.`,
      } });
      expect(provider).not.toHaveBeenCalled();
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(outside, { recursive: true, force: true });
  }
});

test("preflight and deploy refuse a login_session cache directory inside the project before the build; destroy still runs", async () => {
  const { root, settings } = await fixture();
  const home = join(root, "ci");
  await mkdir(join(home, ".aws", "login", "cache"), { recursive: true });
  const outside = await mkdtemp(join(tmpdir(), "eden-aws-outside-"));
  try {
    await writeFile(join(outside, "credentials"), "");
    await writeFile(join(outside, "config"), "[profile ci]\nlogin_session = us-east-1:fixture\n");
    vi.stubEnv("HOME", home);
    vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", join(outside, "credentials"));
    vi.stubEnv("AWS_CONFIG_FILE", join(outside, "config"));
    await writeFile(join(root, "aws.json"), JSON.stringify({ ...JSON.parse(await readFile(join(root, "aws.json"), "utf8")), profile: "ci" }));
    for (const command of ["preflight", "deploy"]) {
      const provider = fakeProvider();
      const outcome = await jsonOutcome([command, ...Object.values(settings)], provider);
      expect(outcome.code).toBe(1);
      expect(outcome.result).toMatchObject({ ok: false, candidate: null, error: {
        code: "EVE_AWS_CREDENTIALS_IN_PROJECT",
        message: `login_session credential cache of the profile chain resolves inside the project at ${join("ci", ".aws", "login", "cache")}, and the project is copied into the image.`,
      } });
      expect(provider).not.toHaveBeenCalled();
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(outside, { recursive: true, force: true });
  }
});

test("preflight refuses AWS_LOGIN_CACHE_DIRECTORY inside the project even without a profile", async () => {
  const { root, settings } = await fixture();
  await mkdir(join(root, "ci"), { recursive: true });
  vi.stubEnv("AWS_LOGIN_CACHE_DIRECTORY", join(root, "ci"));
  const provider = fakeProvider();
  const outcome = await jsonOutcome(["preflight", ...Object.values(settings)], provider);
  expect(outcome.code).toBe(1);
  expect(outcome.result).toMatchObject({ ok: false, candidate: null, error: {
    code: "EVE_AWS_CREDENTIALS_IN_PROJECT",
    message: "AWS_LOGIN_CACHE_DIRECTORY resolves inside the project at ci, and the project is copied into the image.",
  } });
  expect(provider).not.toHaveBeenCalled();
});

test("capture refuses a project file that is the same file as a login_session cache token outside the project", async () => {
  const { root, settings } = await fixture();
  const outside = await mkdtemp(join(tmpdir(), "eden-aws-outside-"));
  try {
    const cache = join(outside, "cache");
    await mkdir(cache, { recursive: true });
    await writeFile(join(cache, "token.json"), `${canary}\n`);
    await writeFile(join(outside, "credentials"), "");
    await writeFile(join(outside, "config"), "[profile ci]\nlogin_session = us-east-1:fixture\n");
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "eve-fixture", private: true, packageManager: "pnpm@11.21.0" }));
    await writeFile(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\nsettings:\n  autoInstallPeers: true\n");
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src/index.ts"), "export const value = 1;\n");
    await mkdir(join(root, "ci"), { recursive: true });
    await link(join(cache, "token.json"), join(root, "ci", "config.json"));
    vi.stubEnv("AWS_LOGIN_CACHE_DIRECTORY", cache);
    vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", join(outside, "credentials"));
    vi.stubEnv("AWS_CONFIG_FILE", join(outside, "config"));
    await writeFile(join(root, "aws.json"), JSON.stringify({ ...JSON.parse(await readFile(join(root, "aws.json"), "utf8")), profile: "ci" }));
    // The real candidate build exercises capture: the failure lands before any builder or
    // provider call, and its check row must carry the credential code without a prefix.
    const actual = await vi.importActual("../src/eve-candidate.js");
    vi.mocked(buildEveCandidateMock).mockImplementation(actual.buildEveCandidate);
    const provider = fakeProvider();
    const outcome = await jsonOutcome(["preflight", ...Object.values(settings)], provider);
    expect(outcome.code).toBe(1);
    expect(outcome.result.error?.code).toBe("EVE_AWS_CREDENTIALS_IN_PROJECT");
    expect(outcome.result.checks).toContainEqual(expect.objectContaining({
      id: "EVE_AWS_CREDENTIALS_IN_PROJECT", status: "failed",
    }));
    expect(outcome.serialized).not.toContain("EVE-EVE_AWS_CREDENTIALS_IN_PROJECT");
    expect(outcome.serialized).not.toContain(canary);
    // The candidate build failed at capture, before its builder could run: no Docker or
    // image evidence exists in the result.
    expect(outcome.result.candidate).toBeNull();
  } finally {
    vi.unstubAllEnvs();
    await rm(outside, { recursive: true, force: true });
  }
});

test("preflight refuses a credential_process file inside the project", async () => {
  const { root, settings } = await fixture();
  await mkdir(join(root, "ci"), { recursive: true });
  await writeFile(join(root, "ci/helper.sh"), "#!/bin/sh\n");
  const outside = await mkdtemp(join(tmpdir(), "eden-aws-outside-"));
  try {
    await writeFile(join(outside, "credentials"), "[ci]\naws_access_key_id = AKIAFIXTURE\naws_secret_access_key = fixture\n");
    await writeFile(join(outside, "config"), `[profile ci]\ncredential_process = cat ${join(root, "ci/helper.sh")}\n`);
    vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", join(outside, "credentials"));
    vi.stubEnv("AWS_CONFIG_FILE", join(outside, "config"));
    await writeFile(join(root, "aws.json"), JSON.stringify({ ...JSON.parse(await readFile(join(root, "aws.json"), "utf8")), profile: "ci" }));
    const provider = fakeProvider();
    const outcome = await jsonOutcome(["preflight", ...Object.values(settings)], provider);
    expect(outcome.code).toBe(1);
    expect(outcome.result).toMatchObject({ ok: false, error: {
      code: "EVE_AWS_CREDENTIALS_IN_PROJECT",
      message: `credential_process of profile ci resolves inside the project at ci/helper.sh, and the project is copied into the image.`,
    } });
    expect(provider).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
    await rm(outside, { recursive: true, force: true });
  }
});

test.each([
  ["AWS_WEB_IDENTITY_TOKEN_FILE", undefined],
  ["AWS_SHARED_CREDENTIALS_FILE", "ci"],
] as const)("preflight refuses a missing or unreadable credential path: %s", async (variable, profile) => {
  const { root, settings } = await fixture();
  const outside = await mkdtemp(join(tmpdir(), "eden-aws-outside-"));
  try {
    const missing = join(outside, "missing");
    vi.stubEnv(variable, missing);
    if (variable === "AWS_SHARED_CREDENTIALS_FILE") vi.stubEnv("AWS_CONFIG_FILE", join(outside, "config"));
    if (profile !== undefined) {
      await writeFile(join(outside, "config"), "[profile ci]\nrole_arn = arn:aws:iam::123456789012:role/ci\nsource_profile = base\n");
      await writeFile(join(root, "aws.json"), JSON.stringify({ ...JSON.parse(await readFile(join(root, "aws.json"), "utf8")), profile }));
    }
    const provider = fakeProvider();
    const outcome = await jsonOutcome(["preflight", ...Object.values(settings)], provider);
    expect(outcome.code).toBe(1);
    expect(outcome.result).toMatchObject({ ok: false, candidate: null, error: {
      code: "EVE_AWS_CREDENTIALS_UNREADABLE", remediation: expect.any(String),
    } });
    expect(outcome.result.error?.message).toContain(variable);
    expect(provider).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
    await rm(outside, { recursive: true, force: true });
  }
});

test("preflight proves a candidate without preparing an archive or applying it", async () => {
  const { settings } = await fixture();
  const provider = fakeProvider();
  const argv = ["preflight", ...Object.values(settings)];
  const invalidHarness = await jsonOutcome(argv, provider, { harnessMemoryMiB: 1024 });
  expect(invalidHarness.result).toMatchObject({ ok: false, error: { code: "EVE_AWS_CONFIG_INVALID" } });
  expect(provider).not.toHaveBeenCalled();
  const outcome = await jsonOutcome(argv, provider);
  expect(outcome.code).toBe(0);
  expect(outcome.result).toMatchObject({
    command: "eden preflight", ok: true, candidate: { generationId: expect.stringMatching(AWS_GENERATION_ID), imageDigest: imageId },
    checks: expect.arrayContaining([{ id: "AWS-WORLD", status: "passed", message: expect.any(String) }]),
  });
  expect(outcome.result).not.toHaveProperty("deployment");
  expect(prepareAwsRuntime).not.toHaveBeenCalled();
});

test("deploy stops before preparing the runtime when exact ownership was not proved", async () => {
  const { settings } = await fixture();
  const provider = fakeProvider({
    async inspectTarget() {
      return { checks: [], warnings: [], readExact: async () => ({ failureChecks: () => [] }) };
    },
  });
  const outcome = await jsonOutcome(["deploy", ...Object.values(settings)], provider);
  expect(outcome.code).toBe(1);
  expect(outcome.result).toMatchObject({
    command: "eden deploy", ok: false, candidate: { generationId: expect.stringMatching(AWS_GENERATION_ID) },
    error: { code: "EVE_AWS_OWNERSHIP_UNPROVEN", source: "aws" },
  });
  expect(outcome.result).not.toHaveProperty("deployment");
  expect(prepareAwsRuntime).not.toHaveBeenCalled();
});

test.each(["success", "cleanup-failed", "apply-failed"] as const)("deploy preserves proof only after promotion (%s)", async (behavior) => {
  const { settings } = await fixture();
  const dispose = vi.fn(async () => { if (behavior === "cleanup-failed") throw new Error(canary); });
  vi.mocked(prepareAwsRuntime).mockResolvedValue({
    ...evidence, imageId, cleanup: { ...evidence.cleanup, imageRetained: true },
    archive: { configDigest: imageId, digest: deployment.imageDigest, manifest: "{}", blobs: [], dispose: async () => {} },
    revalidate: async () => {}, dispose,
  });
  const provider = fakeProvider({
    async apply(_request, _options, { result, verified, onPromotion }) {
      if (result.command !== "eden preflight" || !result.ok || result.candidate.generationId !== verified.candidate.generationId ||
          !verified.runtimeEvidence.ok || result.candidate.imageDigest !== imageId) {
        throw awsFailure("EVE_AWS_OWNERSHIP_UNPROVEN", "The verified candidate did not reach apply.");
      }
      if (behavior === "apply-failed") throw new Error(`Raw SDK payload: ${canary}`);
      const proof = { ...result, candidate: { ...result.candidate, imageDigest: deployment.imageDigest },
        command: "eden deploy", deployment, retained } as const;
      onPromotion(proof);
      return { result: proof };
    },
  });
  const outcome = await jsonOutcome(["deploy", ...Object.values(settings)], provider);
  expect(outcome.code).toBe(behavior === "success" ? 0 : 1);
  expect(outcome.result).toMatchObject({
    command: "eden deploy", ok: behavior === "success",
    candidate: { generationId: expect.stringMatching(AWS_GENERATION_ID), imageDigest: behavior === "apply-failed" ? imageId : deployment.imageDigest },
  });
  if (behavior === "success") expect(outcome.result).not.toHaveProperty("error");
  else expect(outcome.result).toMatchObject({
    error: { code: behavior === "cleanup-failed" ? "CLEANUP_UNVERIFIED" : "EVE_EXECUTION_FAILED", remediation: expect.any(String) },
  });
  expect(dispose).toHaveBeenCalledOnce();
  if (behavior !== "apply-failed") expect(outcome.result).toMatchObject({ deployment, retained });
  else {
    expect(outcome.result).not.toHaveProperty("deployment");
    expect(outcome.result).not.toHaveProperty("retained");
    expect(outcome.serialized).not.toContain("Raw SDK payload");
  }
});

const notFound = (structured: boolean) => new AwsRequestFailure({
  name: "ResourceNotFoundException", message: canary, $fault: "client",
  $metadata: { httpStatusCode: 400, ...(structured ? { requestId: "synthetic-read-response" } : {}) },
  ...(structured ? { $response: { statusCode: 400 } } : {}),
});

test.each([true, false])("preflight advises fixing certificateArn only for a structured ACM not-found (structured: %s)", async (structured) => {
  const txn = await transaction();
  txn.aws.control.readback = async (action, _request, original) => {
    if (action === "DescribeCertificate") throw notFound(structured);
    return original();
  };
  const outcome = await txn.invoke("preflight");
  expect(outcome.code).toBe(1);
  const failure = structured
    ? { code: "EVE_AWS_NETWORK_INVALID", message: "ACM has no certificate with the configured certificateArn in the selected account and region.",
      remediation: expect.stringContaining("Set certificateArn in the AWS config") }
    : { code: "EVE_AWS_ACCESS_FAILED", message: "AWS could not complete the required DescribeCertificate read.",
      remediation: expect.stringContaining("Retry eden preflight --target aws") };
  expect(outcome.result).toMatchObject({ ok: false, error: failure });
  if (structured) {
    expect(outcome.result.checks).toContainEqual(expect.objectContaining({ id: "AWS-NETWORK", status: "failed", remediation: failure.remediation }));
  }
  expect(outcome.serialized).not.toContain(canary);
  expect(txn.aws.writes).toEqual([]);
});

test("preflight refuses a VPC Block Public Access ingress block without an exclusion and makes no writes", async () => {
  const txn = await transaction();
  const reads: string[] = [];
  txn.aws.control.readback = async (action, _request, original) => {
    reads.push(action);
    if (action === "DescribeVpcBlockPublicAccessOptions") {
      return { VpcBlockPublicAccessOptions: { State: "update-complete", InternetGatewayBlockMode: "block-ingress", ExclusionsAllowed: "allowed" } };
    }
    return original();
  };
  const outcome = await txn.invoke("preflight");
  expect(outcome.code).toBe(1);
  expect(outcome.result).toMatchObject({ ok: false, error: {
    code: "EVE_AWS_PUBLIC_ACCESS_BLOCKED", source: "aws", message: expect.stringContaining("block-ingress"),
    remediation: expect.stringContaining("The account owner decides"),
  } });
  expect(outcome.result.checks).toContainEqual(expect.objectContaining({ id: "AWS-NETWORK", status: "failed" }));
  expect(reads).toContain("DescribeVpcBlockPublicAccessExclusions");
  expect(txn.aws.writes).toEqual([]);
});

test.each([
  ["a /28 subnet", { CidrBlock: "10.0.1.0/28", AvailableIpAddressCount: 11 }, /is a \/28 with 11 free/u],
  ["seven free addresses", { AvailableIpAddressCount: 7 }, /is a \/24 with 7 free/u],
  ["no reported free addresses", { AvailableIpAddressCount: undefined }, /an unreported number of free/u],
])("a first create refuses %s before any write, while an existing stack keeps deploying", async (_case, subnet, message) => {
  const txn = await transaction();
  const small = (action: string, original: () => Promise<Record<string, unknown>>) => async () => {
    const reply = await original();
    if (action !== "DescribeSubnets") return reply;
    const [first, ...rest] = reply.Subnets as Record<string, unknown>[];
    return { ...reply, Subnets: [{ ...first, ...subnet }, ...rest] };
  };
  txn.aws.control.readback = (action, _request, original) => small(action, original)();
  for (const command of ["preflight", "deploy"] as const) {
    const outcome = await txn.invoke(command);
    expect(outcome.code).toBe(1);
    expect(outcome.result).toMatchObject({ ok: false, error: {
      code: "EVE_AWS_NETWORK_INVALID", message: expect.stringMatching(message),
      remediation: expect.stringContaining("/27 or larger with at least 8 free IPv4 addresses"),
    } });
    expect(outcome.result.checks).toContainEqual(expect.objectContaining({ id: "AWS-NETWORK", status: "failed" }));
  }
  expect(txn.aws.writes).toEqual([]);
  txn.aws.control.readback = undefined;
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  txn.aws.control.readback = (action, _request, original) => small(action, original)();
  expect((await txn.invoke("preflight")).result).toMatchObject({ ok: true });
  expect((await txn.invoke("deploy")).result).toMatchObject({ ok: true });
});

const MIB = 1024 * 1024;
test.each([
  ["an image whose uncached parts exceed the journal", [1, 20_000, 20_000, 20_000, 1], /60002 MiB of layer data can need 12018 journaled AWS mutations.*at most 9999/u],
  ["a layer that needs more than 4,200 parts of 5 MiB", [1, 21_001, 1], /21001 MiB can need more than 4200 ECR upload parts/u],
])("deploy refuses %s before it drains the serving release", async (_case, sizes, message) => {
  const txn = await transaction();
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  const serving = await readlink(txn.current);
  const writes = txn.aws.writes.length;
  const prepared = vi.mocked(prepareAwsRuntime).getMockImplementation()!;
  vi.mocked(prepareAwsRuntime).mockImplementation(async (...args) => {
    const runtime = await prepared(...args);
    const blobs = sizes.map((mib, index) => ({ digest: `sha256:${String(index).repeat(64)}`, size: mib * MIB, read: unexpected }));
    return { ...runtime, archive: { ...runtime.archive, blobs } };
  });
  const outcome = await txn.invoke("deploy");
  expect(outcome.code).toBe(1);
  expect(outcome.result).toMatchObject({ ok: false, error: {
    code: "EVE_AWS_IMAGE_TOO_LARGE", source: "aws", message: expect.stringMatching(message),
    remediation: expect.stringContaining("Reduce the image's uncached layer data"),
  } });
  expect(outcome.result.checks).toContainEqual(expect.objectContaining({ id: "AWS-IMAGE", status: "failed" }));
  expect(txn.aws.writes).toHaveLength(writes);
  expect(txn.aws.desired).toBe(1);
  expect(await readlink(txn.current)).toBe(serving);
});
