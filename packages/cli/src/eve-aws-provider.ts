import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { type AwsApi, type AwsClock, AwsRequestFailure, awsClock, object, ownership, unconfirmedRead, withTransientReadRetry } from "./eve-aws-api.js";
import { requireAwsPreparedRuntime, validateAwsRuntimeConfig } from "./eve-aws-build.js";
import type { AwsConfig } from "./eve-aws-config.js";
import {
  AWS_CHECK, awsFailure, awsProjectId, awsWarning, type AwsCommandResult, type AwsHarnessOptions,
} from "./eve-aws-contract.js";
import { awsRetained, destroyAwsTransaction } from "./eve-aws-destroy.js";
import { discoverAwsTarget, requireAwsOwned, requireAwsRemotePins } from "./eve-aws-inspect.js";
import { awsUnrecoverableStack } from "./eve-aws-mutation.js";
import { isStableAwsStack } from "./eve-aws-stack.js";
import { awsNetworkFingerprint, awsTargetNetwork, requireAwsTargetNetwork, requireAwsTargetScope } from "./eve-aws-target.js";
import { renderAwsStackPhase } from "./eve-aws-template.js";
import type { AwsNativeIdentity } from "./eve-aws-contract.js";
import { requireAwsAlbCapacity, verifyAwsNetwork } from "./eve-aws-network.js";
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

export interface AwsInspected {
  readonly api: AwsApi;
  readonly databaseFingerprint: string;
}

