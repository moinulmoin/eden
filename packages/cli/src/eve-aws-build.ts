import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { isIP } from "node:net";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { AWS_DIGEST, AWS_GENERATION_ID, AWS_POSTGRES_ENV_OVERRIDES, awsFailure, awsWithCleanupFailure } from "./eve-aws-contract.js";
import { awsLayout, verifyAwsLayout } from "./eve-aws-target.js";
import { validateAwsSecretKeys } from "./eve-aws-template.js";
import {
  DEFAULT_EVE_HOST_REQUIREMENTS, DEFAULT_EVE_NODE_IMAGE, runtimeConfigExclusion,
} from "./eve-candidate.js";
import { check } from "./eve-checks.js";
import type { EvePreflightRuntimeEvidence } from "./eve-control-plane.js";
import type { DockerEngine } from "./eve-docker-engine.js";
import { EveDockerPostgresError, withEveDockerPostgresProbe } from "./eve-docker-postgres.js";
import {
  eveDockerHostArgs, pinnedEveDockerEnvironment, revalidateEveProjectCandidateInputs, type EveProjectBuildCandidate,
} from "./eve-packaging.js";
import { EveRuntimeConfigError, type EveRuntimeConfig } from "./eve-runtime-config.js";
import { buildEveRuntimeImage, discardEveRuntimeImage, revalidateEveRuntimeCandidate } from "./eve-runtime-image.js";
import { eveGenerationStateWriter } from "./eve-target-state.js";
import { EveCliError, type EveCliExecutionRequest } from "./eve.js";

const exec = promisify(execFile);
const MAX_SECRET_BYTES = 65_536;
const POSTGRES_URL_OVERRIDES = /^(?:host(?:addr)?|port|user|password|database|dbname|connectionstring|ssl|sslcert|sslkey|sslpassword|sslnegotiation|keepalive(?:initialdelaymillis)?)$/iu;
const POSTGRES_URL_KEYS = /^(?:sslmode|sslrootcert)$/iu;

function postgresFingerprint(value: string | undefined): string {
  try {
    if (value === undefined || !/^postgres(?:ql)?:\/\//u.test(value) || /[^!-~]|#|%(?![a-fA-F0-9]{2})/u.test(value)) {
      throw new Error();
    }
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/\.$/u, "");
    const port = Number(url.port || 5432);
    const database = decodeURI(url.pathname.slice(1));
    const user = decodeURIComponent(url.username);
    const password = decodeURIComponent(url.password);
    const keys = [...url.searchParams.keys()];
    const hostLabels = host.split(".");
    if (!host || isIP(host.replace(/^\[|\]$/gu, "")) !== 0 || !user || !password || !database || `${database}${user}${password}`.includes("\0") ||
        host.length > 253 || hostLabels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label)) ||
        /-pooler|(?:^|[.-])(?:pooler|pgbouncer)(?:[.-]|$)|(?:^|\.)localhost$/u.test(host) ||
        port <= 0 || port === 6543 || port === 6432 ||
        url.searchParams.get("sslmode") !== "verify-full" ||
        url.searchParams.getAll("sslrootcert").some((root) => !root.startsWith("/")) ||
        new Set(keys.map((key) => key.toLowerCase())).size !== keys.length ||
        keys.some((key) => POSTGRES_URL_OVERRIDES.test(key) || (POSTGRES_URL_KEYS.test(key) && key !== key.toLowerCase()))) {
      throw new Error();
    }
    return createHash("sha256").update(JSON.stringify([host, port, database])).digest("hex");
  } catch {
    throw new EveCliError({
      code: "EVE_AWS_POSTGRES_UNAVAILABLE", source: "aws",
      message: "WORKFLOW_POSTGRES_URL is not an accepted direct Postgres URL for AWS.",
      remediation: "Set a direct DNS hostname, username, password and database in WORKFLOW_POSTGRES_URL. Use sslmode=verify-full, give sslrootcert as an absolute path or omit it, remove sslnegotiation, keepAlive and keepAliveInitialDelayMillis, write sslmode and sslrootcert in lower case, percent-encode non-ASCII characters, encode a literal % as %25 and keep existing %XX escapes, then rerun eden preflight --target aws.",
    });
  }
}

