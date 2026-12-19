import { createHash } from "node:crypto";

import {
  AwsRequestFailure, awsBirth, awsConfiguration, object, ownership, pages, rows, type AwsData, type AwsRead,
} from "./eve-aws-api.js";
import { awsPartition, type AwsConfig } from "./eve-aws-config.js";
import { AWS_DIGEST, AWS_GENERATION_ID, awsFailure } from "./eve-aws-contract.js";
import { awsArn, tagMap } from "./eve-aws-stack.js";
import { AWS_MAX_MUTATIONS, type AwsPhaseReceipt } from "./eve-aws-state.js";
import { EveCliError } from "./eve.js";

type AwsReceiptFields = AwsPhaseReceipt["fields"];

export type AwsMutation = (
  action: string, input: Readonly<AwsData>, fields: AwsReceiptFields,
  evidence: (reply: AwsData | undefined) => Promise<AwsReceiptFields | undefined>,
) => Promise<AwsReceiptFields>;

interface AwsImage {
  readonly digest: string;
  readonly configDigest: string;
}

interface AwsBlob {
  readonly digest: string;
  readonly size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

export interface AwsArchive extends AwsImage {
  readonly manifest: string;
  readonly blobs: readonly AwsBlob[];
}

interface AwsRepository {
  readonly name: string;
  readonly arn: string;
}

interface RegistryScope {
  readonly registryId: string;
  readonly repositoryName: string;
}

interface ImageSelector {
  readonly imageTag?: string;
  readonly imageDigest?: string;
}

const REPOSITORY_NAME = /^[a-z0-9]+(?:(?:\.|__?|-+|\/)[a-z0-9]+)*$/u;
const IMAGE_TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/u;
const UPLOAD_ID = /^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$/u;
const REGISTRY_SUFFIX: Readonly<Record<string, string>> = {
  "aws-cn": "amazonaws.com.cn", "aws-eusc": "amazonaws.eu", "aws-iso": "c2s.ic.gov", "aws-iso-b": "sc2s.sgov.gov",
  "aws-iso-e": "cloud.adc-e.uk", "aws-iso-f": "csp.hci.ic.gov",
};
const DOCKER_MANIFEST = "application/vnd.docker.distribution.manifest.v2+json";
const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const MIB = 1024 * 1024;
const MAX_PARTS = 4200;
const MIN_PART = 5 * MIB;
// A deploy journals, besides the image's uploads: the first stack change, PutImage, PutSecretValue, the candidate change,
// the connectivity and migration jobs and the activation.
const DEPLOY_MUTATIONS = 7;

function isDigest(value: unknown): value is string {
  return typeof value === "string" && AWS_DIGEST.test(value);
}

function registryScope({ name, arn }: AwsRepository): RegistryScope {
  const [, registryId, repositoryName] = /^arn:[a-z-]+:ecr:[a-z0-9-]+:(\d{12}):repository\/(.+)$/u.exec(arn) ?? [];
  if (registryId === undefined || repositoryName !== name || name.length < 2 || name.length > 256 ||
      !REPOSITORY_NAME.test(name)) ownership("The AWS image operation requires the exact repository name and ARN.");
  return { registryId, repositoryName: name };
}

async function registryRead(read: AwsRead, action: string, input: Readonly<AwsData>): Promise<AwsData> {
  let result: AwsData;
  try {
    result = await read(action, input);
  } catch (error: unknown) {
    if (error instanceof EveCliError) throw error;
    return ownership("The exact ECR response could not be verified.");
  }
  return object(result) ?? ownership("ECR did not return a complete response.");
}

function requireUnpaged(reply: AwsData): void {
  if ((reply.nextToken !== undefined && reply.nextToken !== null) || reply.NextToken !== undefined ||
      reply.IsTruncated === true || reply.isTruncated === true) {
    ownership("ECR returned an incomplete single-request result.");
  }
}

export async function readAwsRepository(
  read: AwsRead, config: AwsConfig, name: string, expectedArn: string,
): Promise<{ id: string; uri: string; createdAt: string; tags: Readonly<Record<string, string>>; configuration: string }> {
  const scope = registryScope({ name, arn: expectedArn });
  if (expectedArn !== awsArn(config, "ecr", `repository/${name}`)) {
    ownership("The ECR repository ARN is outside the selected scope.");
  }
  const { account, region } = config;
  const uri = `${account}.dkr.ecr.${region}.${REGISTRY_SUFFIX[awsPartition(region)] ?? "amazonaws.com"}/${name}`;
  const reply = await registryRead(read, "DescribeRepositories", { registryId: account, repositoryNames: [name] });
  requireUnpaged(reply);
  const repositories = rows(reply.repositories);
  const repository = repositories[0];
  if (repositories.length !== 1 || repository?.repositoryArn !== expectedArn || repository.registryId !== account ||
      repository.repositoryName !== name || repository.repositoryUri !== uri) {
    ownership("ECR did not return the exact repository ARN, name, registry and URI.");
  }
  const { createdAt } = awsBirth(repository.createdAt);
  const encryption = object(repository.encryptionConfiguration);
  if (repository.imageTagMutability !== "IMMUTABLE" || encryption?.encryptionType !== "AES256" ||
      encryption.kmsKey !== undefined || rows(repository.imageTagMutabilityExclusionFilters, true).length !== 0) {
    throw awsFailure("EVE_AWS_DRIFT", "The exact ECR repository no longer has immutable tags and default encryption.");
  }
  for (const [action, code, policy, key] of [
    ["GetRepositoryPolicy", "RepositoryPolicyNotFoundException", "Repository", "policyText"],
    ["GetLifecyclePolicy", "LifecyclePolicyNotFoundException", "Lifecycle", "lifecyclePolicyText"],
  ] as const) {
    const absent = `${policy} policy does not exist for the repository with name '${name}' in the registry with id '${account}'`;
    let policyReply: AwsData | undefined;
    try {
      policyReply = object(await read(action, { ...scope }));
    } catch (error: unknown) {
      if (error instanceof AwsRequestFailure && error.says(code, absent)) continue;
      if (error instanceof EveCliError) throw error;
      return ownership("ECR did not prove policy absence for the exact repository and registry.");
    }
    if (policyReply?.registryId !== account || policyReply.repositoryName !== name ||
        typeof policyReply[key] !== "string" || policyReply[key] === "") {
      ownership("ECR returned incomplete or mismatched repository policy evidence.");
    }
    throw awsFailure("EVE_AWS_DRIFT", "The exact ECR repository has a repository or lifecycle policy.");
  }
  const tagsReply = await registryRead(read, "ECR:ListTagsForResource", { resourceArn: expectedArn });
  requireUnpaged(tagsReply);
  return {
    id: name, uri, createdAt, tags: tagMap(rows(tagsReply.tags)),
    configuration: awsConfiguration({ uri, imageTagMutability: "IMMUTABLE", encryptionType: "AES256", policy: null, lifecycle: null }),
  };
}

async function imageInventory(read: AwsRead, scope: RegistryScope) {
  const images = await pages(async (action, input) => {
    const reply = await registryRead(read, action, input);
    if (reply.nextToken === "" || reply.NextToken !== undefined) ownership("ECR returned an invalid image continuation token.");
    return { ...reply, nextToken: reply.nextToken ?? undefined, IsTruncated: reply.IsTruncated === true || reply.isTruncated === true };
  }, "ListImages", { ...scope, filter: { tagStatus: "ANY", imageStatus: "ANY" }, maxResults: 1000 },
  "imageIds", "nextToken");
  const tagged = new Map<string, string>();
  const untagged = new Set<string>();
  for (const row of images) {
    const { imageTag: tag, imageDigest: digest } = row;
    if (!isDigest(digest)) ownership("ECR returned an image without an exact digest.");
    if (tag === undefined) {
      if (untagged.has(digest)) ownership("ECR returned a duplicate untagged image.");
      untagged.add(digest);
    } else {
      if (typeof tag !== "string" || !IMAGE_TAG.test(tag) || tagged.has(tag)) {
        ownership("ECR returned an invalid or duplicate image tag.");
      }
      tagged.set(tag, digest);
    }
  }
  if ([...tagged.values()].some((digest) => untagged.has(digest))) {
    ownership("ECR returned conflicting tagged and untagged image membership.");
  }
  return { tagged, untagged };
}

function singleBatchOutcome(reply: AwsData, key: string): { result?: AwsData; failure?: AwsData } {
  requireUnpaged(reply);
  const results = rows(reply[key]);
  const failures = rows(reply.failures);
  if (results.length === 1 && failures.length === 0 && results[0] !== undefined) return { result: results[0] };
  if (results.length === 0 && failures.length === 1 && failures[0] !== undefined) return { failure: failures[0] };
  return ownership("ECR did not return exactly one outcome for the requested object.");
}

function isMissingImage(failure: AwsData | undefined, selection: ImageSelector): boolean {
  const id = object(failure?.imageId);
  return failure?.failureCode === "ImageNotFound" && id !== undefined &&
    id.imageTag === selection.imageTag && id.imageDigest === selection.imageDigest;
}

function provedManifest(text: unknown, expected: AwsImage) {
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > 4 * MIB ||
      `sha256:${createHash("sha256").update(text).digest("hex")}` !== expected.digest) {
    ownership("The ECR manifest bytes do not match the recorded image digest.");
  }
  let manifest: AwsData | undefined;
  try {
    manifest = object(JSON.parse(text));
  } catch {
    ownership("The recorded image does not have a valid ECR manifest.");
  }
  const { mediaType, config } = manifest ?? {};
  if (manifest?.schemaVersion !== 2 || (mediaType !== DOCKER_MANIFEST && mediaType !== OCI_MANIFEST) ||
      !isDigest(expected.configDigest) || object(config)?.digest !== expected.configDigest) {
    ownership("The exact ECR manifest does not identify the recorded image config.");
  }
  return { manifest, mediaType };
}

