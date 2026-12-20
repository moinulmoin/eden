import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";

import {
  AwsRequestFailure, awsBirth, awsConfiguration, object, ownership, pages, rows, type AwsData, type AwsRead,
} from "./eve-aws-api.js";
import { awsPartition, type AwsConfig } from "./eve-aws-config.js";
import { AWS_DIGEST, AWS_GENERATION_ID, awsFailure, awsWithCleanupFailure } from "./eve-aws-contract.js";
import { awsArn, tagMap } from "./eve-aws-stack.js";
import type { AwsPhaseReceipt } from "./eve-aws-state.js";
import { EveCliError } from "./eve.js";

type AwsReceiptFields = AwsPhaseReceipt["fields"];

export type AwsMutation = (
  action: string, input: Readonly<AwsData>, fields: AwsReceiptFields,
  evidence: (reply: AwsData | undefined) => Promise<AwsReceiptFields | undefined>,
  send?: () => Promise<AwsData>,
) => Promise<AwsReceiptFields>;

interface AwsRepository {
  readonly name: string;
  readonly arn: string;
}

interface RegistryScope {
  readonly registryId: string;
  readonly repositoryName: string;
  readonly region: string;
}

interface ImageSelector {
  readonly imageTag?: string;
  readonly imageDigest?: string;
}

const REPOSITORY_NAME = /^[a-z0-9]+(?:(?:\.|__?|-+|\/)[a-z0-9]+)*$/u;
const IMAGE_TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/u;
const REGISTRY_SUFFIX: Readonly<Record<string, string>> = {
  "aws-cn": "amazonaws.com.cn", "aws-eusc": "amazonaws.eu", "aws-iso": "c2s.ic.gov", "aws-iso-b": "sc2s.sgov.gov",
  "aws-iso-e": "cloud.adc-e.uk", "aws-iso-f": "csp.hci.ic.gov",
};

function isDigest(value: unknown): value is string {
  return typeof value === "string" && AWS_DIGEST.test(value);
}

function registryScope({ name, arn }: AwsRepository): RegistryScope {
  const [, region, registryId, repositoryName] = /^arn:[a-z-]+:ecr:([a-z0-9-]+):(\d{12}):repository\/(.+)$/u.exec(arn) ?? [];
  if (region === undefined || registryId === undefined || repositoryName !== name || name.length < 2 || name.length > 256 ||
      !REPOSITORY_NAME.test(name)) ownership("The AWS image operation requires the exact repository name and ARN.");
  return { registryId, repositoryName: name, region };
}

function registryHost({ registryId, region }: RegistryScope): string {
  return `${registryId}.dkr.ecr.${region}.${REGISTRY_SUFFIX[awsPartition(region)] ?? "amazonaws.com"}`;
}