export async function validateAwsRuntimeConfig(config: EveRuntimeConfig): Promise<{
  databaseFingerprint: string;
  secretKeys: readonly string[];
}> {
  await config.revalidate();
  const secretKeys = config.seam.variableNames;
  validateAwsSecretKeys(secretKeys);
  if (secretKeys.some((key) => AWS_POSTGRES_ENV_OVERRIDES.test(key) || key === "BASH_ENV" || key === "ENV")) {
    throw new EveCliError({
      code: "EVE_ENV_RESERVED_VARIABLE", source: "aws",
      message: "The AWS runtime environment contains a reserved Postgres or shell control variable.",
      remediation: "Remove the control variable from --env-file and configure the database only through WORKFLOW_POSTGRES_URL, then rerun eden preflight --target aws.",
    });
  }
  const databaseFingerprint = config.withProtectedValues((values) => {
    if (Object.values(values).some((value) => value.includes("\0")) ||
        Buffer.byteLength(JSON.stringify(values), "utf8") > MAX_SECRET_BYTES) {
      throw new EveCliError({
        code: "EVE_ENV_FILE_INVALID", source: "aws",
        message: "The AWS runtime environment cannot contain NUL bytes or exceed 65,536 UTF-8 bytes as JSON.",
        remediation: "Remove NUL bytes or reduce the env-file JSON to at most 65,536 UTF-8 bytes, then rerun preflight.",
      });
    }
    return postgresFingerprint(values.WORKFLOW_POSTGRES_URL);
  });
  return { databaseFingerprint, secretKeys };
}

async function revalidateRuntimePath(request: EveCliExecutionRequest, config: EveRuntimeConfig): Promise<void> {
  const selected = request.envFile === undefined ? undefined : resolve(request.cwd, request.envFile);
  const details = selected === undefined ? undefined : await lstat(selected).catch(() => undefined);
  if (selected === undefined || details?.isFile() !== true || details.nlink !== 1 ||
      await realpath(selected).catch(() => undefined) !== config.inputPath) {
    throw new EveRuntimeConfigError({
      code: "EVE_ENV_FILE_RACE", source: "--env-file",
      message: "The explicit AWS environment path changed or no longer names a single regular file.",
      remediation: "Supply an unchanged regular env file without hard links, then rerun the same command.",
    });
  }
  await config.revalidate();
}

interface VerifiedAwsRuntime extends EvePreflightRuntimeEvidence {
  readonly ok: true;
  readonly imageDigest: string;
  readonly imageReference: string;
}

export interface AwsPreparedRuntime extends VerifiedAwsRuntime {
  readonly imageId: string;
  /** Tags the pinned local image onto the exact reference and pushes it, with only the given environment overrides. */
  pushImage(reference: string, environment: Readonly<Record<string, string>>): Promise<void>;
  revalidate(): Promise<void>;
  dispose(): Promise<void>;
}

export function requireAwsPreparedRuntime(value: EvePreflightRuntimeEvidence): AwsPreparedRuntime {
  const runtime = value as Partial<AwsPreparedRuntime>;
  if (runtime.ok !== true || typeof runtime.imageId !== "string" || !AWS_DIGEST.test(runtime.imageId) ||
      runtime.imageDigest !== runtime.imageId || runtime.imageReference !== runtime.imageId ||
      value.cleanup.imageIdentity !== "exact" || !value.cleanup.imageRetained || !value.cleanup.verified ||
      !value.cleanup.bootContainerRemoved || typeof runtime.pushImage !== "function" ||
      typeof runtime.revalidate !== "function" || typeof runtime.dispose !== "function") {
    throw new EveCliError({
      code: "EVE_IMAGE_IDENTITY_UNAVAILABLE", source: "aws",
      message: "AWS apply requires a verified and retained local image.",
      remediation: "Rebuild the candidate with eden deploy --target aws using the same selectors.",
    });
  }
  return runtime as AwsPreparedRuntime;
}

