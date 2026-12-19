import { readFileSync } from "node:fs";

import { type AwsApi, type AwsClock, AwsRequestFailure, awsClock, object, ownership, unconfirmedRead, withTransientReadRetry } from "./eve-aws-api.js";
import { requireAwsPreparedRuntime, validateAwsRuntimeConfig } from "./eve-aws-build.js";
import type { AwsConfig } from "./eve-aws-config.js";
import {
  AWS_CHECK, AWS_ROLE_ID, awsFailure, awsProjectId, awsWarning, type AwsCommandResult, type AwsHarnessOptions,
} from "./eve-aws-contract.js";
import { awsRetained, destroyAwsTransaction } from "./eve-aws-destroy.js";
import { awsNeedsRecovery, inspectAwsTarget, readAwsTarget, type AwsTargetInspection } from "./eve-aws-inspect.js";
import type { AwsNativeIdentity } from "./eve-aws-state.js";
import { verifyAwsNetwork } from "./eve-aws-network.js";
import { awsServingTransport, type AwsServingTransport } from "./eve-aws-serving.js";
import { deployAwsTransaction, type AwsRemote } from "./eve-aws-transaction.js";
import { check } from "./eve-checks.js";
import { selectDockerEngine, type DockerEngine } from "./eve-docker-engine.js";
import type { EveTargetProvider } from "./eve-provider.js";
import type { EvePreflightWarning } from "./eve-control-plane.js";
import { EveCliError } from "./eve.js";

export interface AwsAccess {
  readonly api: AwsApi;
  readonly engine?: DockerEngine;
}

export interface AwsInspected extends AwsTargetInspection {
  readonly api: AwsApi;
  readonly databaseFingerprint: string;
}

export interface AwsProviderDependencies {
  readonly api?: AwsApi;
  readonly clock?: AwsClock;
  readonly serving?: AwsServingTransport;
  readonly engine?: (cwd: string) => Promise<DockerEngine>;
  readonly entry?: () => Promise<string>;
}

async function installedEntry(): Promise<string> {
  const modulePath = "./eve-aws-entry.js";
  const module = object(await import(modulePath).catch(() => undefined));
  if (typeof module?.EVE_AWS_ENTRY_SOURCE !== "string" || module.EVE_AWS_ENTRY_SOURCE.length === 0) {
    throw awsFailure("EVE_AWS_FENCE_FAILED", "This build does not contain the reviewed AWS fencing entry. Use an Eden build containing the AWS wrapper.");
  }
  return module.EVE_AWS_ENTRY_SOURCE;
}

function manifest(url: URL): { readonly version?: unknown } {
  return JSON.parse(readFileSync(url, "utf8")) as { readonly version?: unknown };
}

function installedVersion(name: string): unknown {
  try {
    return manifest(new URL(import.meta.resolve(`${name}/package.json`))).version;
  } catch {
    return undefined;
  }
}

async function loadAwsSdk() {
  const { name, version, peerDependencies } = manifest(new URL("../package.json", import.meta.url)) as {
    readonly name: string; readonly version: string; readonly peerDependencies: Readonly<Record<string, string>>;
  };
  const pins = Object.entries(peerDependencies);
  const missing = pins.filter(([pin, pinned]) => installedVersion(pin) !== pinned);
  if (missing.length > 0) {
    throw new EveCliError({
      code: "EVE_AWS_SDK_MISSING", source: "aws",
      message: `The AWS target needs the pinned AWS SDK, which Eden does not install by default; ${missing.length} of ${pins.length} packages are missing or at another version, starting with ${missing[0]![0]}.`,
      remediation: `Install Eden with the pinned AWS SDK: npm install --global ${[`${name}@${version}`, ...pins.map((pin) => pin.join("@"))].join(" ")}, then rerun the same command.`,
    });
  }
  return import("./eve-aws-sdk.js");
}

// A resource holding a rolled-back attempt's name or instance tag without the proof of birth is named, never claimed.
const RETAINED_STORAGE = new Set(["Encrypted session storage was retained and can still incur charges.", "The log group was retained."]);

function foreignOccupant({ logicalId, kind, id }: AwsNativeIdentity): EvePreflightWarning {
  return awsWarning("EVE_AWS_FOREIGN_OCCUPANT", `${logicalId} (${kind}) ${id} holds this target's name or instance tag but is not proved to be its own.`);
}