function registryRequest({ registryId, repositoryName }: RegistryScope): AwsData {
  return { registryId, repositoryName };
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
  const uri = `${registryHost(scope)}/${name}`;
  const reply = await registryRead(read, "DescribeRepositories", { registryId: config.account, repositoryNames: [name] });
  requireUnpaged(reply);
  const repositories = rows(reply.repositories);
  const repository = repositories[0];
  if (repositories.length !== 1 || repository?.repositoryArn !== expectedArn || repository.registryId !== config.account ||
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
    const absent = `${policy} policy does not exist for the repository with name '${name}' in the registry with id '${config.account}'`;
    let policyReply: AwsData | undefined;
    try {
      policyReply = object(await read(action, registryRequest(scope)));
    } catch (error: unknown) {
      if (error instanceof AwsRequestFailure && error.says(code, absent)) continue;
      if (error instanceof EveCliError) throw error;
      return ownership("ECR did not prove policy absence for the exact repository and registry.");
    }
    if (policyReply?.registryId !== config.account || policyReply.repositoryName !== name ||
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
  }, "ListImages", { ...registryRequest(scope), filter: { tagStatus: "ANY", imageStatus: "ANY" }, maxResults: 1000 },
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

// The authoritative image under a tag or digest: exactly one detail naming the exact registry, repository and a sha256
// manifest digest, or undefined when ECR answers the exact selection as absent. AWS documents the absence as the
// ImageNotFoundException thrown for a missing selection, not a failures entry (successful responses carry no failures
// array): https://docs.aws.amazon.com/AmazonECR/latest/APIReference/API_DescribeImages.html . The failures-array shape
// of the batch calls is still accepted for the emulators that answer with it.
async function describeImage(
  read: AwsRead, scope: RegistryScope, selection: ImageSelector,
): Promise<{ readonly digest: string; readonly tags: readonly string[] } | undefined> {
  // The read goes directly, not through registryRead: the documented absence is an exception registryRead would
  // otherwise report as an unverifiable response.
  let reply: AwsData;
  try {
    reply = object(await read("DescribeImages", { ...registryRequest(scope), imageIds: [selection] })) ??
      ownership("ECR did not return a complete response.");
  } catch (error: unknown) {
    if (error instanceof AwsRequestFailure && error.code === "ImageNotFoundException") return undefined;
    if (error instanceof EveCliError) throw error;
    return ownership("The exact ECR response could not be verified.");
  }
  requireUnpaged(reply);
  const details = rows(reply.imageDetails);
  // Successful responses carry no failures array; one that is present must be an array.
  const failures = reply.failures === undefined ? [] : rows(reply.failures);
  const [result] = details;
  if (details.length === 0 && failures.length === 1 && isMissingImage(failures[0], selection)) return undefined;
  if (details.length !== 1 || failures.length !== 0 || result === undefined ||
      result.registryId !== scope.registryId || result.repositoryName !== scope.repositoryName ||
      !isDigest(result.imageDigest)) {
    ownership("ECR did not return the exact requested image or its exact absence.");
  }
  const rawTags = result.imageTags;
  if (rawTags !== undefined &&
      (!Array.isArray(rawTags) || rawTags.some((entry) => typeof entry !== "string" || !IMAGE_TAG.test(entry)))) {
    ownership("ECR returned an invalid image tag on the exact image.");
  }
  const tags = (rawTags ?? []) as readonly string[];
  if (selection.imageTag !== undefined && tags.filter((tag) => tag === selection.imageTag).length !== 1) {
    ownership("ECR did not return the exact requested tag on its image.");
  }
  return { digest: result.imageDigest, tags };
}

const DOCKER_MANIFEST = "application/vnd.docker.distribution.manifest.v2+json";
const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json";

// The pushed manifest, read back through BatchGetImage: its bytes must hash to the digest DescribeImages pinned, and
// its config descriptor must be the verified local image. Without that equality the registry content is not the image
// preflight verified, whatever the tag's digest says.
// https://docs.aws.amazon.com/AmazonECR/latest/APIReference/API_BatchGetImage.html
async function readAwsImageManifest(
  read: AwsRead, scope: RegistryScope, selection: ImageSelector, digest: string, configDigest: string,
): Promise<void> {
  const reply = await registryRead(read, "BatchGetImage", { ...registryRequest(scope), imageIds: [selection] });
  const { result, failure } = singleBatchOutcome(reply, "images");
  if (isMissingImage(failure, selection)) ownership("ECR lost the image its own DescribeImages just returned.");
  const id = object(result?.imageId);
  if (result === undefined || result.registryId !== scope.registryId || result.repositoryName !== scope.repositoryName ||
      id?.imageDigest !== digest || (selection.imageTag !== undefined && id.imageTag !== selection.imageTag)) {
    ownership("ECR did not return the exact requested image manifest.");
  }
  const { imageManifest } = result;
  if (typeof imageManifest !== "string" || Buffer.byteLength(imageManifest, "utf8") > 4 * 1024 * 1024 ||
      `sha256:${createHash("sha256").update(imageManifest).digest("hex")}` !== digest) {
    ownership("The ECR manifest bytes do not hash to the digest DescribeImages pinned for the release tag.");
  }
  let manifest: AwsData | undefined;
  try {
    manifest = object(JSON.parse(imageManifest));
  } catch {
    ownership("ECR did not return a parseable image manifest for the pinned digest.");
  }
  const config = object(manifest?.config);
  if (manifest?.schemaVersion !== 2 ||
      (manifest.mediaType !== DOCKER_MANIFEST && manifest.mediaType !== OCI_MANIFEST) ||
      config?.digest !== configDigest) {
    ownership("The pushed image's config is not the verified local image, so the publication cannot be pinned.");
  }
}

async function readAwsAuthorization(read: AwsRead, host: string): Promise<string> {
  const reply = await registryRead(read, "GetAuthorizationToken", {});
  requireUnpaged(reply);
  const entries = rows(reply.authorizationData);
  const [entry] = entries;
  if (entries.length !== 1 || entry?.proxyEndpoint !== `https://${host}` ||
      typeof entry.authorizationToken !== "string" || entry.authorizationToken.length === 0 ||
      /\s/u.test(entry.authorizationToken)) {
    ownership("ECR did not return the exact registry authorization for the selected registry.");
  }
  return entry.authorizationToken;
}

/** Runs `docker tag` of the pinned local image onto the reference, then `docker push` of it. Never prints the password. */
export type AwsDockerPush = (reference: string, environment: Readonly<Record<string, string>>) => Promise<void>;

// The throwaway Docker configuration can never sit inside the project: eve-packaging copies the project tree into the
// next image, and a config.json in it would carry the registry authorization. When the system temporary directory
// resolves inside the project the configuration goes to the user's cache instead; when that is inside the project too
// there is no safe place and the publication refuses before anything is written.
async function publishTempRoot(projectRoot: string): Promise<string> {
  const project = await realpath(projectRoot);
  const inside = (base: string) => base === project || base.startsWith(project + sep);
  const system = await realpath(tmpdir());
  if (!inside(system)) return system;
  const cache = join(await realpath(homedir()), ".cache");
  if (inside(cache)) ownership("Neither the system temporary directory nor the user cache is outside the project for the push configuration.");
  await mkdir(cache, { recursive: true, mode: 0o700 });
  return cache;
}

// The publication is the journaled PutImage mutation: the send is the Docker daemon's tag and push through an ephemeral
// Docker configuration, and the proof is the manifest DescribeImages and BatchGetImage read back for the release tag
// afterwards — its digest pins the publication, and its config must be the verified local image. The temporary
// configuration directory is removed whether the push lands, fails, the process is interrupted, or the outcome stays
// unproved; a removal that fails is a cleanup failure, never silent. The user's own Docker configuration is never
// read or written.
export async function publishAwsImage(
  read: AwsRead, mutate: AwsMutation, repo: AwsRepository & { readonly uri: string },
  tag: string, imageId: string, push: AwsDockerPush, projectRoot: string,
): Promise<string> {
  const scope = registryScope(repo);
  if (!AWS_GENERATION_ID.test(tag) || !isDigest(imageId)) {
    ownership("Publishing to ECR requires an exact release generation tag and local image ID.");
  }
  const host = registryHost(scope);
  if (repo.uri !== `${host}/${scope.repositoryName}`) ownership("The ECR repository URI is outside the selected registry.");
  if (await describeImage(read, scope, { imageTag: tag }) !== undefined) {
    ownership("The ECR release tag already exists and cannot be reused.");
  }
  const token = await readAwsAuthorization(read, host);
  const reference = `${repo.uri}:${tag}`;
  const directory = await mkdtemp(join(await publishTempRoot(projectRoot), "eden-aws-ecr-"));
  // A signal during the publish window still removes the credential before dying: the handler cleans synchronously and
  // re-sends the signal to the now-handlerless process, keeping the death by signal.
  const onSigint = () => {
    rmSync(directory, { recursive: true, force: true });
    process.kill(process.pid, "SIGINT");
  };
  const onSigterm = () => {
    rmSync(directory, { recursive: true, force: true });
    process.kill(process.pid, "SIGTERM");
  };
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);
  const cleanupError = () => new EveCliError({
    code: "CLEANUP_UNVERIFIED", source: "aws",
    message: "The disposable ECR push configuration could not be verified removed.",
    remediation: `Inspect and remove ${JSON.stringify(directory)} before reusing the registry credential, then rerun the same command.`,
  });
  let outcome: AwsReceiptFields | undefined;
  let failure: unknown;
  let cleanup: EveCliError | undefined;
  try {
    await writeFile(join(directory, "config.json"), JSON.stringify({ auths: { [host]: { auth: token } } }), { mode: 0o600 });
    const identity = { repositoryArn: repo.arn, imageTag: tag, imageConfigDigest: imageId };
    outcome = await mutate("PutImage", { reference }, identity, async () => {
      const detail = await describeImage(read, scope, { imageTag: tag });
      if (detail === undefined) return undefined;
      await readAwsImageManifest(read, scope, { imageTag: tag }, detail.digest, imageId);
      return { ...identity, imageDigest: detail.digest };
    }, async () => {
      await push(reference, { DOCKER_CONFIG: directory });
      return {};
    });
  } catch (error: unknown) {
    failure = error;
  } finally {
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
    if (!await rm(directory, { recursive: true, force: true }).then(() => true, () => false)) cleanup = cleanupError();
  }
  if (failure !== undefined) {
    if (cleanup === undefined) throw failure;
    throw awsWithCleanupFailure(failure instanceof EveCliError ? failure : undefined, cleanup);
  }
  if (cleanup !== undefined) throw cleanup;
  if (outcome === undefined || !isDigest(outcome.imageDigest)) ownership("ECR did not prove an exact manifest digest for the release tag.");
  return outcome.imageDigest;
}

// What an interrupted publication left: the fields fresh reads prove for it, or false when ECR does not prove the
// recorded outcome. The tag must name an image whose manifest still has the recorded candidate as its config; the
// read-back digest completes the receipt.
export async function proveAwsRegistryWrite(
  read: AwsRead, repo: AwsRepository,
  fields: AwsReceiptFields,
): Promise<AwsReceiptFields | false> {
  const scope = registryScope(repo);
  if (fields.repositoryArn !== repo.arn) ownership("The interrupted ECR request names another repository.");
  const { imageTag, imageDigest, imageConfigDigest } = fields;
  if (typeof imageTag !== "string" || !AWS_GENERATION_ID.test(imageTag) || !isDigest(imageConfigDigest)) return false;
  const detail = await describeImage(read, scope, { imageTag });
  if (detail === undefined) return false;
  if (imageDigest !== undefined && imageDigest !== detail.digest) {
    ownership("The tagged ECR image does not match the recorded manifest digest.");
  }
  await readAwsImageManifest(read, scope, { imageTag }, detail.digest, imageConfigDigest);
  return { imageDigest: detail.digest };
}

export async function readAwsImages(
  read: AwsRead, repo: AwsRepository, expected: ReadonlyMap<string, { digest: string; configDigest: string }>,
): Promise<ReadonlyMap<string, { digest: string; configDigest: string }>> {
  const scope = registryScope(repo);
  const { tagged, untagged } = await imageInventory(read, scope);
  // Eden never untags: the repository is emptied by EmptyOnDelete when CloudFormation deletes it.
  // Any untagged image is foreign.
  if (untagged.size !== 0) {
    ownership("ECR has an untagged image outside the recorded inventory.");
  }
  const verified = new Map<string, { digest: string; configDigest: string }>();
  const digests = new Map<string, string>();
  for (const [tag, digest] of tagged) {
    const image = expected.get(tag);
    if (image?.digest !== digest || !isDigest(image.configDigest)) {
      ownership("ECR has an image tag or digest outside the recorded inventory.");
    }
    const configDigest = digests.get(digest);
    if (configDigest === undefined) digests.set(digest, image.configDigest);
    else if (configDigest !== image.configDigest) {
      ownership("ECR image receipts disagree about the config for an exact manifest digest.");
    }
    verified.set(tag, { digest, configDigest: image.configDigest });
  }
  if ([...expected.keys()].some((tag) => !verified.has(tag))) {
    ownership("ECR did not return every recorded immutable image tag.");
  }
  return verified;
}