function cleanupFailure(imageId: string | undefined): EveCliError {
  return new EveCliError({
    code: "CLEANUP_UNVERIFIED", source: "aws",
    message: "Cleanup of the disposable AWS candidate image or probe could not be proved.",
    remediation: `Keep the AWS generation evidence and inspect only its recorded local artifacts${imageId === undefined ? "" : ` and image ${imageId}`}. ` +
      "Do not prune Docker or redeploy a promoted target to clean up local files.",
  });
}

async function bootAwsRuntime(
  request: EveCliExecutionRequest,
  candidate: EveProjectBuildCandidate,
  engine: DockerEngine,
  runtimeConfig: EveRuntimeConfig,
  generationId: string,
  retainImage: boolean,
) {
  const layout = awsLayout(request);
  const generationRoot = join(layout.generationsRoot, generationId);
  if (!AWS_GENERATION_ID.test(generationId) || candidate.generationId !== generationId || candidate.generationRoot !== generationRoot) {
    throw awsFailure("EVE_AWS_OWNERSHIP_UNPROVEN", "The AWS build candidate is outside the selected generation.");
  }
  await verifyAwsLayout(layout);
  const generation = await lstat(generationRoot).catch(() => undefined);
  const verifyGeneration = async () => {
    await verifyAwsLayout(layout);
    const observed = await lstat(generationRoot).catch(() => undefined);
    if (generation?.isDirectory() !== true || observed?.isDirectory() !== true ||
        generation.dev !== observed.dev || generation.ino !== observed.ino) {
      throw awsFailure("EVE_AWS_OWNERSHIP_UNPROVEN", "The AWS build generation changed or could not be proved.");
    }
  };
  await verifyGeneration();
  const writer = eveGenerationStateWriter(layout, generationRoot);
  const probeEvidence = {
    engineId: engine.id,
    nonce: generationId.slice("aws-".length).replaceAll("-", ""),
    writer: {
      async writeEvidence(filename: string, contents: string) {
        await verifyGeneration();
        await writer.writeEvidence(filename, contents);
      },
    },
  };
  let retainedId: string | undefined;
  let callbackFailure: { error: unknown } | undefined;
  const discard = async () => {
    const imageId = retainedId;
    if (imageId === undefined) return;
    const disposed = await verifyGeneration().then(() => discardEveRuntimeImage({
      imageId, generationId, generationRoot, dockerHost: engine.socket, assertPinned: () => engine.assertPinned(),
    })).catch(() => false);
    if (!disposed) throw cleanupFailure(imageId);
    retainedId = undefined;
  };
  try {
    await revalidateRuntimePath(request, runtimeConfig);
    await engine.assertPinned();
    return await withEveDockerPostgresProbe(engine.socket, request.projectRoot, probeEvidence, async (probe) => {
      try {
        const result = await buildEveRuntimeImage({
          candidate, nodeImage: DEFAULT_EVE_NODE_IMAGE, hostRequirements: DEFAULT_EVE_HOST_REQUIREMENTS,
          dockerHost: engine.socket, assertPinned: () => engine.assertPinned(),
          bootNetwork: probe.network, bootPostgresUrl: probe.postgresUrl, bootProbeEvidence: probeEvidence,
          workflowWorld: "@workflow/world-postgres", retainImage,
        });
        const { image, cleanup } = result;
        const imageId = image?.imageId;
        if (imageId !== undefined && AWS_DIGEST.test(imageId) && cleanup.imageRetained &&
            cleanup.imageIdentity === "exact") retainedId = imageId;
        if (result.returnCode === "CLEANUP_UNVERIFIED" || !cleanup.verified || !cleanup.bootContainerRemoved) {
          throw cleanupFailure(retainedId);
        }
        if (!result.deployable || image === null || imageId === undefined || !AWS_DIGEST.test(imageId) ||
            image.platform !== "linux/amd64" || image.imageDigest !== imageId || image.imageReference !== imageId ||
            result.runtime?.healthVerified !== true ||
            result.candidateImageId !== imageId || cleanup.imageIdentity !== "exact" || cleanup.imageRetained !== retainImage) {
          throw new EveCliError({
            code: result.returnCode === "EVE_PACKAGE_READY" || result.returnCode === "EVE_HEALTH_FAILED" ? "EVE_BUILD_FAILED" : result.returnCode,
            source: "aws",
            message: "The Linux/amd64 image did not prove an exact, healthy Eve boot against disposable Postgres.",
            remediation: "Check local Docker access and Eve startup without real env-file values, then rerun preflight.",
          });
        }
        const evidence: VerifiedAwsRuntime = {
          ok: true, imageDigest: imageId, imageReference: imageId, cleanup,
          checks: result.checks.map(({ id, status, reason, remediation }) =>
            check(id, status === "pass" ? "passed" : "failed", reason, remediation ?? undefined)),
        };
        const revalidate = async () => {
          await verifyGeneration();
          await revalidateRuntimePath(request, runtimeConfig);
          try {
            await revalidateEveProjectCandidateInputs(candidate, runtimeConfigExclusion(runtimeConfig));
            if ((await revalidateEveRuntimeCandidate(candidate)).digest !== image.runtimeClosure.digest) throw new Error();
          } catch {
            throw new EveCliError({
              code: "SOURCE_RACE", source: "aws",
              message: "The selected project inputs or runtime closure changed after the AWS candidate was verified.",
              remediation: "Discard the stale candidate and retry with unchanged source, lockfile and env file.",
            });
          }
          await engine.assertPinned().catch(() => {
            throw awsFailure("EVE_AWS_ACCESS_FAILED", "The selected local Docker engine could not be revalidated.");
          });
        };
        return { imageId, evidence, revalidate, discard };
      } catch (error: unknown) {
        callbackFailure = { error };
        throw error;
      }
    });
  } catch (error: unknown) {
    const primary = callbackFailure === undefined ? error : callbackFailure.error;
    let failure: EveCliError;
    if (primary instanceof EveDockerPostgresError) {
      failure = primary.code === "CLEANUP_UNVERIFIED"
        ? new EveCliError({ code: primary.code, source: "aws", message: primary.message, remediation: primary.remediation })
        : new EveCliError({
        code: "WORLD_MIGRATION_FAILED", source: "aws",
        message: "The disposable Postgres sidecar could not be started and proved ready.",
        remediation: "Restore access to a local Docker engine with isolated bridge networks, then rerun preflight.",
      });
    } else if (primary instanceof EveCliError) {
      failure = primary;
    } else if (primary instanceof EveRuntimeConfigError) {
      failure = new EveCliError({ code: primary.code, source: primary.source ?? "aws", message: primary.message, remediation: primary.remediation });
    } else {
      failure = awsFailure("EVE_AWS_ACCESS_FAILED", "The pinned local runtime build could not complete safely.");
    }
    if (callbackFailure !== undefined && callbackFailure.error !== error) {
      const cleanup = error instanceof EveDockerPostgresError
        ? new EveCliError({ code: error.code, source: "aws", message: error.message, remediation: error.remediation })
        : error instanceof EveCliError ? error : cleanupFailure(retainedId);
      failure = awsWithCleanupFailure(failure, cleanup);
    }
    try {
      await discard();
    } catch {
      throw awsWithCleanupFailure(failure, cleanupFailure(retainedId));
    }
    throw failure;
  }
}

