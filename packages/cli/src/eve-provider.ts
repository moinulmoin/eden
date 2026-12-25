import type { EveCliError, EveCliExecutionRequest } from "./eve.js";
import type { EveProjectBuildCandidate } from "./eve-packaging.js";
import type { EveCompiledAgent } from "./eve-candidate.js";
import type { EveRuntimeConfig } from "./eve-runtime-config.js";
import type {
  EveDestroyOutcome,
  EvePreflightCheck,
  EvePreflightOptions,
  EvePreflightResult,
  EvePreflightRuntimeEvidence,
  EvePreflightWarning,
} from "./eve-control-plane.js";
import type { EveGenerationStateWriter, EveTargetStateWriter } from "./eve-target-state.js";

export interface EveProviderAccessInput {
  readonly runtimeConfig: EveRuntimeConfig | undefined;
  readonly envFileRead: boolean;
  readonly sandboxRefused: boolean;
}

export interface EveProviderInspectionInput<Scope> {
  readonly scope: Scope;
  readonly candidate: EveProjectBuildCandidate;
  readonly workflowWorld: string | undefined;
  /** What Eve resolved at build time; read once by the caller. */
  readonly compiled: EveCompiledAgent;
  readonly projectId: string | undefined;
  readonly runtimeConfig: EveRuntimeConfig | undefined;
  readonly warnings: readonly EvePreflightWarning[];
}

export interface EveProviderInspection<Target> {
  readonly checks: readonly EvePreflightCheck[];
  readonly warnings: EvePreflightWarning[];
  readExact(): Promise<{
    readonly checks: readonly EvePreflightCheck[];
    readonly target: Target;
    readonly publicOrigin?: string;
  } | {
    readonly target?: never;
    failureChecks(): readonly EvePreflightCheck[];
  }>;
}

export interface EveProviderApplyInput<Target, Result = EvePreflightResult> {
  readonly verified: {
    readonly candidate: EveProjectBuildCandidate;
    readonly projectId: string;
    readonly runtimeEvidence: EvePreflightRuntimeEvidence;
    readonly runtimeConfig: EveRuntimeConfig | undefined;
    readonly workflowWorld: string | undefined;
  };
  readonly target: Target;
  readonly result: Result;
  readonly state: EveGenerationStateWriter;
  readonly onPromotion: (result: Result) => void;
}

export type EveProviderDestroyRequest = Pick<EveCliExecutionRequest, "projectRoot" | "environment" | "name" | "deleteData">;

export interface EveTargetProvider<Scope, Target, Result = EvePreflightResult, Destroy = EveDestroyOutcome> {
  checkAccess(
    request: EveCliExecutionRequest,
    options: EvePreflightOptions,
    input: EveProviderAccessInput,
  ): Promise<{
    readonly scope: Scope;
    readonly checks: readonly EvePreflightCheck[];
    readonly warnings: readonly EvePreflightWarning[];
  }>;
  inspectTarget(
    request: EveCliExecutionRequest,
    options: EvePreflightOptions,
    input: EveProviderInspectionInput<Scope>,
  ): Promise<EveProviderInspection<Target>>;
  apply(
    request: EveCliExecutionRequest,
    options: EvePreflightOptions,
    input: EveProviderApplyInput<Target, Result>,
  ): Promise<{ readonly result: Result; readonly failure?: EveCliError }>;
  destroy(
    request: EveProviderDestroyRequest,
    options: EvePreflightOptions,
    checks: EvePreflightCheck[],
    state: EveTargetStateWriter,
    emit: (outcome: Destroy) => void,
    fail: (code: string, message: string, remediation?: string) => never,
  ): Promise<void>;
}
