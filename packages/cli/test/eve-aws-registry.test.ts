import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { chmod, mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { ECRClient, ListTagsForResourceCommand, type ListTagsForResourceResponse } from "@aws-sdk/client-ecr";
import { afterEach, describe, expect, test, vi } from "vitest";

import { AwsRequestFailure, type AwsData, type AwsRead } from "../src/eve-aws-api.js";
import type { AwsConfig } from "../src/eve-aws-config.js";
import {
  publishAwsImage, readAwsImages, readAwsRepository, type AwsMutation,
} from "../src/eve-aws-registry.js";
import { EveCliError } from "../src/eve.js";

const config: AwsConfig = {
  account: "123456789012", region: "us-east-1", hostname: "example.test",
  vpc: "vpc-11223344", subnets: ["subnet-11223344", "subnet-55667788"],
  certificateArn: "arn:aws:acm:us-east-1:123456789012:certificate/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
};
const repo = {
  name: "eden-f00d",
  arn: `arn:aws:ecr:${config.region}:${config.account}:repository/eden-f00d`,
};
const scope = { repositoryName: repo.name, registryId: config.account };
const repositoryUri = `${config.account}.dkr.ecr.${config.region}.amazonaws.com/${repo.name}`;
const registryHost = `${config.account}.dkr.ecr.${config.region}.amazonaws.com`;
const createdAt = new Date("2026-12-03T10:00:00.000Z");
const tag = "aws-11111111-1111-4111-8111-111111111111";
const otherTag = "aws-22222222-2222-4222-8222-222222222222";
const imageId = `sha256:${"c".repeat(64)}`;
const remoteValue = "private-registry-data";
const unproven = { code: "EVE_AWS_OWNERSHIP_UNPROVEN", remediation: expect.any(String) };
const tempRoots: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(tempRoots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function repositoryRead(overrides: AwsData = {}): AwsRead {
  return async (action, input) => {
    if (action === "DescribeRepositories") {
      expect(input).toEqual({ registryId: config.account, repositoryNames: [repo.name] });
      return { repositories: [{
        ...scope, repositoryArn: repo.arn, repositoryUri, createdAt,
        imageTagMutability: "IMMUTABLE", encryptionConfiguration: { encryptionType: "AES256" }, ...overrides,
      }] };
    }
    if (action === "ECR:ListTagsForResource") {
      expect(input).toEqual({ resourceArn: repo.arn });
      return { tags: [{ Key: "dev.eden.manager", Value: "eden" }] } satisfies ListTagsForResourceResponse;
    }
    expect(input).toEqual(scope);
    const policy = action === "GetRepositoryPolicy" ? "Repository" : "Lifecycle";
    expect(action).toBe(`Get${policy}Policy`);
    throw new AwsRequestFailure({
      name: `${policy}PolicyNotFoundException`,
      message: `${policy} policy does not exist for the repository with name '${repo.name}' in the registry with id '${config.account}'`,
    });
  };
}

const digestOf = (bytes: string | Buffer) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
// What docker push sends: a schema-2 manifest whose config descriptor is the verified local image's digest, keyed by
// the release so every tag's bytes differ. Its sha256 is the digest ECR pins for the tag.
const manifestFor = (release: string, configDigest = imageId) => JSON.stringify({
  schemaVersion: 2, mediaType: "application/vnd.docker.distribution.manifest.v2+json",
  config: { mediaType: "application/vnd.docker.container.image.v1+json", digest: configDigest, size: 2 },
  layers: [{ mediaType: "application/vnd.docker.image.rootfs.diff.tar.gzip", digest: digestOf(`${repositoryUri}:${release}:layer`), size: 3 }],
});
const digestFor = (release: string, configDigest = imageId) => digestOf(manifestFor(release, configDigest));

// The registry ECR the push flow reads: a tag either is absent or names the immutable digest of its image. The
// mutation records the journaled write, performs the send exactly as the transaction does (a thrown send only means
// the reply is lost), and proves the outcome from the evidence reads alone.
function registry() {
  const images = new Map<string, string>();
  const manifestByDigest = new Map<string, string>();
  const calls: { action: string; input: Readonly<AwsData> }[] = [];
  const writes: typeof calls = [];
  const receipts: { action: string; fields: AwsData }[] = [];
  const read: AwsRead = async (action, input) => {
    calls.push({ action, input });
    if (action === "GetAuthorizationToken") {
      expect(input).toEqual({});
      return { authorizationData: [{ authorizationToken: "fixture-auth-token", proxyEndpoint: `https://${registryHost}` }] };
    }
    expect(input).toMatchObject(scope);
    if (action === "ListImages") {
      expect(input.filter).toEqual({ tagStatus: "ANY", imageStatus: "ANY" });
      const entries = [...images].map(([imageTag, imageDigest]) => ({ imageTag, imageDigest }));
      const start = input.nextToken === undefined ? 0 : Number(input.nextToken);
      return { imageIds: entries.slice(start, start + 1), ...(start + 1 < entries.length ? { nextToken: String(start + 1) } : {}) };
    }
    const [id] = input.imageIds as [{ imageTag?: string; imageDigest?: string }];
    const entry = id.imageTag === undefined ? [...images].find(([, digest]) => digest === id.imageDigest)
      : [...images].find(([imageTag]) => imageTag === id.imageTag);
    // As AWS documents them: DescribeImages throws ImageNotFoundException for a missing selection and answers successes
    // without a failures array; BatchGetImage keeps its failures entries.
    // https://docs.aws.amazon.com/AmazonECR/latest/APIReference/API_DescribeImages.html
    if (action === "DescribeImages") {
      if (entry === undefined) {
        throw new AwsRequestFailure({ name: "ImageNotFoundException", message: `The image with imageId '${JSON.stringify(id)}' does not exist` });
      }
      return { imageDetails: [{ ...scope, imageDigest: entry[1], imageTags: [entry[0]] }] };
    }
    expect(action).toBe("BatchGetImage");
    return entry === undefined
      ? { images: [], failures: [{ imageId: id, failureCode: "ImageNotFound", failureReason: remoteValue }] }
      : { images: [{ ...scope, imageId: { imageTag: entry[0], imageDigest: entry[1] },
        imageManifest: manifestByDigest.get(entry[1]) }], failures: [] };
  };
  const mutate: AwsMutation = async (action, input, fields, evidence, send) => {
    writes.push({ action, input });
    expect(send).toBeDefined();
    const reply = await send!().catch(() => undefined);
    for (let poll = 0; poll < 3; poll++) {
      const proved = await evidence(reply);
      if (proved !== undefined) {
        receipts.push({ action, fields: proved });
        return { ...fields, ...proved };
      }
    }
    throw new EveCliError({ code: "DEPLOY_INDETERMINATE", source: "aws", message: "Reconcile the exact AWS request." });
  };
  // What the daemon's push leaves in the registry: the tag pinned to the sha256 of its manifest bytes.
  const land = (release: string, configDigest = imageId) => {
    const manifest = manifestFor(release, configDigest);
    manifestByDigest.set(digestOf(manifest), manifest);
    images.set(release, digestOf(manifest));
  };
  return { calls, writes, receipts, images, read, mutate, land, manifestByDigest };
}

// A fake Docker CLI on PATH in the style of eve-runtime-image.test.ts: it logs every invocation's arguments and
// environment, and can be told to fail its push without landing anything.
async function writeFakeDocker(root: string, options: { failPush?: boolean } = {}) {
  const bin = join(root, "bin");
  await mkdir(bin, { recursive: true });
  const log = join(root, "docker-log.jsonl");
  await writeFile(join(bin, "docker"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, env: {
  PATH: process.env.PATH, DOCKER_CONFIG: process.env.DOCKER_CONFIG, HOME: process.env.HOME,
} }) + "\\n");
if (args[0] === "image" && args[1] === "tag") process.exit(0);
if (args[0] === "push") {
  if (${JSON.stringify(options.failPush ?? false)}) {
    process.stderr.write("denied: requested access to the resource is denied\\n");
    process.exit(1);
  }
  process.exit(0);
}
process.stderr.write("unexpected docker invocation\\n");
process.exit(1);
`, { mode: 0o700 });
  await chmod(join(bin, "docker"), 0o700);
  return { bin, log };
}

async function dockerLog(log: string) {
  return (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as {
    args: string[]; env: Record<string, string | undefined>;
  });
}

// The production runner, run against the fake executable: docker image tag, then docker push, with only the given
// environment overrides.
async function realRunner(args: string[], environment: Readonly<Record<string, string>>) {
  const { execFile } = await import("node:child_process");
  await new Promise<void>((resolve, reject) => {
    execFile("docker", args, {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, ...environment },
    }, (error) => error === null ? resolve() : reject(error));
  });
}

async function staged() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-aws-registry-test-")));
  tempRoots.push(root);
  const scratch = join(root, "tmp");
  const project = join(root, "project");
  await mkdir(scratch);
  await mkdir(project);
  vi.stubEnv("TMPDIR", scratch);
  return { root, scratch, project };
}

const escapees = async (scratch: string) => (await readdir(scratch)).filter((name) => name.startsWith("eden-aws-ecr-"));

test("proves the exact native private repository and both scoped policy absences", async () => {
  await expect(readAwsRepository(repositoryRead(), config, repo.name, repo.arn)).resolves.toEqual({
    id: repo.name, uri: repositoryUri, createdAt: createdAt.toISOString(),
    tags: { "dev.eden.manager": "eden" }, configuration: expect.stringMatching(/^[a-f0-9]{64}$/u),
  });
  await expect(readAwsRepository(repositoryRead({ repositoryUri: remoteValue }), config, repo.name, repo.arn))
    .rejects.toMatchObject(unproven);
  await expect(readAwsRepository(repositoryRead({ imageTagMutability: "IMMUTABLE_WITH_EXCLUSION" }), config, repo.name, repo.arn))
    .rejects.toMatchObject({ code: "EVE_AWS_DRIFT", remediation: expect.any(String) });
  await expect(readAwsRepository(repositoryRead({ encryptionConfiguration: { encryptionType: "KMS" } }), config, repo.name, repo.arn))
    .rejects.toMatchObject({ code: "EVE_AWS_DRIFT", remediation: expect.any(String) });
});

test("reads the pinned ECR SDK's capitalized tag members without changing the lowercase response field", async () => {
  const client = new ECRClient({
    region: config.region, maxAttempts: 1, credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
    requestHandler: { async handle() {
      return { response: { statusCode: 200, headers: { "content-type": "application/x-amz-json-1.1" },
        body: Buffer.from('{"tags":[{"Key":"dev.eden.manager","Value":"eden"}]}') } };
    } },
  });
  try {
    const read: AwsRead = async (action, input) => action === "ECR:ListTagsForResource"
      ? client.send(new ListTagsForResourceCommand({ resourceArn: String(input.resourceArn) }))
      : repositoryRead()(action, input);
    await expect(readAwsRepository(read, config, repo.name, repo.arn)).resolves.toMatchObject({ tags: { "dev.eden.manager": "eden" } });
  } finally {
    client.destroy();
  }
});

test.each([
  [{ key: "dev.eden.manager", value: "eden" }],
  [{ Key: "dev.eden.manager", Value: "eden" }, { Key: "dev.eden.manager", Value: "foreign" }],
])("refuses wrongly cased or duplicate ECR tags", async (tags) => {
  const read: AwsRead = async (action, input) => action === "ECR:ListTagsForResource" ? { tags } : repositoryRead()(action, input);
  await expect(readAwsRepository(read, config, repo.name, repo.arn)).rejects.toMatchObject(unproven);
});

test("refuses generic NotFound, wrong-registry typed absence, and present policies without revealing their payload", async () => {
  for (const name of ["RepositoryNotFoundException", "RepositoryPolicyNotFoundException"]) {
    const read: AwsRead = async (action, input) => {
      if (action !== "GetRepositoryPolicy") return repositoryRead()(action, input);
      throw new AwsRequestFailure({
        name,
        message: `Repository policy does not exist for the repository with name '${repo.name}' in the registry with id '${
          name === "RepositoryNotFoundException" ? config.account : remoteValue
        }'`,
      });
    };
    const result = readAwsRepository(read, config, repo.name, repo.arn);
    await expect(result).rejects.toMatchObject(unproven);
    await expect(result).rejects.not.toThrow(remoteValue);
  }
  const read: AwsRead = (action, input) => action === "GetLifecyclePolicy"
    ? Promise.resolve({ ...scope, lifecyclePolicyText: remoteValue })
    : repositoryRead()(action, input);
  const result = readAwsRepository(read, config, repo.name, repo.arn);
  await expect(result).rejects.toMatchObject({ code: "EVE_AWS_DRIFT", remediation: expect.any(String) });
  await expect(result).rejects.not.toThrow(remoteValue);
});