async function readManifest(
  read: AwsRead, scope: RegistryScope, selection: ImageSelector, expected: AwsImage,
  exact?: { readonly bytes: string; readonly mediaType: string },
): Promise<boolean> {
  const reply = await registryRead(read, "BatchGetImage", {
    ...scope, imageIds: [selection],
    ...(selection.imageTag === undefined || exact === undefined ? {} : { acceptedMediaTypes: [exact.mediaType] }),
  });
  const { result, failure } = singleBatchOutcome(reply, "images");
  if (isMissingImage(failure, selection)) return false;
  const id = object(result?.imageId);
  if (result === undefined || result.registryId !== scope.registryId || result.repositoryName !== scope.repositoryName ||
      id?.imageDigest !== expected.digest || (selection.imageTag !== undefined && id.imageTag !== selection.imageTag)) {
    ownership("ECR did not return the exact requested image or its exact absence.");
  }
  const { imageManifest, imageManifestMediaType } = result;
  const { mediaType } = provedManifest(imageManifest, expected);
  if ((exact !== undefined && imageManifest !== exact.bytes) ||
      (imageManifestMediaType !== undefined && imageManifestMediaType !== mediaType)) {
    ownership("The ECR manifest does not match the exact published representation.");
  }
  return true;
}

async function layerAvailable(read: AwsRead, scope: RegistryScope, blob: Pick<AwsBlob, "digest" | "size">): Promise<boolean> {
  const reply = await registryRead(read, "BatchCheckLayerAvailability", { ...scope, layerDigests: [blob.digest] });
  const { result, failure } = singleBatchOutcome(reply, "layers");
  if (failure?.layerDigest === blob.digest && failure.failureCode === "MissingLayerDigest") return false;
  if (result?.layerDigest !== blob.digest ||
      (result.layerAvailability !== "AVAILABLE" && result.layerAvailability !== "UNAVAILABLE")) {
    ownership("ECR did not prove the availability of the exact image layer.");
  }
  if (result.layerAvailability === "AVAILABLE" && result.layerSize !== undefined && result.layerSize !== blob.size) {
    ownership("The available ECR image layer does not match its recorded size.");
  }
  return result.layerAvailability === "AVAILABLE";
}

