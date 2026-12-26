import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import type { EveCliExecutionRequest } from "./eve.js";
import {
  buildEveProjectSnapshot,
  checkEveSandboxProvider,
  checkEveVersion,
  createDockerEveProjectBuilder,
  parseEveRelease,
  revalidateEveProjectCandidateInputs,
  EVE_LATEST_TESTED_VERSION,
  EvePackagingError,
  IMAGE_ID_PATTERN,
  type EveNodeImage,
  type EvePackagingCheck,
  type EveProjectBuildCandidate,
  type EveProjectPackagingResult,
  type EveRuntimeConfigExclusion,
} from "./eve-packaging.js";
import {
  buildEveRuntimeImage,
  revalidateEveRuntimeCandidate,
  validateEveHostRequirements,
  type EveHostRequirements,
  type EveRuntimeImageRequest,
} from "./eve-runtime-image.js";
import {
  EveRuntimeConfigError,
  prepareEveRuntimeInjection,
  type EveRuntimeConfig,
  type EveRuntimeInjection,
} from "./eve-runtime-config.js";
import { blockedAfterFailure, check, eveProgress } from "./eve-checks.js";
import type {
  EvePreflightCandidate,
  EvePreflightCheck,
  EvePreflightOptions,
  EvePreflightRuntimeEvidence,
  EvePreflightRuntimeRunnerRequest,
  EvePreflightWarning,
} from "./eve-control-plane.js";

export const DEFAULT_EVE_HOST_REQUIREMENTS: EveHostRequirements = Object.freeze({
  architecture: "linux/amd64",
  world: "supported",
  sandbox: "supported",
  privileged: false,
  devices: "none",
  kernel: "supported",
  network: "supported",
  durableLocalFilesystem: false,
});

export const DEFAULT_EVE_NODE_IMAGE: EveNodeImage = Object.freeze({
  reference: "node:24.17.0-bookworm-slim",
  digest: "sha256:862263c612aa437e3037674b85419622a9d93bff80aa1eee5398dfe686375532",
});

function mapPackagingCheck(value: EvePackagingCheck): EvePreflightCheck {
  const id = (() => {
    if (value.id.startsWith("VAL-")) return value.id;
    switch (value.id) {
      case "ROOT_INVALID":
        return "VAL-CLI-004";
      case "UNSUPPORTED_TOOLCHAIN":
      case "DEPENDENCY_AMBIGUITY":
        return "VAL-BUILD-001";
      case "SOURCE_RACE":
        return "VAL-CROSS-004";
      case "EVE_BUILD_FAILED":
      case "UNSUPPORTED_EVE_OUTPUT":
        return "VAL-BUILD-004";
      case "SECRET_EXCLUSION_FAILED":
        return "VAL-SEC-003";
      case "DOCKER_PLATFORM_BLOCKED":
        return "VAL-BUILD-005";
      case "EVE_ENV_FILE_SOURCE_ALIAS":
      case "EVE_AWS_CREDENTIALS_IN_PROJECT":
      case "EVE_SANDBOX_PROVIDER":
        return value.id;
      default:
        return `EVE-${value.id}`;
    }
  })();
  return check(
    id,
    value.status === "pass" ? "passed" : "failed",
    value.reason,
    value.remediation ?? undefined,
  );
}

/**
 * Path, inside the built snapshot, of the manifest `eve build` wrote up to
 * Eve 1.10.0 with the resolved agent configuration. Since 1.11.0 the same
 * facts sit as JSON data in the compiled agent entry, and the schedules,
 * with their cron, in the build summary the packaging Dockerfile copies
 * beside it.
 */
export const EVE_COMPILED_MANIFEST_PATH =
  ".output/.eve/compile/compiled-agent-manifest.json";
export const EVE_COMPILED_ENTRY_PATH = ".output/.eve/compile/agent-entry.mjs";
export const EVE_BUILD_SUMMARY_PATH = ".output/.eve/agent-summary.json";

const MAX_COMPILED_BYTES = 8 * 1024 * 1024;

export interface EveCompiledSchedule {
  readonly name: string;
  readonly cron: string;
  readonly timezone?: string;
}

/** What Eve resolved at build time and Eden deploys around. */
export interface EveCompiledAgent {
  /**
   * The Workflow World Eve resolved at build time. `undefined`, `local` and
   * `@workflow/world-local` mean Eve's container-local default World.
   */
  readonly world: string | undefined;
  /** The module whose models route through Vercel AI Gateway; undefined when none does. */
  readonly gatewaySource: string | undefined;
  readonly schedules: readonly EveCompiledSchedule[];
}

export class EveCompiledAgentError extends Error {
  readonly code = "EVE_COMPILED_AGENT_UNREADABLE";
  readonly remediation: string;