export async function verifyAwsRuntime(
  request: EveCliExecutionRequest,
  candidate: EveProjectBuildCandidate,
  engine: DockerEngine,
  runtimeConfig: EveRuntimeConfig,
  generationId: string,
): Promise<VerifiedAwsRuntime> {
  const runtime = await bootAwsRuntime(request, candidate, engine, runtimeConfig, generationId, false);
  await runtime.revalidate();
  return runtime.evidence;
}

export async function prepareAwsRuntime(
  request: EveCliExecutionRequest,
  candidate: EveProjectBuildCandidate,
  engine: DockerEngine,
  runtimeConfig: EveRuntimeConfig,
  generationId: string,
): Promise<AwsPreparedRuntime> {
  const runtime = await bootAwsRuntime(request, candidate, engine, runtimeConfig, generationId, true);
  const { imageId } = runtime;
  let disposal: Promise<void> | undefined;
  const dispose = () => disposal ??= runtime.discard();
  const revalidate = async () => {
    if (disposal !== undefined) throw cleanupFailure(imageId);
    await runtime.revalidate();
    const exact = await engine.inspect<readonly [unknown, unknown, unknown, Record<string, unknown> | null]>(
      "image", imageId, ["Id", "Os", "Architecture", "Config.Labels"],
    ).catch(() => undefined);
    if (exact?.[0] !== imageId || exact[1] !== "linux" || exact[2] !== "amd64" ||
        exact[3]?.["eden.eve.generation"] !== generationId) {
      throw new EveCliError({
        code: "EVE_IMAGE_IDENTITY_MISMATCH", source: "aws",
        message: "The retained image no longer matches the verified local Linux/amd64 candidate.",
        remediation: "Keep the AWS generation records and inspect the recorded local image before retrying.",
      });
    }
    await engine.assertPinned().catch(() => {
      throw awsFailure("EVE_AWS_ACCESS_FAILED", "The selected local Docker engine could not be revalidated.");
    });
  };
  const pushImage = (reference: string, environment: Readonly<Record<string, string>>) =>
    pushAwsImage(engine, request.projectRoot, imageId, reference, environment);
  return { ...runtime.evidence, imageId, pushImage, revalidate, dispose };
}

