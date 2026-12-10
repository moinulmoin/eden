import { createHash } from "node:crypto";
import { ECRClient, ListTagsForResourceCommand, type ListTagsForResourceResponse } from "@aws-sdk/client-ecr";
import { expect, test } from "vitest";

import { AwsRequestFailure, type AwsData, type AwsRead } from "../src/eve-aws-api.js";
import type { AwsConfig } from "../src/eve-aws-config.js";
import {
  publishAwsImage, readAwsImages, readAwsRepository, untagAwsImage, type AwsArchive, type AwsMutation,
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
const createdAt = new Date("2026-12-03T10:00:00.000Z");
const tag = "aws-11111111-1111-4111-8111-111111111111";
const otherTag = "aws-22222222-2222-4222-8222-222222222222";
const wrongDigest = `sha256:${"a".repeat(64)}`;
const manifestMediaType = "application/vnd.docker.distribution.manifest.v2+json";
const partSize = 5 * 1024 * 1024;
const remoteValue = "private-registry-data";
const unproven = { code: "EVE_AWS_OWNERSHIP_UNPROVEN", remediation: expect.any(String) };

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

function artifact(layer = Buffer.from("exact compressed layer bytes")): AwsArchive {
  const digestOf = (bytes: Buffer | string) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const blobs = [Buffer.from('{"architecture":"amd64","os":"linux"}'), layer].map((bytes) => ({
    digest: digestOf(bytes), size: bytes.byteLength,
    read: async (offset: number, length: number) => bytes.subarray(offset, offset + length),
  }));
  const [imageConfig, imageLayer] = blobs;
  const manifest = `${JSON.stringify({
    schemaVersion: 2, mediaType: manifestMediaType,
    config: { mediaType: "application/vnd.docker.container.image.v1+json", digest: imageConfig!.digest, size: imageConfig!.size },
    layers: [{
      mediaType: "application/vnd.docker.image.rootfs.diff.tar.gzip", digest: imageLayer!.digest, size: imageLayer!.size,
    }],
  }, null, 2)}\n`;
  return { configDigest: imageConfig!.digest, digest: digestOf(manifest), manifest, blobs };
}

function registry(lost: readonly string[] = []) {
  const tags = new Map<string, string>();
  const manifests = new Map<string, string>();
  const untagged = new Set<string>();
  const layers = new Map<string, number>();
  const uploads = new Map<string, Buffer[]>();
  const calls: { action: string; input: Readonly<AwsData> }[] = [];
  const writes: typeof calls = [];
  const receipts: { action: string; fields: AwsData }[] = [];

  const read: AwsRead = async (action, input) => {
    calls.push({ action, input });
    expect(input).toMatchObject(scope);
    if (action === "ListImages") {
      expect(input.filter).toEqual({ tagStatus: "ANY", imageStatus: "ANY" });
      const entries = [
        ...[...tags].map(([imageTag, imageDigest]) => ({ imageTag, imageDigest })),
        ...[...untagged].map((imageDigest) => ({ imageDigest })),
      ];
      const start = input.nextToken === undefined ? 0 : Number(input.nextToken);
      return { imageIds: entries.slice(start, start + 1), ...(start + 1 < entries.length ? { nextToken: String(start + 1) } : {}) };
    }
    if (action === "BatchCheckLayerAvailability") {
      const [layerDigest] = input.layerDigests as [string];
      const layerSize = layers.get(layerDigest);
      return layerSize === undefined
        ? { layers: [], failures: [{ layerDigest, failureCode: "MissingLayerDigest" }] }
        : { layers: [{ layerDigest, layerAvailability: "AVAILABLE", layerSize }], failures: [] };
    }
    expect(action).toBe("BatchGetImage");
    const [imageId] = input.imageIds as [{ imageTag?: string; imageDigest?: string }];
    if (imageId.imageTag !== undefined) expect(input.acceptedMediaTypes).toEqual([manifestMediaType]);
    const digest = imageId.imageDigest ?? tags.get(imageId.imageTag ?? "");
    const imageManifest = digest === undefined ? undefined : manifests.get(digest);
    return imageManifest === undefined
      ? { images: [], failures: [{ imageId, failureCode: "ImageNotFound", failureReason: remoteValue }] }
      : { images: [{
        ...scope, imageId: { ...imageId, imageDigest: digest }, imageManifest, imageManifestMediaType: manifestMediaType,
      }], failures: [] };
  };
  function write(action: string, input: Readonly<AwsData>): AwsData {
    writes.push({ action, input });
    expect(input).toMatchObject(scope);
    if (action === "InitiateLayerUpload") {
      const uploadId = `12345678-1234-1234-1234-${String(writes.length).padStart(12, "0")}`;
      uploads.set(uploadId, []);
      return { uploadId, partSize };
    }
    if (action === "UploadLayerPart") {
      const chunks = uploads.get(input.uploadId as string)!;
      const bytes = input.layerPartBlob as Buffer;
      const offset = chunks.reduce((size, chunk) => size + chunk.byteLength, 0);
      expect(input.partFirstByte).toBe(offset);
      expect(input.partLastByte).toBe(offset + bytes.byteLength - 1);
      chunks.push(bytes);
      return { ...scope, uploadId: input.uploadId, lastByteReceived: input.partLastByte };
    }
    if (action === "CompleteLayerUpload") {
      const [layerDigest] = input.layerDigests as [string];
      const bytes = Buffer.concat(uploads.get(input.uploadId as string)!);
      expect(`sha256:${createHash("sha256").update(bytes).digest("hex")}`).toBe(layerDigest);
      layers.set(layerDigest, bytes.byteLength);
      return { ...scope, uploadId: input.uploadId, layerDigest };
    }
    if (action === "PutImage") {
      const { imageTag, imageDigest, imageManifest, imageManifestMediaType } = input;
      expect(tags.has(imageTag as string)).toBe(false);
      tags.set(imageTag as string, imageDigest as string);
      manifests.set(imageDigest as string, imageManifest as string);
      return { image: { ...scope, imageId: { imageTag, imageDigest }, imageManifest, imageManifestMediaType } };
    }
    expect(action).toBe("BatchDeleteImage");
    const [selection] = input.imageIds as [{ imageTag: string }];
    expect(selection).toEqual({ imageTag: tag });
    const imageDigest = tags.get(tag);
    tags.delete(tag);
    if (imageDigest !== undefined && ![...tags.values()].includes(imageDigest)) manifests.delete(imageDigest);
    return { imageIds: [{ imageTag: tag, imageDigest }], failures: [] };
  }
  const mutate: AwsMutation = async (action, input, fields, evidence) => {
    const reply = write(action, input);
    for (let poll = 0; poll < 3; poll++) {
      const proved = await evidence(lost.includes(action) ? undefined : reply);
      if (proved !== undefined) {
        receipts.push({ action, fields: proved });
        return { ...fields, ...proved };
      }
    }
    throw new EveCliError({ code: "DEPLOY_INDETERMINATE", source: "aws", message: "Reconcile the exact AWS request." });
  };
  const seed = (release: string, image: AwsArchive) => {
    tags.set(release, image.digest);
    manifests.set(image.digest, image.manifest);
  };
  return { calls, writes, receipts, layers, read, mutate, seed, untagged, manifests, tags };
}

function recorded(image: AwsArchive, release = tag) {
  return new Map([[release, { digest: image.digest, configDigest: image.configDigest }]]);
}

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

test("publishes exact multipart bytes and proves lost completion and publish replies by digest without replay", async () => {
  const image = artifact(Buffer.alloc(partSize + 7, 42));
  const fake = registry(["CompleteLayerUpload", "PutImage"]);
  fake.layers.set(image.configDigest, image.blobs[0]!.size);
  await publishAwsImage(fake.read, fake.mutate, repo, tag, image);

  expect(fake.writes.map(({ action }) => action)).toEqual([
    "InitiateLayerUpload", "UploadLayerPart", "UploadLayerPart", "CompleteLayerUpload", "PutImage",
  ]);
  expect(fake.receipts.filter(({ action }) => action === "UploadLayerPart").map(({ fields }) =>
    [fields.firstByte, fields.lastByte])).toEqual([[0, partSize - 1], [partSize, partSize + 6]]);
  expect(fake.manifests.get(image.digest)).toBe(image.manifest);
  expect(fake.calls.filter(({ action }) => action === "BatchGetImage").map(({ input }) => input.imageIds))
    .toEqual([[{ imageTag: tag }], [{ imageDigest: image.digest }]]);
  expect(fake.receipts.at(-1)).toEqual({ action: "PutImage", fields: {
    repositoryArn: repo.arn, imageTag: tag, imageDigest: image.digest, imageConfigDigest: image.configDigest,
  } });
});

test.each(["InitiateLayerUpload", "UploadLayerPart"])("stops after an unprovable %s reply", async (lost) => {
  const fake = registry([lost]);
  await expect(publishAwsImage(fake.read, fake.mutate, repo, tag, artifact()))
    .rejects.toMatchObject({ code: "DEPLOY_INDETERMINATE", remediation: expect.any(String) });
  expect(fake.writes.map(({ action }) => action)).toEqual(
    lost === "InitiateLayerUpload" ? ["InitiateLayerUpload"] : ["InitiateLayerUpload", "UploadLayerPart"],
  );
});

test("refuses to reuse an immutable tag even for the same manifest", async () => {
  const image = artifact();
  const fake = registry();
  fake.seed(otherTag, image);
  fake.seed(tag, image);
  await expect(publishAwsImage(fake.read, fake.mutate, repo, tag, image)).rejects.toMatchObject(unproven);
  expect(fake.writes).toEqual([]);
});

test.each(["rewritten bytes", "wrong digest in NotFound"])("will not record a publish with %s", async (fault) => {
  const image = artifact();
  const fake = registry(["PutImage"]);
  const read: AwsRead = async (action, input) => {
    const reply = await fake.read(action, input);
    if (action !== "BatchGetImage" || !(input.imageIds as AwsData[])[0]?.imageDigest) return reply;
    if (fault === "wrong digest in NotFound") return {
      images: [], failures: [{ imageId: { imageDigest: wrongDigest }, failureCode: "ImageNotFound", failureReason: remoteValue }],
    };
    return { ...reply, images: (reply.images as AwsData[]).map((row) => ({ ...row, imageManifest: `${image.manifest} ` })) };
  };
  await expect(publishAwsImage(read, fake.mutate, repo, tag, image)).rejects.toMatchObject(unproven);
  expect(fake.writes.filter(({ action }) => action === "PutImage")).toHaveLength(1);
  expect(fake.receipts.some(({ action }) => action === "PutImage")).toBe(false);
});

test("reads every image page, refusing partial pages, token loops, and foreign tags", async () => {
  const image = artifact();
  const fake = registry();
  fake.seed(tag, image);
  fake.seed(otherTag, image);
  const expected = new Map([...recorded(image), ...recorded(image, otherTag)]);
  await expect(readAwsImages(fake.read, repo, expected)).resolves.toEqual(expected);
  await expect(readAwsImages(fake.read, repo, recorded(image))).rejects.toMatchObject(unproven);
  for (const page of [{}, { imageIds: [], nextToken: "1" }]) {
    const read: AwsRead = (action, input) => action === "ListImages" && input.nextToken !== undefined
      ? Promise.resolve(page)
      : fake.read(action, input);
    await expect(readAwsImages(read, repo, expected)).rejects.toMatchObject(unproven);
  }
});

test("untags only the exact recorded tag and proves lost delete replies from a complete inventory", async () => {
  const image = artifact();
  const fake = registry(["BatchDeleteImage"]);
  fake.seed(tag, image);
  fake.seed(otherTag, image);
  fake.seed("aws-33333333-3333-4333-8333-333333333333", image);
  await untagAwsImage(fake.read, fake.mutate, repo, tag, image.digest, image.configDigest);
  expect(fake.writes).toEqual([{ action: "BatchDeleteImage", input: { ...scope, imageIds: [{ imageTag: tag }] } }]);
  expect([...fake.tags.keys()]).toHaveLength(2);
  expect(fake.tags.get(otherTag)).toBe(image.digest);
  expect(fake.calls.filter(({ action }) => action === "ListImages").map(({ input }) => input.nextToken))
    .toEqual([undefined, "1", "2", undefined, "1"]);
});

test("won't certify untag from a lost reply when a later inventory page is unreadable", async () => {
  const image = artifact();
  const fake = registry(["BatchDeleteImage"]);
  fake.seed(tag, image);
  fake.seed(otherTag, image);
  fake.seed("aws-33333333-3333-4333-8333-333333333333", image);
  const read: AwsRead = (action, input) =>
    action === "ListImages" && input.nextToken !== undefined && fake.writes.length > 0
      ? Promise.reject(new AwsRequestFailure({ name: "RepositoryNotFoundException", message: remoteValue }))
      : fake.read(action, input);
  const result = untagAwsImage(read, fake.mutate, repo, tag, image.digest, image.configDigest);
  await expect(result).rejects.toMatchObject(unproven);
  await expect(result).rejects.not.toThrow(remoteValue);
  expect(fake.writes).toHaveLength(1);
  expect(fake.receipts).toEqual([]);
});

test("refuses a delete NotFound for another tag even if the recorded tag no longer appears", async () => {
  const image = artifact();
  const fake = registry();
  fake.seed(tag, image);
  const mutate: AwsMutation = (action, input, fields, evidence) => fake.mutate(action, input, fields, () => evidence({
    imageIds: [], failures: [{ imageId: { imageTag: otherTag }, failureCode: "ImageNotFound" }],
  }));
  await expect(untagAwsImage(fake.read, mutate, repo, tag, image.digest, image.configDigest)).rejects.toMatchObject(unproven);
  expect(fake.writes).toHaveLength(1);
  expect(fake.receipts).toEqual([]);
});

test("accepts dangling digest-only metadata only for a recorded removal and a separately absent manifest", async () => {
  const image = artifact();
  const fake = registry();
  fake.seed(tag, image);
  const known = recorded(image);
  await untagAwsImage(fake.read, fake.mutate, repo, tag, image.digest, image.configDigest);
  fake.untagged.add(image.digest);
  await expect(readAwsImages(fake.read, repo, known)).rejects.toMatchObject(unproven);
  await expect(readAwsImages(fake.read, repo, known, recorded(image, otherTag))).rejects.toMatchObject(unproven);
  await expect(readAwsImages(fake.read, repo, known, known)).resolves.toEqual(new Map());
  fake.manifests.set(image.digest, image.manifest);
  await expect(readAwsImages(fake.read, repo, known, known)).rejects.toMatchObject(unproven);
});