describe.sequential("the ephemeral Docker push publication", () => {
  test("publishes through a disposable Docker configuration and pins the read-back manifest digest", async () => {
    const { scratch, project } = await staged();
    const fake = await writeFakeDocker(join(scratch, "fixture"));
    vi.stubEnv("PATH", `${fake.bin}:/usr/bin:/bin`);
    const ecr = registry();
    // The push stands in for the daemon: the tag lands exactly when the push succeeds, as the registry would show it.
    const push = async (reference: string, environment: Readonly<Record<string, string>>) => {
      await realRunner(["image", "tag", imageId, reference], environment);
      await realRunner(["push", reference], environment);
      ecr.land(tag);
    };
    const digest = await publishAwsImage(ecr.read, ecr.mutate, { ...repo, uri: repositoryUri }, tag, imageId, push, project);
    expect(digest).toBe(digestFor(tag));
    expect(ecr.writes).toEqual([{ action: "PutImage", input: { reference: `${repositoryUri}:${tag}` } }]);
    expect(ecr.receipts).toEqual([{ action: "PutImage", fields: {
      repositoryArn: repo.arn, imageTag: tag, imageConfigDigest: imageId, imageDigest: digestFor(tag),
    } }]);
    expect(ecr.calls.map(({ action }) => action)).toEqual(["DescribeImages", "GetAuthorizationToken", "DescribeImages", "BatchGetImage"]);
    const invocations = await dockerLog(fake.log);
    const reference = `${repositoryUri}:${tag}`;
    expect(invocations.map(({ args }) => args)).toEqual([
      ["image", "tag", imageId, reference], ["push", reference],
    ]);
    const dockerConfig = invocations[0]!.env.DOCKER_CONFIG!;
    expect(dockerConfig).toMatch(/eden-aws-ecr-/u);
    expect(dockerConfig.startsWith(scratch)).toBe(true);
    for (const { env } of invocations) expect(env.DOCKER_CONFIG).toBe(dockerConfig);
    expect(await escapees(scratch)).toEqual([]);
  });

  test("leaves no temporary configuration directory and never writes the user's Docker configuration when the push fails", async () => {
    const { root, scratch, project } = await staged();
    const fake = await writeFakeDocker(join(scratch, "fixture"), { failPush: true });
    vi.stubEnv("PATH", `${fake.bin}:/usr/bin:/bin`);
    const userConfig = join(root, "user-docker", "config.json");
    await mkdir(join(root, "user-docker"), { recursive: true });
    await writeFile(userConfig, '{"auths":{}}\n');
    vi.stubEnv("DOCKER_CONFIG", join(root, "user-docker"));
    const ecr = registry();
    let directory: string | undefined;
    const push = async (reference: string, environment: Readonly<Record<string, string>>) => {
      directory = String(environment.DOCKER_CONFIG);
      expect(Object.keys(environment)).toEqual(["DOCKER_CONFIG"]);
      expect(directory).not.toBe(join(root, "user-docker"));
      await realRunner(["image", "tag", imageId, reference], environment);
      await realRunner(["push", reference], environment);
    };
    const outcome = publishAwsImage(ecr.read, ecr.mutate, { ...repo, uri: repositoryUri }, tag, imageId, push, project);
    await expect(outcome).rejects.toMatchObject({ code: "DEPLOY_INDETERMINATE" });
    await expect(outcome).rejects.not.toThrow("denied");
    expect(directory).toBeDefined();
    expect(directory!.startsWith(scratch)).toBe(true);
    expect(await escapees(scratch)).toEqual([]);
    expect(await readFile(userConfig, "utf8")).toBe('{"auths":{}}\n');
    const invocations = await dockerLog(fake.log);
    expect(invocations.map(({ args }) => args[0] === "image" ? "tag" : args[0])).toEqual(["tag", "push"]);
    for (const { env } of invocations) expect(env.DOCKER_CONFIG).toBe(directory);
    expect(ecr.images.has(tag)).toBe(false);
    expect(ecr.receipts).toEqual([]);
  });

  test("writes the registry authorization only into the disposable config.json, mode 0600, gone afterwards", async () => {
    const { scratch, project } = await staged();
    const ecr = registry();
    const seen: { directory: string; content: string; mode: number }[] = [];
    const push = async (_reference: string, environment: Readonly<Record<string, string>>) => {
      const directory = String(environment.DOCKER_CONFIG);
      const file = join(directory, "config.json");
      seen.push({ directory, content: await readFile(file, "utf8"), mode: (await stat(file)).mode & 0o777 });
      ecr.land(tag);
    };
    await publishAwsImage(ecr.read, ecr.mutate, { ...repo, uri: repositoryUri }, tag, imageId, push, project);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.content).toBe(JSON.stringify({ auths: { [registryHost]: { auth: "fixture-auth-token" } } }));
    expect(seen[0]!.mode).toBe(0o600);
    expect(await escapees(scratch)).toEqual([]);
    expect((await readdir(scratch)).filter((name) => name !== "fixture" && !name.startsWith("eden-aws-ecr-test"))).toEqual([]);
  });

  test("refuses to reuse an immutable tag before any mutation is journaled", async () => {
    const { scratch, project } = await staged();
    const ecr = registry();
    ecr.land(otherTag);
    ecr.land(tag);
    await expect(publishAwsImage(ecr.read, ecr.mutate, { ...repo, uri: repositoryUri }, tag, imageId, async () => {}, project))
      .rejects.toMatchObject(unproven);
    expect(ecr.writes).toEqual([]);
    expect(await escapees(scratch)).toEqual([]);
  });

  test.each([
    ["a foreign repository URI", { ...repo, uri: "123456789012.dkr.ecr.us-west-2.amazonaws.com/eden-f00d" }],
    ["a URI outside the repository", { ...repo, uri: `${registryHost}/other` }],
  ])("refuses %s without reading authorization", async (_label, repository) => {
    const ecr = registry();
    await expect(publishAwsImage(ecr.read, ecr.mutate, repository, tag, imageId, async () => {}, tmpdir()))
      .rejects.toMatchObject(unproven);
    expect(ecr.calls).toEqual([]);
    expect(ecr.writes).toEqual([]);
  });

  test.each([
    ["no authorization data", { authorizationData: [] }],
    ["another registry's endpoint", { authorizationData: [{ authorizationToken: "fixture-auth-token", proxyEndpoint: "https://210987654321.dkr.ecr.us-east-1.amazonaws.com" }] }],
    ["an empty token", { authorizationData: [{ authorizationToken: "", proxyEndpoint: `https://${registryHost}` }] }],
  ])("refuses %s for the registry authorization", async (_label, reply) => {
    const { scratch, project } = await staged();
    const ecr = registry();
    const read: AwsRead = async (action, input) => action === "GetAuthorizationToken" ? reply : ecr.read(action, input);
    await expect(publishAwsImage(read, ecr.mutate, { ...repo, uri: repositoryUri }, tag, imageId, async () => {}, project))
      .rejects.toMatchObject(unproven);
    expect(ecr.writes).toEqual([]);
    expect(await escapees(scratch)).toEqual([]);
  });

  test("never prints the ECR authorization token or the absent image's failure reason", async () => {
    const { scratch, project } = await staged();
    const ecr = registry();
    const read: AwsRead = async (action, input) => action === "GetAuthorizationToken"
      ? { authorizationData: [{ authorizationToken: remoteValue, proxyEndpoint: `https://${registryHost}` }] }
      : ecr.read(action, input);
    const result = publishAwsImage(read, ecr.mutate, { ...repo, uri: repositoryUri }, tag, imageId,
      async () => { throw new Error(remoteValue); }, project);
    await expect(result).rejects.toMatchObject({ code: "DEPLOY_INDETERMINATE" });
    await expect(result).rejects.not.toThrow(remoteValue);
    expect(await escapees(scratch)).toEqual([]);
  });

  test("refuses the publication when the pushed manifest's config is not the verified local image", async () => {
    const { scratch, project } = await staged();
    const ecr = registry();
    const push = async () => {
      // The daemon pushed, but the manifest ECR stored names another config: what the build verified is not what would run.
      ecr.land(tag, `sha256:${"d".repeat(64)}`);
    };
    const outcome = publishAwsImage(ecr.read, ecr.mutate, { ...repo, uri: repositoryUri }, tag, imageId, push, project);
    await expect(outcome).rejects.toMatchObject({
      code: "EVE_AWS_OWNERSHIP_UNPROVEN", remediation: expect.stringContaining("docs/troubleshooting.md"),
    });
    expect(ecr.receipts).toEqual([]);
    expect(await escapees(scratch)).toEqual([]);
  });

  test("a temporary directory inside the project pushes through the user cache instead and leaves nothing in either", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "eden-aws-registry-test-")));
    tempRoots.push(root);
    const project = join(root, "project");
    const projectTmp = join(project, "tmp");
    const home = join(root, "home");
    await mkdir(projectTmp, { recursive: true });
    await mkdir(home);
    vi.stubEnv("TMPDIR", projectTmp);
    vi.stubEnv("HOME", home);
    const ecr = registry();
    let directory: string | undefined;
    const push = async (_reference: string, environment: Readonly<Record<string, string>>) => {
      directory = String(environment.DOCKER_CONFIG);
      ecr.land(tag);
    };
    await publishAwsImage(ecr.read, ecr.mutate, { ...repo, uri: repositoryUri }, tag, imageId, push, project);
    expect(directory).toBeDefined();
    expect(directory!.startsWith(join(home, ".cache"))).toBe(true);
    expect(directory!.startsWith(project)).toBe(false);
    expect((await readdir(projectTmp)).filter((name) => name.startsWith("eden-aws-ecr-"))).toEqual([]);
    expect((await readdir(join(home, ".cache"))).filter((name) => name.startsWith("eden-aws-ecr-"))).toEqual([]);
  });

  test("a project that leaves no safe temporary directory refuses before writing anything", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "eden-aws-registry-test-")));
    tempRoots.push(root);
    const project = join(root, "project");
    const projectTmp = join(project, "tmp");
    await mkdir(projectTmp, { recursive: true });
    vi.stubEnv("TMPDIR", projectTmp);
    // The cache inside the project too: nowhere outside it can hold the credential.
    vi.stubEnv("HOME", join(project, "home"));
    await mkdir(join(project, "home"));
    const ecr = registry();
    await expect(publishAwsImage(ecr.read, ecr.mutate, { ...repo, uri: repositoryUri }, tag, imageId, async () => {}, project))
      .rejects.toMatchObject(unproven);
    expect(ecr.writes).toEqual([]);
    expect((await readdir(projectTmp)).filter((name) => name.startsWith("eden-aws-ecr-"))).toEqual([]);
  });

  test.each(["SIGINT", "SIGTERM"] as const)("%s during the push removes the disposable configuration before dying", async (signal) => {
    const { scratch, project } = await staged();
    const moduleUrl = fileURLToPath(new URL("../dist/eve-aws-registry.js", import.meta.url));
    const apiUrl = fileURLToPath(new URL("../dist/eve-aws-api.js", import.meta.url));
    const script = join(scratch, "publish-child.mjs");
    const manifest = manifestFor(tag);
    const digest = digestOf(manifest);
    await writeFile(script, [
      `const { publishAwsImage } = await import(${JSON.stringify(moduleUrl)});`,
      `const { AwsRequestFailure } = await import(${JSON.stringify(apiUrl)});`,
      "let landed = false;",
      "const read = async (action, input) => {",
      "  if (action === 'GetAuthorizationToken') return { authorizationData: [{ authorizationToken: 'fixture-auth-token', proxyEndpoint: process.argv[3] }] };",
      "  if (action === 'DescribeImages') {",
      "    if (!landed) throw new AwsRequestFailure({ name: 'ImageNotFoundException', message: 'The image does not exist' });",
      `    return { imageDetails: [{ registryId: ${JSON.stringify(config.account)}, repositoryName: ${JSON.stringify(repo.name)}, imageDigest: ${JSON.stringify(digest)}, imageTags: [${JSON.stringify(tag)}] }] };`,
      "  }",
      "  if (action === 'BatchGetImage') {",
      `    return { images: [{ registryId: ${JSON.stringify(config.account)}, repositoryName: ${JSON.stringify(repo.name)}, imageId: { imageTag: ${JSON.stringify(tag)}, imageDigest: ${JSON.stringify(digest)} }, imageManifest: ${JSON.stringify(manifest)} }], failures: [] };`,
      "  }",
      "  throw new Error('unexpected read: ' + action);",
      "};",
      "const mutate = async (action, input, fields, evidence, send) => {",
      "  const reply = await send().then(() => ({}), () => undefined);",
      "  for (let poll = 0; poll < 3; poll++) {",
      "    const proved = await evidence(reply);",
      "    if (proved !== undefined) return { ...fields, ...proved };",
      "  }",
      "  throw new Error('unproved');",
      "};",
      "const push = async () => {",
      "  landed = true;",
      "  // A slow push keeps the process alive on its child process or sockets; the never-firing interval stands in for them.",
      "  setInterval(() => {}, 3_600_000);",
      "  await new Promise(() => {});",
      "};",
      `publishAwsImage(read, mutate, { name: ${JSON.stringify(repo.name)}, arn: ${JSON.stringify(repo.arn)}, uri: ${JSON.stringify(repositoryUri)} }, ${JSON.stringify(tag)}, ${JSON.stringify(imageId)}, push, process.argv[2]).catch(() => process.exit(2));`,
    ].join("\n"), "utf8");
    const child = spawn(process.execPath, [script, project, `https://${registryHost}`], { stdio: "ignore" });
    const exited = new Promise<NodeJS.Signals | null>((resolve) => child.on("close", (_code, by) => resolve(by)));
    const configs = () => readdirSync(scratch).filter((name) => name.startsWith("eden-aws-ecr-"));
    await expect.poll(() => configs().some((name) => existsSync(join(scratch, name, "config.json"))), { timeout: 20_000 }).toBe(true);
    child.kill(signal);
    expect(await exited).toBe(signal);
    expect(configs()).toEqual([]);
  }, 30_000);
});