// The push tags the verified local image onto the release reference and pushes that. The local reference is Eden's own,
// made only for the push, and it goes before any outcome is reported: a tagged image is not unreferenced, so the
// scoped discard refuses it. Removing the only reference removes the image too, so the image's absence afterwards is
// as good a result as an untagged image; what is refused is a remaining reference, or a removal that failed, and
// either is a cleanup failure, never silent.
export async function pushAwsImage(
  engine: DockerEngine, projectRoot: string, imageId: string, reference: string,
  environment: Readonly<Record<string, string>>,
): Promise<void> {
  const run = async (args: readonly string[]) => {
    await engine.assertPinned();
    await exec("docker", [...eveDockerHostArgs(engine.socket), ...args], {
      cwd: projectRoot, env: { ...pinnedEveDockerEnvironment(), ...environment },
      timeout: 3_600_000, maxBuffer: 4 * 1024 * 1024,
    });
    await engine.assertPinned();
  };
  await run(["image", "tag", imageId, reference]);
  let pushed: unknown;
  try {
    await run(["push", reference]);
  } catch (error: unknown) {
    pushed = error;
  }
  // The reference's removal runs after a landed push and after a failed one alike: a failed push is retried under a
  // fresh release tag, so the reference is Eden's to drop either way. A removal that fails is a cleanup failure,
  // never silent; it is thrown in the push's place, since the caller classifies a push error as indeterminate and
  // would otherwise drop the one remediation that names the leftover image.
  try {
    await run(["image", "rm", reference]);
    const exact = await engine.inspect<readonly [unknown, readonly string[], readonly string[]] | undefined>(
      "image", imageId, ["Id", "RepoTags", "RepoDigests"],
    ).catch(() => undefined);
    if (exact !== undefined && (exact[0] !== imageId || exact[1].length !== 0 || exact[2].length !== 0)) {
      throw new Error("The pushed image still carries a local reference.");
    }
  } catch {
    throw cleanupFailure(imageId);
  }
  if (pushed !== undefined) throw pushed;
}