// Before any AWS write, bound what the deploy journals. ECR returns its part size only after InitiateLayerUpload, so each
// blob is counted at the smallest part ECR may choose, and as uncached: InitiateLayerUpload, every part and CompleteLayerUpload.
export function requireAwsImageBudget(archive: Pick<AwsArchive, "blobs">): void {
  const sizes = new Map(archive.blobs.map(({ digest, size }) => [digest, size]));
  let bytes = 0;
  let mutations = DEPLOY_MUTATIONS;
  for (const size of sizes.values()) {
    const parts = Math.ceil(size / MIN_PART);
    if (parts > MAX_PARTS) {
      throw awsFailure("EVE_AWS_IMAGE_TOO_LARGE",
        `An image layer of ${Math.ceil(size / MIB)} MiB can need more than ${MAX_PARTS} ECR upload parts of 5 MiB.`);
    }
    bytes += size;
    mutations += parts + 2;
  }
  if (mutations > AWS_MAX_MUTATIONS) {
    throw awsFailure("EVE_AWS_IMAGE_TOO_LARGE",
      `The image's ${Math.ceil(bytes / MIB)} MiB of layer data can need ${mutations} journaled AWS mutations at ECR's smallest ` +
      `5 MiB upload part; one deploy journals at most ${AWS_MAX_MUTATIONS}.`);
  }
}