function retainedWarnings(retained: readonly AwsNativeIdentity[], foreign: readonly AwsNativeIdentity[]): EvePreflightWarning[] {
  return [
    ...(retained.length === 0 ? [] : [awsWarning("EVE_AWS_DATA_RETAINED", "Storage that earlier rolled-back first creates retained is still there and listed.")]),
    ...foreign.map(foreignOccupant),
  ];
}

export function createAwsProvider(
  config: AwsConfig, options: AwsHarnessOptions = {}, deps: AwsProviderDependencies = {},
): EveTargetProvider<AwsAccess, AwsInspected, AwsCommandResult, AwsCommandResult> {
  const clock = deps.clock ?? awsClock;
  const serving = deps.serving ?? awsServingTransport();
  const transport = async (): Promise<AwsApi> => withTransientReadRetry(deps.api ?? (await loadAwsSdk()).createAwsApi(config));
  const remote = (api: AwsApi): AwsRemote => ({ api, clock, serving });
  const credentials = async () => {
    try {
      const api = await transport();
      await api.assertScope();
      const { cfnRoleArn } = config;
      if (cfnRoleArn === undefined) return api;
      const name = cfnRoleArn.split("/").at(-1);
      const readRoleId = async () => {
        const role = object((await api.read("GetRole", { RoleName: name })).Role);
        if (role?.Arn !== cfnRoleArn || role.RoleName !== name || typeof role.RoleId !== "string" || !AWS_ROLE_ID.test(role.RoleId)) {
          throw awsFailure("EVE_AWS_SCOPE_MISMATCH", "IAM did not prove the selected CloudFormation role.");
        }
        return role.RoleId;
      };
      const cfnRoleId = await readRoleId();
      return { ...api, cfnRoleId, async assertScope() {
        await api.assertScope();
        if (await readRoleId() !== cfnRoleId) throw awsFailure("EVE_AWS_SCOPE_MISMATCH", "The selected CloudFormation role was replaced.");
      } };
    } catch (error: unknown) {
      if (error instanceof EveCliError) throw error;
      throw awsFailure("EVE_AWS_ACCESS_FAILED", "AWS credentials or the pinned CloudFormation role could not be verified.");
    }
  };
  return {
    async checkAccess(request) {
      const api = await credentials();
      const engine = await (deps.engine ?? selectDockerEngine)(request.cwd).catch(() => {
        throw awsFailure("EVE_AWS_ACCESS_FAILED", "A pinned local Docker engine is required for the AWS candidate.");
      });
      return { scope: { api, engine }, checks: [check(AWS_CHECK.access, "passed", "The AWS scope and local Docker engine are pinned.")], warnings: [] };
    },
    async inspectTarget(request, _options, input) {
      if (input.workflowWorld !== "@workflow/world-postgres") {
        throw awsFailure("EVE_AWS_WORLD_REQUIRED", "The compiled candidate does not select the supported Postgres World.");
      }
      if (input.projectId !== awsProjectId(request.projectRoot)) ownership("The candidate's project digest does not match the AWS selector.");
      if (input.runtimeConfig === undefined) throw awsFailure("EVE_AWS_POSTGRES_UNAVAILABLE", "The explicit runtime environment is required.");
      const { databaseFingerprint } = await validateAwsRuntimeConfig(input.runtimeConfig);
      const { api } = input.scope;
      await api.assertScope();
      await verifyAwsNetwork(config, api.read, () => clock.now());
      return {
        checks: [check(AWS_CHECK.network, "passed", "The public subnets and issued certificate match the selected target.")],
        warnings: [],
        async readExact() {
          try {
            const target = await readAwsTarget(api, config, request, options);
            if (awsNeedsRecovery(target.history)) {
              if (request.command === "preflight") {
                throw new EveCliError({
                  code: "DEPLOY_INDETERMINATE", source: "aws",
                  message: `AWS generation ${target.history.generations[0]!.intent.generationId} needs read-only reconciliation.`,
                  remediation: "Run deploy to reconcile, or destroy, with the same AWS config and selectors.",
                });
              }
              return { target: { ...target, api, databaseFingerprint }, publicOrigin: `https://${config.hostname}`, checks: [] };
            }
            const inspected = await inspectAwsTarget(api.read, target);
            const previous = inspected.active?.chain.find(({ intent }) => intent.operation === "deploy")?.intent;
            if (previous?.operation === "deploy" && previous.databaseFingerprint !== databaseFingerprint) {
              throw awsFailure("EVE_AWS_POSTGRES_UNAVAILABLE", "The direct database does not match the recorded AWS target.");
            }
            return {
              target: { ...inspected, api, databaseFingerprint },
              publicOrigin: `https://${config.hostname}`,
              checks: [check(AWS_CHECK.ownership, "passed", inspected.active === undefined
                ? "The exact AWS names are free." : "The AWS stack and native members match the recorded promotion.")],
            };
          } catch (error: unknown) {
            if (!(error instanceof AwsRequestFailure)) throw error;
            return unconfirmedRead("The exact AWS target inventory could not be read.", error);
          }
        },
      };
    },
    async apply(request, _options, { target, verified, result, onPromotion }) {
      if (request.command !== "deploy" || result.command !== "eden preflight" || !result.ok ||
          target.input.identity.projectId !== verified.projectId || target.layout.selector.projectRoot !== request.projectRoot ||
          target.input.identity.name !== request.name || target.input.identity.environment !== request.environment ||
          verified.runtimeConfig === undefined || verified.workflowWorld !== "@workflow/world-postgres") {
        ownership("The AWS apply input does not match the selected and verified candidate.");
      }
      const runtime = requireAwsPreparedRuntime(verified.runtimeEvidence);
      const runtimeConfig = verified.runtimeConfig;
      const configuration = await validateAwsRuntimeConfig(runtimeConfig);
      if (configuration.databaseFingerprint !== target.databaseFingerprint) {
        throw awsFailure("EVE_AWS_POSTGRES_UNAVAILABLE", "The direct database changed after the AWS target was inspected.");
      }
      const entry = await (deps.entry ?? installedEntry)();
      let outcome: AwsCommandResult | undefined;
      try {
        await deployAwsTransaction(remote(target.api), target, runtime, runtimeConfig, result.candidate, configuration, entry, ({ promotion, retained, foreign }) => {
          const warnings = [...result.warnings, ...retainedWarnings(retained, foreign)];
          if (promotion.deployment.dns.status === "pending") {
            warnings.push(awsWarning("EVE_AWS_DNS_PENDING", "ALB serving is proved. The public hostname's CNAME or health is not yet verified."));
          }
          outcome = {
            ...result, command: "eden deploy", candidate: { ...result.candidate, imageDigest: promotion.deployment.imageDigest },
            deployment: promotion.deployment, retained: awsRetained(config, retained, undefined), warnings,
            checks: [...result.checks,
              check(AWS_CHECK.fence, "passed", "The exact connectivity and fenced migration jobs finished successfully before serving."),
              check(AWS_CHECK.serving, "passed", "The exact task is the sole healthy backend and passed TLS health through the ALB.")],
          };
          onPromotion(outcome);
        });
      } catch (error: unknown) {
        if (outcome !== undefined && error instanceof EveCliError) return { result: outcome, failure: error };
        if (error instanceof AwsRequestFailure) unconfirmedRead("A required native AWS read did not prove the recorded transaction.", error);
        throw error;
      }
      return { result: outcome ?? ownership("The AWS transaction did not prove a promotion.") };
    },
    async destroy(request, _options, checks, _state, emit) {
      const api = await credentials();
      checks.push(check(AWS_CHECK.access, "passed", "The selected AWS scope is pinned."));
      try {
        await destroyAwsTransaction(remote(api), config, request, options, ({ status, retained, foreign }) => {
          // The check claims what was read: the stack is absent; retained storage is listed, not claimed gone.
          const kept = retained.filter(({ reason }) => RETAINED_STORAGE.has(reason)).length;
          checks.push(check(AWS_CHECK.ownership, "passed", kept === 0 ? "CloudFormation and native reads proved the exact target absent."
            : `CloudFormation and native reads proved the exact target absent; ${kept} retained storage member(s) are listed.`));
          emit({
            command: "eden destroy", ok: true, target: "aws", environment: request.environment, name: request.name,
            status, retained, checks, warnings: [
            awsWarning("EVE_AWS_DATA_RETAINED", "Eden retained storage, logs, metadata and external resources."),
            ...foreign.map(foreignOccupant),
          ]});
        });
      } catch (error: unknown) {
        if (error instanceof AwsRequestFailure) unconfirmedRead("A required exact AWS inventory could not be read during destroy.", error);
        throw error;
      }
    },
  };
}