export interface AwsProviderDependencies {
  readonly api?: AwsApi;
  readonly clock?: AwsClock;
  readonly serving?: AwsServingTransport;
  readonly engine?: (cwd: string) => Promise<DockerEngine>;
  readonly entry?: () => Promise<string>;
  readonly warn?: (warning: EvePreflightWarning) => void;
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

function installedVersion(name: string): string | undefined {
  try {
    const { version } = manifest(new URL(import.meta.resolve(`${name}/package.json`)));
    return typeof version === "string" ? version : "an unreadable version";
  } catch {
    return undefined;
  }
}

function release(version: string): readonly number[] | undefined {
  return /^(\d+)\.(\d+)\.(\d+)$/u.exec(version)?.slice(1).map(Number);
}

function newer(found: readonly number[], tested: readonly number[]): boolean {
  const index = found.findIndex((part, i) => part !== tested[i]);
  return index >= 0 && found[index]! > tested[index]!;
}

const LOCKFILES = ["bun.lock", "bun.lockb", "npm-shrinkwrap.json", "pnpm-lock.yaml", "package-lock.json", "yarn.lock"];

const PRODUCTION_SECTIONS = ["dependencies", "optionalDependencies", "peerDependencies"] as const;

interface ProjectSdk {
  readonly manager: "npm" | "pnpm";
  readonly sections: Readonly<Record<(typeof PRODUCTION_SECTIONS)[number], Readonly<Record<string, unknown>>>>;
}

// Eden runs from a project when the outermost node_modules holding it belongs to a package.json directory that contains
// the current directory, which is the Eden npx picks from inside that project. The project's manager is the one the
// packager would pick: npm with package-lock.json, pnpm with pnpm-lock.yaml, and nothing with any other or a second
// lockfile. Anything else (a global prefix, an npx or Bun cache, a project the packager refuses) gets the global line.
function projectSdk(): ProjectSdk | undefined {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const at = root.indexOf(`${sep}node_modules${sep}`);
  if (at <= 0) return undefined;
  const owner = root.slice(0, at);
  let cwd: string;
  let project: Readonly<Record<string, unknown>>;
  try {
    cwd = realpathSync(process.cwd());
    project = object(JSON.parse(readFileSync(join(owner, "package.json"), "utf8"))) ?? {};
  } catch {
    return undefined;
  }
  if (cwd !== owner && !cwd.startsWith(`${owner}${sep}`)) return undefined;
  const locks = LOCKFILES.filter((file) => existsSync(join(owner, file)));
  const manager = locks.length !== 1 ? undefined : locks[0] === "package-lock.json" ? "npm" : locks[0] === "pnpm-lock.yaml" ? "pnpm" : undefined;
  if (manager === undefined) return undefined;
  if (typeof project.packageManager === "string" && !project.packageManager.startsWith(`${manager}@`)) return undefined;
  return { manager, sections: Object.fromEntries(PRODUCTION_SECTIONS.map((section) => [section, object(project[section]) ?? {}])) as ProjectSdk["sections"] };
}

// One remediation for the named packages: a package the project declares outside devDependencies keeps its section,
// the rest are installed as the project's dev dependencies, or globally with this Eden.
function sdkInstall(
  project: ProjectSdk | undefined, eden: string, packages: readonly (readonly [string, string])[],
): string {
  if (project === undefined) {
    const line = `npm install --global ${[eden, ...packages.map((pin) => pin.join("@"))].join(" ")}`;
    return `Install Eden with the tested AWS SDK: ${line}, then rerun the same command with the global eden.`;
  }
  const sectionOf = (pin: string) => PRODUCTION_SECTIONS.find((section) => Object.hasOwn(project.sections[section], pin));
  const dev = packages.filter(([pin]) => sectionOf(pin) === undefined).map((pin) => pin.join("@"));
  const line = dev.length === 0 ? undefined
    : `${project.manager === "npm" ? "npm install --save-dev --save-exact" : "pnpm add -D --save-exact"} ${dev.join(" ")}`;
  const sentences = ["This Eden runs from the project's node_modules and loads the project's AWS SDK."];
  if (line !== undefined) sentences.push(`Install the tested AWS SDK in the project: ${line}.`);
  for (const section of PRODUCTION_SECTIONS) {
    const listed = packages.filter(([pin]) => sectionOf(pin) === section);
    if (listed.length === 0) continue;
    sentences.push(`In the project's package.json ${section}, set ${listed.map(([pin, tested]) => `${pin} to ${tested}`).join(", ")}, keeping ${listed.length === 1 ? "it" : "them"} under ${section}, then run ${project.manager} install.`);
  }
  sentences.push("Then rerun the same command.");
  return sentences.join(" ");
}

// The SDK pins Eden was tested with are its own devDependencies, which the published manifest keeps.
async function loadAwsSdk() {
  const { name, version, devDependencies } = manifest(new URL("../package.json", import.meta.url)) as {
    readonly name: string; readonly version: string; readonly devDependencies: Readonly<Record<string, string>>;
  };
  // The Lightsail small-server slice ships its client in this same manifest but is not part of the Fargate target:
  // an installed Fargate user must never be asked for it. In the release that wires the small-server target the
  // two clients become normal dependencies and this gate retires with Fargate.
  const pins = Object.entries(devDependencies).filter(([pin]) => pin.startsWith("@aws-sdk/") && pin !== "@aws-sdk/client-lightsail");
  const project = projectSdk();
  const eden = `${name}@${version}`;
  const missing: [string, string][] = [];
  const refused: [string, string][] = [];
  const untested: [string, string][] = [];
  const reasons: string[] = [];
  const found: string[] = [];
  for (const [pin, tested] of pins) {
    const have = installedVersion(pin);
    if (have === undefined) missing.push([pin, tested]);
    else if (have !== tested) {
      const [got, want] = [release(have), release(tested)];
      if (got === undefined || want === undefined || got[0] !== want[0]) {
        refused.push([pin, tested]);
        reasons.push(`${pin} ${have} is not a release of the tested major version (tested ${tested})`);
      } else if (newer(got, want)) {
        untested.push([pin, tested]);
        found.push(`${pin} ${have}`);
      } else {
        refused.push([pin, tested]);
        reasons.push(`${pin} ${have} is older than the tested ${tested}`);
      }
    }
  }
  if (missing.length > 0 || refused.length > 0) {
    const absent = missing.length === 0 ? [] : [`${missing.length} of ${pins.length} packages are missing, starting with ${missing[0]![0]}`];
    throw new EveCliError({
      code: "EVE_AWS_SDK_MISSING", source: "aws",
      message: `The AWS target needs the AWS SDK Eden was tested with, which Eden does not install: ${[...reasons, ...absent].join("; ")}.`,
      remediation: sdkInstall(project, eden, project === undefined ? pins : [...refused, ...missing]),
    });
  }
  const warnings: EvePreflightWarning[] = untested.length === 0 ? [] : [{
    id: "EVE_AWS_SDK_UNTESTED",
    message: `${untested.length} of ${pins.length} AWS SDK packages are newer than the versions Eden was tested with: ${found.join(", ")}.`,
    remediation: `The command runs with the newer SDK, and a field it adds can report EVE_AWS_OWNERSHIP_UNPROVEN. To use the tested versions instead: ${sdkInstall(project, eden, untested)}`,
  }];
  return { sdk: await import("./eve-aws-sdk.js"), warnings };
}

// A resource holding a rolled-back attempt's name or instance tag without the proof of birth is named, never claimed.
const RETAINED_STORAGE = new Set(["Encrypted session storage was retained and can still incur charges.", "The log group was retained."]);

function retainedWarnings(retained: readonly AwsNativeIdentity[]): EvePreflightWarning[] {
  return retained.length === 0 ? [] : [awsWarning("EVE_AWS_DATA_RETAINED", "Storage that earlier rolled-back first creates retained is still there and listed.")];
}

export function createAwsProvider(
  config: AwsConfig, options: AwsHarnessOptions = {}, deps: AwsProviderDependencies = {},
): EveTargetProvider<AwsAccess, AwsInspected, AwsCommandResult, AwsCommandResult> {
  const clock = deps.clock ?? awsClock;
  const serving = deps.serving ?? awsServingTransport();
  const sdkWarnings: EvePreflightWarning[] = [];
  const transport = async (): Promise<AwsApi> => {
    if (deps.api !== undefined) return withTransientReadRetry(deps.api);
    const { sdk, warnings } = await loadAwsSdk();
    for (const warning of warnings) {
      sdkWarnings.push(warning);
      deps.warn?.(warning);
    }
    return withTransientReadRetry(sdk.createAwsApi(config));
  };
  const remote = (api: AwsApi): AwsRemote => ({ api, clock, serving });
  const credentials = async () => {
    try {
      const api = await transport();
      await api.assertScope();
      return api;
    } catch (error: unknown) {
      if (error instanceof EveCliError) throw error;
      throw awsFailure("EVE_AWS_ACCESS_FAILED", "The selected AWS credentials could not be verified.");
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
      const { databaseFingerprint, secretKeys } = await validateAwsRuntimeConfig(input.runtimeConfig);
      const { api } = input.scope;
      await api.assertScope();
      const capacity = await verifyAwsNetwork(config, api.read, () => clock.now());
      return {
        checks: [check(AWS_CHECK.network, "passed", "The public subnets and issued certificate match the selected target.")],
        warnings: [],
        async readExact() {
          try {
            const discovery = await discoverAwsTarget(api.read, config, request, options);
            requireAwsOwned(discovery);
            if (discovery.state !== undefined) {
              requireAwsTargetScope(discovery.state, config);
              // A recorded destroy ends the birth the pins belong to: the fresh start answers to the network and
              // database the config carries now.
              const fresh = discovery.live === undefined && discovery.state.destroyed === true;
              if (!fresh) {
                requireAwsTargetNetwork(discovery.state, config);
                if (discovery.state.databaseFingerprint !== databaseFingerprint) {
                  throw awsFailure("EVE_AWS_POSTGRES_UNAVAILABLE", "The direct database does not match the recorded AWS target.");
                }
              }
            }
            if (discovery.live !== undefined && discovery.live.status.endsWith("_IN_PROGRESS")) {
              throw new EveCliError({
                code: "EVE_DEPLOY_BUSY", source: "aws",
                message: "The exact AWS stack has an operation in progress.",
                remediation: "Wait for the AWS operation to finish, then rerun the same command with the same config and selectors.",
              });
            }
            // The exact status check the deploy itself applies: a stack Eden cannot continue or recover is not
            // ready, whatever its reads otherwise say, and the failure names the status. A rolled-back first create
            // stays the one recoverable path, deleted by the deploy itself.
            if (discovery.live !== undefined && !isStableAwsStack(discovery.live.status) &&
                discovery.live.status !== "ROLLBACK_COMPLETE") {
              throw awsUnrecoverableStack(discovery.live.status);
            }
            // Without a state file the live stack's own fingerprint tags are the only proof it was built for this
            // database and network; the deploy refuses the same targets for the same reason.
            requireAwsRemotePins(discovery, databaseFingerprint, awsNetworkFingerprint(config));
            // The candidate's inline template is size-proved here, before any write deploy would do: every field of
            // fixed width stands in for the exact values only the deploy itself can know, while the entry source and
            // the secret keys — the fields whose length the operator controls — are the real ones. If it does not fit
            // now it cannot fit later, so the deploy never creates a paid stack for a candidate it cannot send.
            renderAwsStackPhase(discovery.input,
              { phase: "candidate", candidate: {
                release: `aws-${randomUUID()}`,
                imageDigest: `sha256:${"0".repeat(64)}`,
                secretVersion: randomUUID(), secretKeys, entrySource: await (deps.entry ?? installedEntry)(),
              } });
            if (discovery.live === undefined) requireAwsAlbCapacity(capacity);
            return {
              target: { api, databaseFingerprint },
              publicOrigin: `https://${config.hostname}`,
              checks: [check(AWS_CHECK.ownership, "passed", discovery.live === undefined
                ? "The exact AWS names are free." : "The AWS stack carries this target's pinned identity.")],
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
          verified.projectId !== awsProjectId(request.projectRoot) ||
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
        await deployAwsTransaction(remote(target.api), config, request, options, runtime, runtimeConfig, result.candidate, configuration, entry, ({ deployment, retained }) => {
          const warnings = [...result.warnings, ...retainedWarnings(retained)];
          if (deployment.dns.status === "pending") {
            warnings.push(awsWarning("EVE_AWS_DNS_PENDING", "ALB serving is proved. The public hostname's CNAME or health is not yet verified."));
          }
          outcome = {
            ...result, command: "eden deploy", candidate: { ...result.candidate, imageDigest: deployment.imageDigest },
            deployment, retained: awsRetained(awsTargetNetwork(config), retained, undefined, "deploy"), warnings,
            checks: [...result.checks,
              check(AWS_CHECK.fence, "passed", "The exact fenced migration job finished successfully before serving."),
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
        await destroyAwsTransaction(remote(api), config, request, options, ({ status, retained }) => {
          // The check claims what was read: the stack is absent; retained storage is listed, not claimed gone.
          const kept = retained.filter(({ reason }) => RETAINED_STORAGE.has(reason)).length;
          checks.push(check(AWS_CHECK.ownership, "passed", kept === 0 ? "CloudFormation and native reads proved the exact target absent."
            : `CloudFormation and native reads proved the exact target absent; ${kept} retained storage member(s) are listed.`));
          emit({
            command: "eden destroy", ok: true, target: "aws", environment: request.environment, name: request.name,
            status, retained, checks, warnings: [
            ...sdkWarnings,
            awsWarning("EVE_AWS_DATA_RETAINED", "Eden retained storage, logs, metadata and external resources. " +
              "The retained list covers every member the target state still records, re-read live on each command until a read shows it gone."),
          ]});
        });
      } catch (error: unknown) {
        if (error instanceof AwsRequestFailure) unconfirmedRead("A required exact AWS inventory could not be read during destroy.", error);
        throw error;
      }
    },
  };
}