function recorded(release: string) {
  return new Map([[release, { digest: digestFor(release), configDigest: imageId }]]);
}

test("reads every image page, refusing partial pages, token loops, and foreign tags", async () => {
  const ecr = registry();
  ecr.images.set(tag, digestFor(tag));
  ecr.images.set(otherTag, digestFor(otherTag));
  const expected = new Map([...recorded(tag), ...recorded(otherTag)]);
  await expect(readAwsImages(ecr.read, repo, expected)).resolves.toEqual(expected);
  await expect(readAwsImages(ecr.read, repo, recorded(tag))).rejects.toMatchObject(unproven);
  for (const page of [{}, { imageIds: [], nextToken: "1" }]) {
    const read: AwsRead = (action, input) => action === "ListImages" && input.nextToken !== undefined
      ? Promise.resolve(page)
      : ecr.read(action, input);
    await expect(readAwsImages(read, repo, expected)).rejects.toMatchObject(unproven);
  }
});

test("refuses digest-only metadata as foreign whether or not the image still reads", async () => {
  const listRow = { imageDigest: digestFor(tag) };
  const read: AwsRead = async (action) => {
    if (action === "ListImages") return { imageIds: [listRow] };
    throw new Error(`unexpected read: ${action}`);
  };
  await expect(readAwsImages(read, repo, recorded(tag))).rejects.toMatchObject(unproven);
});