export async function publishAwsImage(
  read: AwsRead, mutate: AwsMutation, repo: AwsRepository, tag: string, archive: AwsArchive,
): Promise<void> {
  const scope = registryScope(repo);
  if (!AWS_GENERATION_ID.test(tag)) ownership("Publishing to ECR requires an exact release generation tag.");
  const { manifest, mediaType } = provedManifest(archive.manifest, archive);
  const sizes = new Map<string, number>();
  for (const entry of rows([manifest.config, ...rows(manifest.layers)])) {
    const { digest, size } = entry;
    if (!isDigest(digest) || typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0 ||
        (sizes.has(digest) && sizes.get(digest) !== size)) {
      ownership("The archived image does not identify its exact config and layer sizes.");
    }
    sizes.set(digest, size);
  }
  const blobs = new Map<string, AwsBlob>();
  for (const blob of archive.blobs) {
    if (sizes.get(blob.digest) !== blob.size || typeof blob.read !== "function") {
      ownership("The archived image blobs do not match its manifest.");
    }
    blobs.set(blob.digest, blob);
  }
  if (blobs.size !== sizes.size) ownership("The archived image is missing an exact config or layer blob.");
  const requireNewTag = async () => {
    if ((await imageInventory(read, scope)).tagged.has(tag)) {
      ownership("The ECR release tag already exists and cannot be reused.");
    }
  };
  await requireNewTag();
  const identity = {
    repositoryArn: repo.arn, imageTag: tag, imageDigest: archive.digest, imageConfigDigest: archive.configDigest,
  };
  for (const blob of blobs.values()) {
    if (await layerAvailable(read, scope, blob)) continue;
    const layer = { ...identity, layerDigest: blob.digest, layerSize: blob.size };
    let partSize: number | undefined;
    const { uploadId } = await mutate("InitiateLayerUpload", { ...scope }, layer, async (reply) => {
      if (typeof reply?.uploadId !== "string" || !UPLOAD_ID.test(reply.uploadId) ||
          typeof reply.partSize !== "number" || !Number.isSafeInteger(reply.partSize) ||
          reply.partSize < 5 * MIB || reply.partSize > 10 * MIB) return undefined;
      partSize = reply.partSize;
      return { ...layer, uploadId: reply.uploadId };
    });
    if (uploadId === undefined || partSize === undefined || Math.ceil(blob.size / partSize) > MAX_PARTS) {
      ownership("ECR did not confirm usable upload geometry for the exact image layer.");
    }
    const upload = { ...layer, uploadId };
    const hash = createHash("sha256");
    for (let firstByte = 0; firstByte < blob.size; firstByte += partSize) {
      const length = Math.min(partSize, blob.size - firstByte);
      const lastByte = firstByte + length - 1;
      const bytes = await blob.read(firstByte, length).catch(() => ownership("The archived image blob could not be read."));
      if (!(bytes instanceof Uint8Array) || bytes.byteLength !== length) {
        ownership("The archived image blob returned an incomplete upload part.");
      }
      const layerPartBlob = Buffer.from(bytes);
      hash.update(layerPartBlob);
      const part = { ...upload, firstByte, lastByte };
      await mutate("UploadLayerPart", {
        ...scope, uploadId, partFirstByte: firstByte, partLastByte: lastByte, layerPartBlob,
      }, part, async (reply) =>
        reply?.uploadId === uploadId && reply.registryId === scope.registryId &&
          reply.repositoryName === scope.repositoryName && reply.lastByteReceived === lastByte ? part : undefined);
    }
    if (`sha256:${hash.digest("hex")}` !== blob.digest) ownership("The uploaded image blob no longer matches its recorded digest.");
    await mutate("CompleteLayerUpload", { ...scope, uploadId, layerDigests: [blob.digest] }, upload, async (reply) => {
      if (reply !== undefined && (reply.uploadId !== uploadId || reply.registryId !== scope.registryId ||
          reply.repositoryName !== scope.repositoryName || reply.layerDigest !== blob.digest)) {
        ownership("ECR returned another layer or upload after completion.");
      }
      return await layerAvailable(read, scope, blob) ? upload : undefined;
    });
  }
  await requireNewTag();
  await mutate("PutImage", {
    ...scope, imageTag: tag, imageDigest: archive.digest, imageManifest: archive.manifest, imageManifestMediaType: mediaType,
  }, identity, async (reply) => {
    if (reply !== undefined) {
      const image = object(reply.image);
      const id = object(image?.imageId);
      if (image?.registryId !== scope.registryId || image.repositoryName !== scope.repositoryName ||
          id?.imageTag !== tag || id.imageDigest !== archive.digest ||
          (image.imageManifest !== undefined && image.imageManifest !== archive.manifest) ||
          (image.imageManifestMediaType !== undefined && image.imageManifestMediaType !== mediaType)) {
        ownership("ECR did not acknowledge the exact immutable manifest and release tag.");
      }
    }
    const exact = { bytes: archive.manifest, mediaType };
    if (!await readManifest(read, scope, { imageTag: tag }, archive, exact)) return undefined;
    return await readManifest(read, scope, { imageDigest: archive.digest }, archive, exact) ? identity : undefined;
  });
}