  constructor(reason: string, readonly eveVersion: string, remediation?: string) {
    super(
      `${reason} Eve ${eveVersion} built it; the newest Eve Eden has tested is ${EVE_LATEST_TESTED_VERSION}.`,
    );
    this.name = "EveCompiledAgentError";
    this.remediation = remediation ??
      `Pin Eve to ${EVE_LATEST_TESTED_VERSION} to stay on a tested version (see docs/eve-compatibility.md), or update Eden to a release that tests Eve ${eveVersion}; see docs/troubleshooting.md.`;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compiledSchedule(value: unknown): EveCompiledSchedule | undefined {
  if (!isRecord(value) || typeof value.name !== "string" || value.name.trim() === "" ||
    typeof value.cron !== "string" || value.cron.trim() === "") {
    return undefined;
  }
  // A present timezone Eve copies verbatim; anything but a string is a shape
  // Eden does not know and must not read as an omitted zone.
  if (value.timezone !== undefined && typeof value.timezone !== "string") {
    return undefined;
  }
  return {
    name: value.name,
    cron: value.cron,
    ...(typeof value.timezone === "string" ? { timezone: value.timezone } : {}),
  };
}

function gatewaySource(routing: unknown, fallback: string): string | undefined {
  return isRecord(routing) && routing.kind === "gateway" ? fallback : undefined;
}

function sourcePath(source: unknown, fallback: string): string {
  return isRecord(source) && typeof source.logicalPath === "string"
    ? source.logicalPath
    : fallback;
}

/**
 * The JSON data Eve 1.11.0 passes to `createAgentEntry`, or that bundle
 * formats 1 (1.12.0 and later) and 2 (1.26.0 and later) bind to
 * `agentEntryData`. The module is read
 * as text and its bound literal is parsed as data; Eden never imports it.
 * Returns the bundle format for one Eden does not know, and undefined when
 * neither binding is there or the literal is not JSON.
 */
function compiledEntryData(text: string):
  | { readonly kind: "data"; readonly value: unknown; readonly format: string | undefined }
  | { readonly kind: "format"; readonly version: string }
  | undefined {
  const format = /^export const bundleFormatVersion = (\d+);\s*$/mu.exec(text)?.[1];
  if (format !== undefined && format !== "1" && format !== "2") return { kind: "format", version: format };
  const bound = (format === undefined
    ? /^export const agentEntry = createAgentEntry\(/mu
    : /^export const agentEntryData = /mu).exec(text);
  if (bound === null) return undefined;
  const start = bound.index + bound[0].length;
  let end = start;
  let depth = 0;
  let quoted = false;
  for (; end < text.length; end += 1) {
    const char = text[end];
    if (quoted) {
      if (char === "\\") end += 1;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "{" || char === "[") depth += 1;
    else if (char === "}" || char === "]") {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  if (text[start] !== "{" || depth !== 0) return undefined;
  if (!text.slice(end + 1).startsWith(format === undefined ? ")" : ";")) return undefined;
  try {
    return { kind: "data", value: JSON.parse(text.slice(start, end + 1)) as unknown, format };
  } catch {
    return undefined;
  }
}

/**
 * The one reader for what Eve resolved at build time: the compiled manifest
 * up to Eve 1.10.0, otherwise the compiled agent entry with the schedules
 * from Eve's build summary. A shape Eden does not know fails closed; it
 * never reads as a local World or as no schedules.
 */
export async function readCompiledAgent(
  candidate: EveProjectBuildCandidate,
): Promise<EveCompiledAgent> {
  const eveVersion = candidate.eveVersion;
  function refuse(reason: string): never {
    throw new EveCompiledAgentError(reason, eveVersion);
  }
  const record = (value: unknown, reason: string): Record<string, unknown> =>
    isRecord(value) ? value : refuse(reason);
  const entryShape = "Eden does not know the shape of the compiled agent entry.";
  const summaryShape = "Eden does not know the shape of Eve's build summary.";
  // Eden reads compiled output only as data, bounded so a corrupt or hostile
  // build cannot make it parse without end. Generated metadata such as tool
  // descriptions can take a real build past the bound; it then fails instead
  // of deploying.
  const refuseTooLarge = (what: string): never => {
    throw new EveCompiledAgentError(
      `${what} is larger than the 8 MiB Eden reads.`,
      eveVersion,
      `Eden reads at most 8 MiB of each compiled file and oversized builds now fail. Reduce generated metadata such as tool descriptions and rebuild, then rerun the same command; see docs/troubleshooting.md.`,
    );
  };
  const generated = async (path: string, reason: string, what: string): Promise<unknown> => {
    let size: number;
    try {
      size = (await stat(path)).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new EveCompiledAgentError(reason, eveVersion);
    }
    if (size > MAX_COMPILED_BYTES) refuseTooLarge(what);
    try {
      return JSON.parse(await readFile(path, "utf8")) as unknown;
    } catch {
      throw new EveCompiledAgentError(reason, eveVersion);
    }
  };

  const manifest = await generated(
    join(candidate.snapshotRoot, EVE_COMPILED_MANIFEST_PATH),
    "Eden cannot read the compiled manifest.",
    "The compiled manifest",
  ) as Record<string, unknown> | undefined;
  const optional = (value: unknown): Record<string, unknown> => isRecord(value) ? value : {};
  if (manifest !== undefined) {
    const unreadable = "Eden cannot read the compiled manifest.";
    // Eve writes one or the other, never both; a stale manifest must not win.
    if (await stat(join(candidate.snapshotRoot, EVE_COMPILED_ENTRY_PATH)).then(() => true, () => false)) {
      refuse("Eden found both a compiled manifest and an agent entry.");
    }
    const config = record(record(manifest, unreadable).config, unreadable);
    // A present but malformed experimental.workflow.world is a shape Eden
    // does not know; it must not read as the local World. Keys Eve omits stay
    // absent; a present value of the wrong type is malformed.
    const experimental = config.experimental === undefined
      ? undefined
      : record(config.experimental, unreadable);
    const workflow = experimental?.workflow === undefined
      ? undefined
      : record(experimental?.workflow, unreadable);
    const world = workflow?.world;
    if (world !== undefined && typeof world !== "string") refuse(unreadable);
    return {
      world: typeof world === "string" ? world : undefined,
      gatewaySource: gatewaySource(optional(config.model).routing, sourcePath(config.source, "agent/agent.ts")),
      schedules: (Array.isArray(manifest.schedules) ? manifest.schedules : refuse(unreadable)).flatMap((schedule) =>
        compiledSchedule(schedule) ?? refuse(unreadable)),
    };
  }

  let entry: string;
  const entryPath = join(candidate.snapshotRoot, EVE_COMPILED_ENTRY_PATH);
  let entrySize: number;
  try {
    entrySize = (await stat(entryPath)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      refuse("Eden found neither a compiled manifest nor a compiled agent entry.");
    }
    throw new EveCompiledAgentError("Eden cannot read the compiled agent entry.", eveVersion);
  }
  if (entrySize > MAX_COMPILED_BYTES) {
    refuseTooLarge("The compiled agent entry");
  }
  try {
    entry = await readFile(entryPath, "utf8");
  } catch {
    throw new EveCompiledAgentError("Eden cannot read the compiled agent entry.", eveVersion);
  }
  const data = compiledEntryData(entry);
  if (data === undefined) refuse("Eden cannot read a JSON literal in the compiled agent entry.");
  if (data.kind === "format") refuse(`Eden does not know compiled bundle format ${data.version}.`);
  const value = record(data.value, entryShape);
  const world = record(value.hostMetadata, entryShape).workflowWorld;
  if (world !== undefined && typeof world !== "string") refuse(entryShape);

  const summary = await generated(
    join(candidate.snapshotRoot, EVE_BUILD_SUMMARY_PATH),
    "Eden cannot read the build summary with the schedules.",
    "Eve's build summary",
  );
  if (summary === undefined) refuse("Eden found no build summary with the schedules.");
  const rows = record(summary, summaryShape);
  if (rows.kind !== "vercel-eve-agent-summary" || rows.schemaVersion !== 5 || !Array.isArray(rows.schedules)) {
    refuse(summaryShape);
  }
  const schedules = rows.schedules.map((row) => record(row, summaryShape));
  const noCron = "Eden cannot read the cron of a schedule in Eve's build summary.";
  let gateway: string | undefined;
  if (data.format === "2") {
    const slots = record(record(value.nodeSlots, entryShape).__root__, entryShape);
    // The summary names a module schedule by its file name, so match on names.
    for (const name of Object.keys(record(slots.schedules, entryShape))) {
      if (!schedules.some((row) => row.name === name)) refuse(noCron);
    }
    // Format 2 records no routing. A plain config is in the data, where a model
    // that is a string or absent means the gateway. A config with code is not;
    // only the summary's "gateway/" id then proves the gateway.
    const id = typeof slots.configSourceId === "string" ? slots.configSourceId : "agent.ts";
    const config = record(value.staticResources, entryShape)[id];
    const model = record(rows.agent, summaryShape).modelId;
    const routed = isRecord(config)
      ? config.model === undefined || typeof config.model === "string"
      : typeof model === "string" && model.startsWith("gateway/");
    gateway = routed ? id.replace(/^eve:[a-z-]+:/u, "") : undefined;
  } else {
    const root = record(record(value.nodes, entryShape).__root__, entryShape);
    const config = record(root.config, entryShape);
    for (const resource of Array.isArray(root.resources) ? root.resources : refuse(entryShape)) {
      if (record(resource, entryShape).kind !== "schedule") continue;
      const path = record(record(resource, entryShape).source, entryShape).logicalPath;
      if (typeof path !== "string" || !schedules.some((row) => row.logicalPath === path)) refuse(noCron);
    }
    gateway = gatewaySource(config.modelRouting, sourcePath(config.source, "agent.ts"));
  }
  return {
    world: typeof world === "string" ? world : undefined,
    gatewaySource: gateway,
    schedules: schedules.flatMap((row) => compiledSchedule(row) ?? refuse("Eden cannot read a schedule's cron or time zone in Eve's build summary.")),
  };
}

function eveAbove(
  later: readonly [number, number, number, string?],
  earlier: readonly [number, number, number, string?],
): boolean {
  for (const index of [0, 1, 2] as const) {
    if (later[index] !== earlier[index]) return later[index] > earlier[index];
  }
  return earlier[3] !== undefined && later[3] === undefined;
}

/**
 * One warning for an Eve newer than the newest one the gate tests: Eden
 * could read the build, but no compatibility fixture builds that Eve. It
 * is pushed before the pairing, target and runtime checks, so it must not
 * claim they ran.
 */
export function untestedEveVersionWarning(version: string): EvePreflightWarning | undefined {
  const found = parseEveRelease(version);
  const tested = parseEveRelease(EVE_LATEST_TESTED_VERSION);
  if (found === null || tested === null || !eveAbove(found, tested)) return undefined;
  return {
    id: "EVE_VERSION_UNTESTED",
    message:
      `Eve ${version} is newer than Eve ${EVE_LATEST_TESTED_VERSION}, the newest version Eden has tested. Eden could read the build, but it has no compatibility fixture for this Eve.`,
    remediation:
      `Pin Eve to ${EVE_LATEST_TESTED_VERSION} to stay on a tested version; see docs/eve-compatibility.md.`,
  };
}

export const EVE_VERSION_CHANGE_WARNING = "EVE_VERSION_CHANGE_ENDS_SESSIONS";

/** Nothing to say on a first deploy, the same Eve, or deployment routing, where Eve compares no versions. */
export function eveVersionChangeWarning(
  from: string | undefined, to: string, variableNames: readonly string[], openConversations?: number,
): EvePreflightWarning | undefined {
  if (from === undefined || from === to || variableNames.includes("WORKFLOW_POSTGRES_DEPLOYMENT_ID")) return undefined;
  const who = openConversations === undefined ? "Open conversations"
    : openConversations === 1 ? "1 open conversation" : `${openConversations} open conversations`;
  return {
    id: EVE_VERSION_CHANGE_WARNING,
    message: `This update changes Eve from ${from} to ${to}. ${who} will not take new messages after it; history and files stay.`,
    remediation: `Deploy when it suits your users, or keep the project on Eve ${from}.`,
  };
}

/**
 * Mirrors Eve's own `assertWorkflowWorldCompatibility`
 * (dist/src/internal/workflow/world-compatibility.js): Eve derives the
 * expected Workflow line from its installed manifest's `@workflow/core`
 * dependency, reads the selected World's manifest for a `@workflow/core` or
 * `@workflow/world` dependency, and fails only on a definite line mismatch —
 * different major, or both prerelease tags present and different.
 */
function parseWorkflowVersionLine(
  range: string,
): { readonly major: number; readonly prereleaseTag?: string } | undefined {
  const match =
    /(\d+)\.(?:\d+|x|\*)(?:\.(?:\d+|x|\*))?(?:-([0-9A-Za-z.-]+))?/u.exec(
      range.trim(),
    );
  if (match === null) return undefined;
  const major = Number(match[1]);
  if (!Number.isInteger(major)) return undefined;
  return {
    major,
    ...(match[2] === undefined
      ? {}
      : { prereleaseTag: match[2].split(".")[0] }),
  };
}

export async function readInstalledManifest(
  snapshotRoot: string,
  packageName: string,
): Promise<
  | {
    readonly version?: string;
    readonly eden?: { readonly capabilities?: { readonly deploymentAffinity?: boolean; readonly worldRpcAuth?: boolean; readonly atomicStartHook?: boolean } };
    readonly devDependencies?: Readonly<Record<string, string>>;
    readonly dependencies?: Readonly<Record<string, string>>;
    readonly peerDependencies?: Readonly<Record<string, string>>;
  }
  | undefined
> {
  try {
    return JSON.parse(
      await readFile(
        join(snapshotRoot, "node_modules", packageName, "package.json"),
        "utf8",
      ),
    ) as {
      readonly version?: string;
      readonly eden?: { readonly capabilities?: { readonly deploymentAffinity?: boolean; readonly worldRpcAuth?: boolean; readonly atomicStartHook?: boolean } };
      readonly devDependencies?: Readonly<Record<string, string>>;
      readonly dependencies?: Readonly<Record<string, string>>;
      readonly peerDependencies?: Readonly<Record<string, string>>;
    };
  } catch {
    return undefined;
  }
}

/**
 * Eve `1.0.0-rc.6` and later refuse to start a session unless the World
 * admits start Hooks atomically; earlier prereleases of 1.0.0 do not ask.
 */
function eveRequiresAtomicStartHook(version: unknown): boolean {
  const release = parseEveRelease(version);
  if (release === null) return false;
  const [major, minor, patch, prerelease] = release;
  if (major !== 1 || minor !== 0 || patch !== 0) return major >= 1;
  if (prerelease === undefined) return true;
  const rc = /^rc\.(\d+)$/u.exec(prerelease);
  return rc !== null && Number(rc[1]) >= 6;
}

/**
 * The Cloudflare World declares the capability in its manifest. The Postgres
 * World needs 5.1.1 or later, as Eve's own error says: 5.1.0 admits
 * `start({ hook })`, but Eve passes `experimental_hook`. An unreadable
 * version is left to Eve, the runtime authority.
 */
function worldAdmitsAtomicStartHook(
  world: string,
  manifest: { readonly version?: string; readonly eden?: { readonly capabilities?: { readonly atomicStartHook?: boolean } } },
): boolean {
  if (world === "@moinulmoin/eden-world-cloudflare") {
    return manifest.eden?.capabilities?.atomicStartHook === true;
  }
  const match = typeof manifest.version === "string"
    ? /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/u.exec(manifest.version)
    : null;
  if (match === null) return true;
  const order = Number(match[1]) - 5 || Number(match[2]) - 1 || Number(match[3]) - 1;
  return order > 0 || (order === 0 && match[4] === undefined);
}

/**
 * Postgres World releases that need a newer Eve than their Workflow line
 * suggests: a World release, the first Eve that runs it, and the last World
 * for the Eve before that. World 5.7.0 declares Workflow spec 11; Eve 1.14.0
 * to 1.16.0 run spec 6 through 10 and stop at start with Eve's own error.
 * Neither package declares the spec, so the pairs are listed here.
 */
const POSTGRES_WORLD_FIRST_EVE: ReadonlyArray<readonly [world: string, eve: string, earlierWorld: string]> = [
  ["5.7.0", "1.17.0", "5.6.3"],
];

/** Release order on major, minor and patch; a prerelease counts as its release. */
function releaseAtLeast(version: unknown, floor: string): boolean | undefined {
  const found = parseEveRelease(version);
  const minimum = parseEveRelease(floor);
  if (found === null || minimum === null) return undefined;
  for (const index of [0, 1, 2] as const) {
    if (found[index] !== minimum[index]) return found[index] > minimum[index];
  }
  return true;
}

/**
 * Fails deploy/preflight when a known durable World would trip Eve's runtime
 * World-compatibility rejection. Unreadable manifests
 * mirror Eve's own behavior (skip); Eve is the runtime authority.
 */
export async function checkEveWorldPairing(
  candidate: EveProjectBuildCandidate,
  world: string | undefined,
): Promise<EvePreflightCheck | undefined> {
  if (world !== "@workflow/world-postgres" &&
      world !== "@moinulmoin/eden-world-cloudflare") return undefined;
  const eveManifest = await readInstalledManifest(
    candidate.snapshotRoot,
    "eve",
  );
  const worldManifest = await readInstalledManifest(
    candidate.snapshotRoot,
    world,
  );
  if (
    world === "@moinulmoin/eden-world-cloudflare" &&
    worldManifest?.eden?.capabilities?.worldRpcAuth !== true
  ) {
    return check(
      "EVE_WORLD_PAIRING",
      "failed",
      "The installed Cloudflare World lets the agent's sandbox read and change every session's workflow state.",
      "Install @moinulmoin/eden-world-cloudflare@0.11.2 or later; see docs/troubleshooting.md.",
    );
  }
  if (
    worldManifest !== undefined &&
    eveRequiresAtomicStartHook(eveManifest?.version) &&
    !worldAdmitsAtomicStartHook(world, worldManifest)
  ) {
    const minimum = world === "@workflow/world-postgres" ? "5.1.1" : "0.11.2";
    return check(
      "EVE_WORLD_PAIRING",
      "failed",
      `Eve ${eveManifest?.version} needs a World with atomic start hooks, and the installed ${world} ${worldManifest.version ?? "(unknown version)"} does not have them; every new session would fail with HTTP 500.`,
      `Install ${world}@${minimum} or later; see docs/troubleshooting.md.`,
    );
  }
  if (world === "@workflow/world-postgres") {
    const foundWorld = worldManifest?.version;
    const foundEve = eveManifest?.version;
    if (foundWorld !== undefined && foundEve !== undefined) {
      for (const [worldFloor, eveFloor, earlierWorld] of POSTGRES_WORLD_FIRST_EVE) {
        if (releaseAtLeast(foundWorld, worldFloor) !== true ||
            releaseAtLeast(foundEve, eveFloor) !== false) continue;
        return check(
          "EVE_WORLD_PAIRING",
          "failed",
          `The installed ${world} ${foundWorld} needs Eve ${eveFloor} or later; Eve ${foundEve} does not run the Workflow spec this World declares, so every start fails with Eve's own error.`,
          `Install ${world}@${earlierWorld}, or upgrade Eve to ${eveFloor} or later; see docs/troubleshooting.md.`,
        );
      }
    }
  }
  const expectedRange = eveManifest === undefined
    ? undefined
    : [
      eveManifest.devDependencies,
      eveManifest.dependencies,
      eveManifest.peerDependencies,
    ]
      .map((deps) => deps?.["@workflow/core"])
      .find((value): value is string =>
        typeof value === "string" && value.trim().length > 0
      );
  if (expectedRange === undefined) return undefined;
  const declared = worldManifest === undefined
    ? undefined
    : ["@workflow/core", "@workflow/world"]
      .map(
        (name) => ({
          packageName: name,
          range: worldManifest.dependencies?.[name] ??
            worldManifest.peerDependencies?.[name],
        }),
      )
      .find(
        (entry): entry is { packageName: string; range: string } =>
          typeof entry.range === "string" && entry.range.trim().length > 0,
      );
  if (declared === undefined) return undefined;
  const declaredLine = parseWorkflowVersionLine(declared.range);
  const expectedLine = parseWorkflowVersionLine(expectedRange);
  if (declaredLine === undefined || expectedLine === undefined) {
    return undefined;
  }
  const mismatch = declaredLine.major !== expectedLine.major ||
    (declaredLine.prereleaseTag !== undefined &&
      expectedLine.prereleaseTag !== undefined &&
      declaredLine.prereleaseTag !== expectedLine.prereleaseTag);
  if (mismatch) {
    return check(
      "EVE_WORLD_PAIRING",
      "failed",
      `The installed ${world} targets ${declared.packageName} ${declared.range}, but the project's Eve bundles @workflow/core ${expectedRange}; Eve rejects this World at runtime.`,
      `Install the ${world} release whose ${declared.packageName} dependency matches the Eve-bundled @workflow/core ${expectedRange} line; see docs/deploy.md.`,
    );
  }
  return check(
    "EVE_WORLD_PAIRING",
    "passed",
    `The installed ${world} ${declared.packageName} dependency ${declared.range} pairs with the Eve-bundled @workflow/core ${expectedRange}.`,
  );
}

/**
 * Returns a generic reason when the URL targets a transaction-mode pooler.
 * Never returns URL content; only a safe classification of the host/port.
 */
function pooledPostgresReason(
  connectionString: string | undefined,
): string | undefined {
  if (connectionString === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    return undefined;
  }
  if (url.hostname.includes("-pooler")) {
    return "a transaction-mode pooler host";
  }
  if (url.port === "6543") {
    return "a transaction-mode pooler port";
  }
  return undefined;
}

async function collectEveRuntimeInputWarnings(
  runtimeConfig: EveRuntimeConfig | undefined,
): Promise<EvePreflightWarning[]> {
  const warnings: EvePreflightWarning[] = [];
  if (runtimeConfig !== undefined) {
    const pooledReason = runtimeConfig.withProtectedValues((values) =>
      pooledPostgresReason(
        values.WORKFLOW_POSTGRES_URL ?? values.DATABASE_URL,
      )
    );
    if (pooledReason !== undefined) {
      warnings.push({
        id: "EVE_WORLD_POSTGRES_POOLED",
        message:
          `The configured Postgres connection uses ${pooledReason}; transaction-mode poolers accept LISTEN but never deliver notifications, so live session streaming hangs.`,
        remediation:
          "Use the direct, unpooled Postgres URL for WORKFLOW_POSTGRES_URL (on Neon, the unpooled host without -pooler); see docs/deploy.md#durable-state-postgres-world.",
      });
    }
  }
  return warnings;
}

export function runtimeConfigExclusion(
  config: EveRuntimeConfig | undefined,
): EveRuntimeConfigExclusion | undefined {
  if (config === undefined) return undefined;
  return {
    envFilePath: config.inputPath,
    envFileIdentity: config.inputFileIdentity,
    inputIdentity: config.seam.inputIdentity,
    readInputIdentity: () => config.readInputIdentity(),
    variableNames: config.seam.variableNames,
    redactionRegistered: true,
  };
}

export function candidateMetadata(
  candidate: EveProjectBuildCandidate,
  imageDigest: string | undefined,
): EvePreflightCandidate {
  return {
    generationId: candidate.generationId,
    sourceDigest: candidate.sourceDigest,
    outputDigest: candidate.generatedOutput.outputDigest,
    ...(imageDigest === undefined ? {} : { imageDigest }),
  };
}

async function defaultRuntimeRunner(
  request: EvePreflightRuntimeRunnerRequest,
): Promise<EvePreflightRuntimeEvidence> {
  let result: Awaited<ReturnType<typeof buildEveRuntimeImage>>;
  try {
    const imageRequest: EveRuntimeImageRequest = {
      candidate: request.candidate,
      nodeImage: request.nodeImage,
      hostRequirements: request.hostRequirements,
      ...(request.publicOrigin === undefined
        ? {}
        : { publicOrigin: request.publicOrigin }),
      ...(request.runtimeInjection === undefined
        ? {}
        : { runtimeInjection: request.runtimeInjection }),
      ...(request.workflowWorld === undefined
        ? {}
        : { workflowWorld: request.workflowWorld }),
      retainImage: request.retainImage ?? false,
    };
    result = await buildEveRuntimeImage(imageRequest);
  } catch {
    return {
      ok: false,
      checks: [
        check(
          "VAL-BUILD-005",
          "failed",
          "The Linux/amd64 Eve runtime image runner failed before returning a verified result.",
          "Retry with the pinned Docker/OrbStack runtime and inspect only the owned candidate identities.",
        ),
      ],
      cleanup: {
        bootContainerId: null,
        bootContainerRemoved: false,
        imageIdentity: "indeterminate",
        imageRetained: false,
        verified: false,
      },
    };
  }
  return {
    ok: result.deployable,
    checks: result.checks.map((value) =>
      check(
        value.id,
        value.status === "pass" ? "passed" : "failed",
        value.reason,
        value.remediation ?? undefined,
      )
    ),
    ...(result.image?.imageDigest === undefined
      ? {}
      : { imageDigest: result.image.imageDigest }),
    ...(result.image?.imageReference === undefined
      ? {}
      : { imageReference: result.image.imageReference }),
    cleanup: result.cleanup,
  };
}

export async function checkEveCandidateInputs(
  request: EveCliExecutionRequest,
  options: EvePreflightOptions,
) {
  let runtimeConfig: EveRuntimeConfig | undefined;
  let envFileRead = true;
  const warnings: EvePreflightWarning[] = [];
  const checks: EvePreflightCheck[] = [];
  if (request.envFile !== undefined) {
    eveProgress(options, "validating environment file");
  }
  try {
    if (request.envFile === undefined) {
      checks.push(
        check(
          "VAL-SEC-001",
          "skipped",
          "No explicit --env-file was supplied; no implicit project environment source was read.",
        ),
        check(
          "VAL-SEC-002",
          "skipped",
          "No explicit runtime names were supplied; reserved host-name validation was not needed.",
        ),
      );
    } else if (options.runtimeConfigLoader === undefined) {
      checks.push(
        check(
          "VAL-SEC-001",
          "blocked",
          "The explicit environment path was received, but no deployment-safety runtime-config loader was configured.",
          "Pass the opaque --env-file path to the deployment-safety runtime-config seam; the control plane never parses its contents.",
        ),
      );
    } else {
      runtimeConfig = await options.runtimeConfigLoader(
        request.envFile,
        request.cwd,
      );
      checks.push(
        check(
          "VAL-SEC-001",
          "passed",
          "The explicit environment file passed the deployment-safety opaque UTF-8 KEY=VALUE grammar.",
        ),
        check(
          "VAL-SEC-002",
          "passed",
          "The explicit environment file contains no reserved Eve host-variable collision.",
        ),
      );
      warnings.push(
        ...(await collectEveRuntimeInputWarnings(runtimeConfig)),
      );
    }
  } catch (error: unknown) {
    envFileRead = false;
    checks.push(
      error instanceof EveRuntimeConfigError
        ? check(
          "VAL-SEC-001",
          "failed",
          `${error.code}: ${error.message}`,
          error.remediation,
        )
        : check(
          "VAL-SEC-001",
          "failed",
          "The explicit environment file could not be validated safely.",
          "Fix the explicit environment file through the documented opaque grammar, then retry.",
        ),
      blockedAfterFailure(
        "VAL-SEC-002",
        "Reserved-name validation was blocked because explicit environment validation failed.",
      ),
    );
  }

  // Everything Eden can know without building is reported in this one run.
  const sandboxProvider = await checkEveSandboxProvider(request.projectRoot, options.allowDockerSandbox);
  for (const failure of [await checkEveVersion(request.projectRoot), sandboxProvider]) {
    if (failure !== undefined) {
      checks.push(check(
        failure.code,
        "failed",
        failure.message,
        failure.remediation,
      ));
    }
  }
  return { runtimeConfig, checks, warnings, envFileRead, sandboxRefused: sandboxProvider !== undefined };
}

export async function buildEveCandidate(
  request: EveCliExecutionRequest,
  options: EvePreflightOptions,
  generationsRoot: string,
  runtimeConfig: EveRuntimeConfig | undefined,
  checks: EvePreflightCheck[],
) {
  eveProgress(
    options,
    "packaging project — snapshot, frozen install, eve build",
  );

  const nodeImage = options.nodeImage ?? DEFAULT_EVE_NODE_IMAGE;
  const artifactRoot = join(
    generationsRoot,
    options.generationId ?? `preflight-${randomUUID()}`,
  );
  let packaging: EveProjectPackagingResult;
  const builder = options.builder ??
    createDockerEveProjectBuilder({ nodeImage });
  try {
    // One plain directory name that can also be part of an image repository
    // name: anything else would put the record where destroy does not look.
    if (options.generationId !== undefined && !/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u.test(options.generationId)) {
      throw new Error("The generation id must be a single plain directory name.");
    }
    const baseSnapshotOptions = {
      projectRoot: request.projectRoot,
      ...(options.allowDockerSandbox === true ? { allowDockerSandbox: true } : {}),
      artifactRoot,
      builder,
      nodeImage,
    } satisfies Parameters<typeof buildEveProjectSnapshot>[0];
    const runtimeExclusion = runtimeConfigExclusion(runtimeConfig);
    const credentialFiles = options.credentialFiles ?? [];
    const exclusion = credentialFiles.length === 0
      ? runtimeExclusion
      : { ...runtimeExclusion, credentialFiles };
    packaging = exclusion === undefined
      ? await buildEveProjectSnapshot(baseSnapshotOptions)
      : await buildEveProjectSnapshot({
        ...baseSnapshotOptions,
        runtimeConfig: exclusion,
      });
  } catch {
    packaging = {
      schemaVersion: 1,
      worker: "eve-packaging-worker",
      operation: "local-package",
      status: "blocked",
      returnCode: "ROOT_INVALID",
      deployable: false,
      project: null,
      candidate: null,
      snapshot: null,
      toolchain: null,
      image: null,
      secrets: {
        runtimeVariableNames: [],
        valuesRecorded: false,
        excludedFromSnapshot: true,
        excludedFromBuildEnvironment: true,
        excludedFromDockerContext: true,
        excludedFromImage: true,
        excludedFromHistory: true,
        excludedFromManifestsAndLogs: true,
        redactionRegisteredBeforeChildren: false,
      },
      checks: [],
      candidateImageId: null,
      candidateImageRetainedLocally: false,
      writtenPaths: [],
      error: null,
    };
  }
  checks.push(...packaging.checks.map(mapPackagingCheck));
  const discardPackagingImage = async (): Promise<void> => {
    if (
      packaging.candidateImageId === null ||
      builder.discard === undefined
    ) {
      return;
    }
    const result = {
      imageId: packaging.candidateImageId,
      ...(packaging.image?.imageReference === null ||
        packaging.image?.imageReference === undefined
        ? {}
        : { imageReference: packaging.image.imageReference }),
      ...(packaging.image?.imageDigest === null ||
        packaging.image?.imageDigest === undefined
        ? {}
        : { imageDigest: packaging.image.imageDigest }),
      imagePlatform: "linux/amd64" as const,
    };
    try {
      await builder.discard(result);
    } catch {
      checks.push(
        check(
          "VAL-CROSS-004",
          "failed",
          "The intermediate local Eve image could not be removed with exact identity proof.",
          "Inspect only the recorded candidate image identity; do not run broad Docker cleanup.",
        ),
      );
    }
  };
  return { packaging, discardPackagingImage, nodeImage };
}

export async function verifyEveCandidateRuntime(
  request: EveCliExecutionRequest,
  options: EvePreflightOptions,
  input: {
    readonly candidate: EveProjectBuildCandidate;
    readonly nodeImage: EveNodeImage;
    readonly runtimeConfig: EveRuntimeConfig | undefined;
    readonly workflowWorld: string | undefined;
    readonly publicOrigin: string | undefined;
  },
  checks: EvePreflightCheck[],
): Promise<EvePreflightRuntimeEvidence | undefined> {
  const { candidate, nodeImage, runtimeConfig, workflowWorld, publicOrigin } = input;
  let hostRequirements: EveHostRequirements | undefined;
  let hostRequirementsValid = false;
  try {
    if (options.hostRequirements !== undefined) {
      hostRequirements = typeof options.hostRequirements === "function"
        ? await options.hostRequirements(candidate)
        : options.hostRequirements;
    }
  } catch {
    checks.push(
      check(
        "VAL-BUILD-007",
        "failed",
        "The Eve host-capability adapter failed without a verified result.",
        "Return an explicit provider-neutral Linux/amd64, World, sandbox, process, network, and disposable-storage result.",
      ),
    );
  }
  if (hostRequirements === undefined) {
    checks.push(
      check(
        "VAL-BUILD-007",
        "blocked",
        "Eve host capabilities were not proven for this preflight invocation.",
        "Provide an explicit host-capability result; unknown World, sandbox, architecture, device, kernel, network, or durable-storage requirements fail closed.",
      ),
    );
  } else {
    try {
      validateEveHostRequirements(hostRequirements);
      hostRequirementsValid = true;
    } catch (error: unknown) {
      checks.push(
        check(
          "VAL-BUILD-007",
          "failed",
          error instanceof Error
            ? error.message
            : "The Eve host-capability result was not supported by the hosting contract.",
          "Use only the documented Linux/amd64, disposable-process, outbound-network, sandbox, World, and non-durable-storage capabilities.",
        ),
      );
      hostRequirements = undefined;
    }
  }

  let runtimeEvidence: EvePreflightRuntimeEvidence | undefined;
  let runtimeInjection: EveRuntimeInjection | undefined;
  if (hostRequirements !== undefined && hostRequirementsValid) {
    eveProgress(
      options,
      "building linux/amd64 runtime image, booting eve, checking health",
    );
    try {
      if (runtimeConfig !== undefined) {
        runtimeInjection = await prepareEveRuntimeInjection(runtimeConfig, {
          mode: "preflight",
        });
      }
      const runtimeRunner = options.runtimeRunner ?? defaultRuntimeRunner;
      runtimeEvidence = await runtimeRunner({
        candidate,
        nodeImage,
        hostRequirements,
        ...(publicOrigin === undefined ? {} : { publicOrigin }),
        retainImage: request.command === "deploy",
        ...(runtimeInjection === undefined ? {} : { runtimeInjection }),
        ...(workflowWorld === undefined ? {} : { workflowWorld }),
      });
      checks.push(...runtimeEvidence.checks);
      const requiredRuntimeChecks = [
        "VAL-BUILD-005",
        "VAL-BUILD-006",
        "VAL-BUILD-007",
      ] as const;
      const runtimeProofComplete = requiredRuntimeChecks.every((id) =>
        runtimeEvidence?.checks.some((value) =>
          value.id === id && value.status === "passed"
        )
      );
      const runtimeImageIdentityValid =
        IMAGE_ID_PATTERN.test(runtimeEvidence.imageDigest ?? "");
      if (!runtimeProofComplete) {
        checks.push(
          check(
            "VAL-BUILD-005",
            "failed",
            "The runtime seam did not return complete proof of Linux/amd64 image construction, official Eve-start boot, and real health.",
            "Return passed VAL-BUILD-005, VAL-BUILD-006, and VAL-BUILD-007 checks from the disposable runtime runner.",
          ),
        );
      }
      if (!runtimeImageIdentityValid) {
        checks.push(
          check(
            "VAL-BUILD-005",
            "failed",
            "The runtime seam did not return an exact immutable Linux/amd64 image digest.",
            "Return the verified sha256 image identity from the disposable runtime runner.",
          ),
        );
      }
      if (!runtimeEvidence.ok && runtimeProofComplete) {
        checks.push(
          check(
            "VAL-BUILD-005",
            "failed",
            "The local Eve runtime runner did not prove a deployable Linux/amd64 candidate.",
            "Inspect the project-local Eve start supervisor, sandbox prewarm, Workflow World startup, and real health route.",
          ),
        );
      }
      if (
        !runtimeEvidence.cleanup.bootContainerRemoved ||
        (
          request.command === "preflight" &&
          runtimeEvidence.cleanup.imageRetained
        ) ||
        runtimeEvidence.cleanup.imageIdentity !== "exact" ||
        !runtimeEvidence.cleanup.verified
      ) {
        checks.push(
          check(
            "VAL-CROSS-004",
            "failed",
            "The disposable Eve runtime did not return verified exact cleanup evidence.",
            "Remove and verify only the task-owned runtime image and boot container before retrying; never use broad Docker cleanup.",
          ),
        );
      }
      await revalidateEveRuntimeCandidate(candidate);
      await revalidateEveProjectCandidateInputs(
        candidate,
        runtimeConfigExclusion(runtimeConfig),
      );
    } catch (error: unknown) {
      checks.push(
        check(
          error instanceof EveRuntimeConfigError
            ? "VAL-SEC-003"
            : error instanceof EvePackagingError && error.code === "SOURCE_RACE"
              ? "VAL-CROSS-004"
              : "VAL-BUILD-005",
          "failed",
          error instanceof Error
            ? error.message
            : "The local Linux/amd64 Eve runtime candidate failed without a safe diagnostic.",
          "Inspect the owned candidate and retry after fixing the project-local Eve start, sandbox, World, and health path.",
        ),
      );
    }
  } else {
    checks.push(
      blockedAfterFailure(
        "VAL-BUILD-005",
        "Image, Eve-start, and real health checks were blocked because host capability was not proven.",
      ),
    );
  }

  return runtimeEvidence;
}