export async function proveAwsRegistryWrite(
  read: AwsRead, repo: AwsRepository, action: "CompleteLayerUpload" | "PutImage" | "BatchDeleteImage",
  fields: AwsReceiptFields,
): Promise<boolean> {
  const scope = registryScope(repo);
  if (fields.repositoryArn !== repo.arn) ownership("The interrupted ECR request names another repository.");
  if (action === "CompleteLayerUpload") {
    const { layerDigest, layerSize, uploadId } = fields;
    return isDigest(layerDigest) && layerSize !== undefined && UPLOAD_ID.test(uploadId ?? "") &&
      await layerAvailable(read, scope, { digest: layerDigest, size: layerSize });
  }
  const { imageTag, imageDigest, imageConfigDigest } = fields;
  if (imageTag === undefined || !isDigest(imageDigest) || !isDigest(imageConfigDigest)) return false;
  const image = { digest: imageDigest, configDigest: imageConfigDigest };
  const byTag = await readManifest(read, scope, { imageTag }, image);
  return action === "PutImage" ? byTag && await readManifest(read, scope, { imageDigest }, image) : !byTag;
}

export async function readAwsImages(
  read: AwsRead, repo: AwsRepository, expected: ReadonlyMap<string, AwsImage>,
  removed: ReadonlyMap<string, AwsImage> = new Map(),
): Promise<ReadonlyMap<string, AwsImage>> {
  const scope = registryScope(repo);
  const { tagged, untagged } = await imageInventory(read, scope);
  const removedDigests = new Map<string, AwsImage>();
  for (const [tag, image] of removed) {
    const known = expected.get(tag);
    if (tagged.has(tag) || known?.digest !== image.digest || known.configDigest !== image.configDigest) {
      ownership("ECR tag removal evidence does not match the recorded tag and manifest.");
    }
    const previous = removedDigests.get(image.digest);
    if (previous !== undefined && previous.configDigest !== image.configDigest) {
      ownership("ECR tag removal receipts disagree about the exact manifest config.");
    }
    removedDigests.set(image.digest, image);
  }
  for (const digest of untagged) {
    const image = removedDigests.get(digest);
    if (image === undefined || await readManifest(read, scope, { imageDigest: digest }, image)) {
      ownership("ECR has an untagged image that is not proved to be stale metadata from a recorded tag removal.");
    }
  }
  const verified = new Map<string, AwsImage>();
  const digests = new Map<string, string>();
  for (const [tag, digest] of tagged) {
    const image = expected.get(tag);
    if (image?.digest !== digest || !isDigest(image.configDigest)) {
      ownership("ECR has an image tag or digest outside the recorded inventory.");
    }
    const configDigest = digests.get(digest);
    if (configDigest === undefined) {
      if (!await readManifest(read, scope, { imageDigest: digest }, image)) {
        ownership("ECR did not return the manifest for a recorded image tag.");
      }
      digests.set(digest, image.configDigest);
    } else if (configDigest !== image.configDigest) {
      ownership("ECR image receipts disagree about the config for an exact manifest digest.");
    }
    verified.set(tag, { digest, configDigest: image.configDigest });
  }
  if ([...expected.keys()].some((tag) => !verified.has(tag) && !removed.has(tag))) {
    ownership("ECR did not return every recorded immutable image tag.");
  }
  return verified;
}

export async function untagAwsImage(
  read: AwsRead, mutate: AwsMutation, repo: AwsRepository, tag: string, digest: string, configDigest: string,
): Promise<void> {
  const scope = registryScope(repo);
  if (!AWS_GENERATION_ID.test(tag) || !isDigest(digest) || !isDigest(configDigest) ||
      (await imageInventory(read, scope)).tagged.get(tag) !== digest ||
      !await readManifest(read, scope, { imageDigest: digest }, { digest, configDigest })) {
    ownership("ECR cannot remove a tag without its exact recorded manifest and config.");
  }
  const identity = { repositoryArn: repo.arn, imageTag: tag, imageDigest: digest, imageConfigDigest: configDigest };
  await mutate("BatchDeleteImage", { ...scope, imageIds: [{ imageTag: tag }] }, identity, async (reply) => {
    if (reply !== undefined) {
      const { result, failure } = singleBatchOutcome(reply, "imageIds");
      if (!(result?.imageTag === tag && result.imageDigest === digest) &&
          !isMissingImage(failure, { imageTag: tag }) && !isMissingImage(failure, { imageTag: tag, imageDigest: digest })) {
        ownership("ECR did not return an outcome for the exact tag and digest to remove.");
      }
    }
    const observed = (await imageInventory(read, scope)).tagged.get(tag);
    if (observed === undefined) return identity;
    if (observed !== digest) ownership("The ECR tag changed to another digest during removal.");
    return undefined;
  });
}
