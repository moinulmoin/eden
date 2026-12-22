import { randomBytes } from "node:crypto";

import {
  type AwsApi, type AwsClock, type AwsData, AwsRequestFailure, awsClock, awsFailureShown, beforeDeadline, object, pages,
} from "./eve-aws-api.js";
import { isAwsAccessDenied } from "./eve-aws-api.js";
import { setTimeout as sleep } from "node:timers/promises";
import { awsFailure } from "./eve-aws-contract.js";
import {
  fetchAccessDetails, openLightsailSession, type EveLightsailAccessDeps, type EveLightsailSession,
} from "./eve-lightsail-access.js";
import {
  LS_AUTOSNAPSHOT_TIME_UTC, LS_BIRTH_TAG_KEY, LS_BLUEPRINT_ID, LS_BUNDLE_ID, LS_BUNDLE_PRICE_USD_MONTHLY, LS_PRICE_TEXT,
  lightsailArnInScope, lightsailNames, strictIpv4, type EveLightsailConfig,
} from "./eve-lightsail-contract.js";
import {
  acquireLightsailTargetLock, initialLightsailState, lightsailLayout, readLightsailTargetState, releaseLightsailTargetLock,
  writeLightsailTargetState, type EveLightsailTargetState,
} from "./eve-lightsail-state.js";
import { randomUUID } from "node:crypto";
import type { AwsSelector } from "./eve-aws-contract.js";
import { EveCliError, type EveCliDiagnostic } from "./eve.js";

// Create, find, connect to and destroy the one Lightsail server of a target. Facts pinned by the live test
// (reports/EDEN-131.md): create-to-running is about 33 seconds and sshd answers within about a minute; host keys
// are present from the first access-details reply; credentials are fresh per reply and last 13 minutes;
// PutInstancePublicPorts replaces the whole set and established sessions survive closing 22; any historical
// AutoSnapshot enablement blocks delete-instance without forceDeleteAddOns; automatic snapshots die with the
// instance; a manual snapshot outlives it and keeps billing at $0.05/GB-month. Every lost write reply is settled
// from live state; nothing is ever created twice and nothing is deleted by name or tag alone.

export interface EveLightsailHandle {
  readonly instanceName: string;
  readonly publicIp: string;
  // May be called back-to-back, several times per command (a reboot mid-operation means reconnecting the moment
  // sshd answers again). Each call is the full cycle: fresh access credentials, open 22 for the caller's current
  // IPv4 /32 only with stale rules repaired, establish and verify the session, close 22 with read-back proof.
  connect(): Promise<EveLightsailSession>;
}

export interface EveLightsailDeps extends EveLightsailAccessDeps {
  readonly api?: AwsApi;
  /** Discovers the caller's own public IPv4. The default reads checkip.amazonaws.com. */
  readonly discoverCallerIpv4?: () => Promise<string>;
  readonly fetch?: typeof fetch;
}

export interface EveLightsailEnsureResult {
  readonly handle: EveLightsailHandle;
  readonly created: boolean;
  /** Shown before anything is created: the monthly price of what deploy is about to write. */
  readonly price: { readonly text: string; readonly bundleUsdMonthly: number };
}

export interface EveLightsailDestroyResult {
  readonly status: "destroyed" | "absent";
  /** Manual snapshots that survive the server and keep billing at $0.05/GB-month. Never deleted here. */
  readonly retainedSnapshots: readonly { readonly name: string; readonly sizeInGb: number; readonly fromInstanceArn?: string }[];
  readonly warnings: readonly string[];
}

const RUNNING_BUDGET_MS = 300_000;
const DELETE_BUDGET_MS = 300_000;
const CREATE_SETTLE_MS = 90_000;
const FIREWALL_BUDGET_MS = 60_000;

function tagsOf(instance: AwsData): Readonly<Record<string, string>> {
  const tags: Record<string, string> = {};
  if (!Array.isArray(instance.tags)) return tags;
  for (const tag of instance.tags) {
    const row = object(tag);
    if (typeof row?.key === "string" && typeof row.value === "string") tags[row.key] = row.value;
  }
  return tags;
}


function lsOwnershipField(message: string, field: { readonly name: string; readonly value: unknown }): never {
  const printed = field.value === undefined ? "absent" : JSON.stringify(field.value)?.slice(0, 200) ?? "unprintable";
  throw awsFailure("EVE_LS_OWNERSHIP_UNPROVEN", message, [
    { code: "AWS-OWNERSHIP", source: "aws", message: `Rejected ${field.name}: ${printed}` },
  ]);
}

function lsOwnership(message: string): never {
  throw awsFailure("EVE_LS_OWNERSHIP_UNPROVEN", message);
}

function notFound(error: unknown): boolean {
  return error instanceof AwsRequestFailure && error.response.kind === "service-error" && error.response.code === "NotFoundException";
}

function alreadyExists(error: unknown): boolean {
  return error instanceof AwsRequestFailure && error.response.kind === "service-error" && error.response.code === "AlreadyExistsException";
}

// A write whose reply never arrived: the service may or may not have it. Everything else is a definitive answer.
function lostWrite(error: unknown): boolean {
  return error instanceof AwsRequestFailure && error.response.kind === "unknown";
}

// The classifier every AWS failure crosses: a lost reply (unknown outcome) and the absence/occupancy answers
// callers settle are re-raised raw so the settlement logic recognizes them; access denied names the exact action
// and the policy; a permanent refusal is reported as answered, never confused with a lost reply; a read that never
// confirmed surfaces as an ownership failure.
function lsClassify(error: unknown, action: string): never {
  if (error instanceof EveCliError) {
    // Shared eve-aws-api helpers (ownership, pages) throw the Fargate family code; the Lightsail slice's stable
    // ownership code carries the same meaning with this target's remediation.
    if (error.code === "EVE_AWS_OWNERSHIP_UNPROVEN") {
      throw awsFailure("EVE_LS_OWNERSHIP_UNPROVEN", error.message, error.diagnostics);
    }
    throw error;
  }
  if (error instanceof AwsRequestFailure) {
    if (error.response.kind === "unknown") throw error;
    if (error.response.kind === "service-error" &&
        (error.response.code === "NotFoundException" || error.response.code === "AlreadyExistsException")) throw error;
    const diagnostics: EveCliDiagnostic[] = [{ code: "AWS-REQUEST-FAILED", source: "aws", message: `lightsail:${action}: ${awsFailureShown(error.kind)}` }];
    if (isAwsAccessDenied(error.response)) {
      throw awsFailure("EVE_LS_ACCESS_DENIED", `AWS denied the lightsail:${action} action in the selected account and region.`, diagnostics);
    }
    if (error.response.kind === "service-error" && error.response.fault === "client" && error.response.retryable !== true) {
      throw awsFailure("EVE_LS_REFUSED", `AWS permanently refused the lightsail:${action} action (${error.response.code}).`,
        [...diagnostics, { code: "AWS-REFUSAL", source: "aws", message: `${error.response.code} HTTP ${error.response.httpStatus}` }]);
    }
    throw awsFailure("EVE_LS_OWNERSHIP_UNPROVEN", `The lightsail:${action} call did not reach a confirmed answer.`, diagnostics);
  }
  throw error;
}

// Transient reads retry twice, 250 ms apart; writes never retry. An access denial is definitive and names the
// exact action; the shared eve-aws-api wrapper is not used because it would map denials to the Fargate target's
// failure code.
function withLsReadRetry(api: AwsApi, attempts = 3): AwsApi {
  const read = async (action: string, input: Readonly<AwsData>) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await api.read(action, input);
      } catch (error: unknown) {
        if (!(error instanceof AwsRequestFailure)) throw error;
        error.action ??= action;
        if (isAwsAccessDenied(error.response)) {
          throw awsFailure("EVE_LS_ACCESS_DENIED", `AWS denied the lightsail:${action} action in the selected account and region.`,
            [{ code: "AWS-ACCESS-DENIED", source: "aws", message: `lightsail:${action}: ${awsFailureShown(error.kind)}` }]);
        }
        if (!error.kind.transient || attempt >= attempts) throw error;
        await sleep(250);
      }
    }
  };
  return { assertScope: () => api.assertScope(), read, write: (action, input) => api.write(action, input) };
}

async function lsWrite<T>(action: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error: unknown) {
    lsClassify(error, action);
  }
}

async function lsRead<T>(action: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error: unknown) {
    lsClassify(error, action);
  }
}

async function readInstance(api: AwsApi, name: string): Promise<AwsData | undefined> {
  try {
    const instance = object((await lsRead("GetInstance", () => api.read("GetInstance", { instanceName: name }))).instance);
    if (instance === undefined) lsOwnership("AWS returned an instance read without the instance.");
    return instance;
  } catch (error: unknown) {
    if (notFound(error)) return undefined;
    throw error;
  }
}

async function readStaticIp(api: AwsApi, name: string): Promise<AwsData | undefined> {
  try {
    const ip = object((await lsRead("GetStaticIp", () => api.read("GetStaticIp", { staticIpName: name }))).staticIp);
    if (ip === undefined) lsOwnership("AWS returned a static IP read without the static IP.");
    return ip;
  } catch (error: unknown) {
    if (notFound(error)) return undefined;
    throw error;
  }
}

// The instance is verified when the unique name lines up with a pinned in-scope ARN; before the ARN is pinned, the
// unique random name plus the birth tag is the birth identity. Afterwards the ARN alone is the identity.
function verifyInstance(instance: AwsData, state: EveLightsailTargetState, config: EveLightsailConfig): string {
  if (instance.name !== state.instanceName) lsOwnership("AWS returned an instance whose name is not the recorded one.");
  const arn = instance.arn;
  if (!lightsailArnInScope(arn, config, "Instance")) {
    lsOwnershipField("The instance ARN is absent or outside the pinned account and region.", { name: "arn", value: arn });
  }
  if (state.instanceArn !== null) {
    if (state.instanceArn !== arn) {
      lsOwnershipField("The instance carrying the recorded unique name has an ARN that is not the pinned one.",
        { name: "arn", value: arn });
    }
    return arn;
  }
  if (tagsOf(instance)[LS_BIRTH_TAG_KEY] !== state.nonce) {
    lsOwnershipField("The instance carrying the recorded unique name does not carry its birth tag.",
      { name: LS_BIRTH_TAG_KEY, value: tagsOf(instance)[LS_BIRTH_TAG_KEY] });
  }
  return arn;
}

function verifyStaticIp(ip: AwsData, state: EveLightsailTargetState, config: EveLightsailConfig): string {
  if (ip.name !== state.staticIpName) lsOwnership("AWS returned a static IP whose name is not the recorded one.");
  const arn = ip.arn;
  if (!lightsailArnInScope(arn, config, "StaticIp")) {
    lsOwnershipField("The static IP ARN is absent or outside the pinned account and region.", { name: "arn", value: arn });
  }
  if (state.staticIpArn !== null && state.staticIpArn !== arn) {
    lsOwnershipField("The static IP carrying the recorded unique name has an ARN that is not the pinned one.",
      { name: "arn", value: arn });
  }
  return arn;
}

function candidateUnresolvable(what: string, diagnostics?: readonly EveCliDiagnostic[]): never {
  throw awsFailure("EVE_LS_CANDIDATE_UNRESOLVED",
    `${what} carries the recorded unique name but cannot be proven to be the one this command created, and it may be billing.`,
    diagnostics);
}

interface FirewallRule {
  readonly port: number;
  readonly ipv4: readonly string[];
  readonly ipv6: readonly string[];
}

function readFirewallPorts(instance: AwsData): readonly FirewallRule[] {
  const networking = object(instance.networking);
  if (!Array.isArray(networking?.ports)) lsOwnership("AWS returned an instance read without its firewall ports.");
  const rules: FirewallRule[] = [];
  for (const port of networking.ports) {
    const row = object(port);
    const from = row?.fromPort;
    const to = row?.toPort;
    if (typeof from !== "number" || typeof to !== "number" || from !== to || row?.protocol !== "tcp") {
      lsOwnership("The instance firewall carries a rule that is not a single TCP port.");
    }
    const cidrs = row.cidrs;
    const ipv6 = row.ipv6Cidrs;
    if (!Array.isArray(cidrs) || cidrs.some((cidr) => typeof cidr !== "string")) {
      lsOwnership("The instance firewall carries a rule without a complete IPv4 source list.");
    }
    rules.push({
      port: from,
      ipv4: [...cidrs as string[]].sort(),
      ipv6: Array.isArray(ipv6) ? [...ipv6.filter((cidr): cidr is string => typeof cidr === "string")].sort() : [],
    });
  }
  return rules;
}

function firewallMatches(actual: readonly FirewallRule[], wanted: readonly FirewallRule[]): boolean {
  const normalize = (rules: readonly FirewallRule[]) =>
    [...rules].sort((a, b) => a.port - b.port)
      .map((rule) => `${rule.port}:${rule.ipv4.join(",")}|${rule.ipv6.join(",")}`).join(";");
  return normalize(actual) === normalize(wanted);
}

function wantedFirewall(callerIpv4: string | undefined): readonly FirewallRule[] {
  const web = [80, 443].map((port) => ({ port, ipv4: ["0.0.0.0/0"], ipv6: ["::/0"] }));
  return callerIpv4 === undefined ? web : [...web, { port: 22, ipv4: [`${callerIpv4}/32`], ipv6: [] }];
}

function portInfos(rules: readonly FirewallRule[]): readonly AwsData[] {
  return rules.map((rule) => ({
    fromPort: rule.port, toPort: rule.port, protocol: "tcp",
    cidrs: [...rule.ipv4], ...(rule.ipv6.length === 0 ? {} : { ipv6Cidrs: [...rule.ipv6] }),
  }));
}

// The whole set is replaced in one write and read back: 80 and 443 to the world, 22 to the caller's /32 while a
// session opens, absent otherwise. Replacement is what removes both the boot defaults and the stale rules a killed
// command left behind.
async function assertFirewall(
  api: AwsApi, clock: AwsClock, instanceName: string, callerIpv4: string | undefined,
): Promise<void> {
  const wanted = wantedFirewall(callerIpv4);
  let refusal: unknown;
  if (!firewallMatches(readFirewallPorts(await requiredInstance(api, instanceName)), wanted)) {
    // Lost reply or refusal alike: the whole-set read-back decides. The refusal resurfaces only when nothing proves,
    // because a previous lost write may already have set exactly what this one would.
    refusal = await lsWrite("PutInstancePublicPorts", () => api.write("PutInstancePublicPorts", { instanceName, portInfos: portInfos(wanted) }))
      .then(() => undefined)
      .catch((error: unknown) => error);
  }
  const settled = await beforeDeadline(clock, FIREWALL_BUDGET_MS, async () => {
    const instance = await readInstance(api, instanceName).catch(() => undefined);
    return instance !== undefined && firewallMatches(readFirewallPorts(instance), wanted) || undefined;
  });
  if (settled === undefined) {
    if (refusal !== undefined && !lostWrite(refusal)) throw refusal;
    throw awsFailure("EVE_LS_FIREWALL_UNPROVEN",
      callerIpv4 === undefined
        ? "Port 22 could not be proven closed after the SSH session was established."
        : "The instance firewall could not be proven to match the intended set.");
  }
}

async function requiredInstance(api: AwsApi, instanceName: string): Promise<AwsData> {
  const instance = await readInstance(api, instanceName);
  if (instance === undefined) lsOwnership("The instance vanished while its firewall was being set.");
  return instance;
}

async function discoverCallerIpv4Default(fetchImpl: typeof fetch): Promise<string> {
  try {
    const reply = await fetchImpl("https://checkip.amazonaws.com/", { signal: AbortSignal.timeout(10_000) });
    if (!reply.ok) throw new Error();
    const text = (await reply.text()).trim();
    if (!strictIpv4(text)) throw new Error();
    return text;
  } catch {
    throw awsFailure("EVE_LS_CALLER_IPV4_UNKNOWN",
      "The caller's public IPv4 could not be discovered, and SSH is never opened wider than the caller's own address.");
  }
}

interface LsContext {
  readonly api: AwsApi;
  readonly clock: AwsClock;
  readonly deps: EveLightsailDeps;
  readonly config: EveLightsailConfig;
}

async function connectOnce(
  context: LsContext, instanceName: string, publicIp: string,
): Promise<EveLightsailSession> {
  const discover = context.deps.discoverCallerIpv4 ?? (() => discoverCallerIpv4Default(context.deps.fetch ?? fetch));
  const callerIpv4 = await discover();
  if (!strictIpv4(callerIpv4)) {
    throw awsFailure("EVE_LS_CALLER_IPV4_UNKNOWN", "The caller's public IPv4 could not be discovered.");
  }
  // Open 22 for the caller only; the whole-set replacement also repairs whatever a killed run left behind.
  await assertFirewall(context.api, context.clock, instanceName, callerIpv4);
  const details = await lsRead("GetInstanceAccessDetails", () => fetchAccessDetails(context.api, instanceName, publicIp));
  let session: EveLightsailSession;
  try {
    session = await openLightsailSession(details, publicIp, context.deps);
  } catch (error: unknown) {
    // Never leave 22 open when no session came of it; a failed repair is reported by the next run, not hidden.
    await assertFirewall(context.api, context.clock, instanceName, undefined).catch(() => undefined);
    throw error;
  }
  try {
    await assertFirewall(context.api, context.clock, instanceName, undefined);
  } catch (error: unknown) {
    await session.close();
    throw error;
  }
  return session;
}

function instanceState(instance: AwsData): string {
  const state = object(instance.state);
  return typeof state?.name === "string" ? state.name : "";
}


// A create-class write lands at most twice: after each attempt whose reply is lost or whose write provably never
// arrived, the settle read decides from live state. A collision answer falls to the same read — the verifier then
// adopts the occupant or refuses it as an unresolved candidate.
async function writeAndSettle<T>(
  clock: AwsClock, write: () => Promise<unknown>, settle: () => Promise<T | undefined>,
): Promise<T | undefined> {
  for (let attempt = 0; attempt < 2; attempt++) {
    await write().catch((error: unknown) => {
      if (!lostWrite(error) && !(attempt === 0 && alreadyExists(error))) throw error;
    });
    const found = await beforeDeadline(clock, CREATE_SETTLE_MS, async () => settle().catch(() => undefined));
    if (found !== undefined) return found;
  }
  return undefined;
}

async function waitRunning(context: LsContext, state: EveLightsailTargetState): Promise<void> {
  const running = await beforeDeadline(context.clock, RUNNING_BUDGET_MS, async () => {
    const instance = await readInstance(context.api, state.instanceName).catch(() => undefined);
    if (instance === undefined) return undefined;
    verifyInstance(instance, state, context.config);
    return instanceState(instance) === "running" || undefined;
  });
  if (running !== true) {
    lsOwnership("The server did not reach the running state within five minutes.");
  }
}

// Daily automatic snapshots: enabled unless the add-on already reads Enabled. A Disabled entry is re-enabled,
// because a server of Eden's never stays without them.
async function ensureAutoSnapshot(context: LsContext, state: EveLightsailTargetState): Promise<void> {
  const readAuto = async () => {
    const instance = await readInstance(context.api, state.instanceName).catch(() => undefined);
    const addOns = Array.isArray(instance?.addOns) ? instance.addOns : [];
    return addOns.some((entry) => {
      const row = object(entry);
      return row?.name === "AutoSnapshot" && row.status === "Enabled";
    });
  };
  if (await readAuto()) return;
  const refusal = await lsWrite("EnableAddOn", () => context.api.write("EnableAddOn", {
    resourceName: state.instanceName,
    addOnRequest: { addOnType: "AutoSnapshot", autoSnapshotAddOnRequest: { snapshotTimeOfDay: LS_AUTOSNAPSHOT_TIME_UTC } },
  })).then(() => undefined).catch((error: unknown) => error);
  const settled = await beforeDeadline(context.clock, FIREWALL_BUDGET_MS, async () => await readAuto() || undefined);
  if (settled === undefined) {
    if (refusal !== undefined && !lostWrite(refusal)) throw refusal;
    lsOwnership("Automatic snapshots could not be proven enabled on the server.");
  }
}

function verifiedAddress(instance: AwsData, ip: AwsData): string {
  const address = ip.ipAddress;
  if (typeof address !== "string" || !strictIpv4(address)) {
    lsOwnershipField("The static IP read carries no usable IPv4 address.", { name: "ipAddress", value: address });
  }
  if (instance.publicIpAddress !== address) {
    lsOwnership("The server's own public address is not the recorded static IP.");
  }
  return address;
}

export interface EveLightsailInput {
  readonly selector: AwsSelector;
  readonly config: EveLightsailConfig;
}

interface LsRunContext extends LsContext {
  readonly layout: ReturnType<typeof lightsailLayout>;
  write(state: EveLightsailTargetState): Promise<void>;
}

async function openContext(input: EveLightsailInput, deps: EveLightsailDeps): Promise<LsRunContext> {
  const layout = lightsailLayout(input.selector);
  const rawApi = deps.api ?? (await import("./eve-lightsail-sdk.js")).createLightsailApi(input.config);
  const api = withLsReadRetry(rawApi);
  const clock = deps.clock ?? awsClock;
  await lsRead("GetCallerIdentity", () => rawApi.assertScope());
  return {
    api, clock, deps, config: input.config, layout,
    write: (state) => writeLightsailTargetState(layout, input.config, state),
  };
}

// First deploy and every later deploy-side reconciliation: adopt or create the instance, the static IP and the
// attachment, enable automatic snapshots, hand back the verified handle. Safe to repeat after any kill.
export async function ensureLightsailServer(input: EveLightsailInput, deps: EveLightsailDeps = {}): Promise<EveLightsailEnsureResult> {
  // One operation per target at a time: the lock is what keeps two parallel commands from each passing the
  // absent check and creating a second server the record never names. The operation nonce is never reused.
  const lock = await acquireLightsailTargetLock(lightsailLayout(input.selector), "deploy", randomUUID());
  try {
    return await ensureLightsailServerLocked(input, deps);
  } finally {
    await releaseLightsailTargetLock(lightsailLayout(input.selector), lock);
  }
}

async function ensureLightsailServerLocked(input: EveLightsailInput, deps: EveLightsailDeps): Promise<EveLightsailEnsureResult> {
  const context = await openContext(input, deps);
  const { api, clock } = context;

  let state = await readLightsailTargetState(context.layout, input.config);
  if (state?.destroyed === true) {
    throw awsFailure("EVE_LS_SERVER_GONE", "This server was destroyed; deploy under a new name or remove the state and deploy fresh.");
  }
  let created = false;
  if (state === undefined) {
    const nonce = randomBytes(4).toString("hex");
    state = initialLightsailState(input.config, nonce, lightsailNames(nonce));
    // The unique names are recorded before the first write; everything afterwards reconciles from live state.
    await context.write(state);
  }
  // The state is defined from here on; TypeScript cannot keep the narrowing across the reassignments and closures.
  let current: EveLightsailTargetState = state;

  // Instance: adopt the recorded name when present and verified, create it when absent.
  let instance = await readInstance(api, current.instanceName);
  if (instance === undefined) {
    created = true;
    const request = {
      instanceNames: [current.instanceName],
      availabilityZone: `${input.config.region}a`,
      blueprintId: LS_BLUEPRINT_ID,
      bundleId: LS_BUNDLE_ID,
      tags: [{ key: LS_BIRTH_TAG_KEY, value: current.nonce }],
    };
    instance = await writeAndSettle(clock,
      () => lsWrite("CreateInstances", () => api.write("CreateInstances", request)),
      () => readInstance(api, current.instanceName));
    if (instance === undefined) {
      lsOwnership("The server could not be created, and no instance carries the recorded unique name.");
    }
  }
  if (current.instanceArn === null && tagsOf(instance)[LS_BIRTH_TAG_KEY] !== current.nonce) {
    candidateUnresolvable("An instance");
  }
  const instanceArn = verifyInstance(instance, current, input.config);
  if (current.instanceArn !== instanceArn) {
    current = { ...current, instanceArn };
    await context.write(current);
  }
  await waitRunning(context, current);

  // Static IP: adopt or allocate, then attach once.
  let ip = await readStaticIp(api, current.staticIpName);
  if (ip === undefined) {
    ip = await writeAndSettle(clock,
      () => lsWrite("AllocateStaticIp", () => api.write("AllocateStaticIp", { staticIpName: current.staticIpName })),
      () => readStaticIp(api, current.staticIpName));
    if (ip === undefined) lsOwnership("The static IP could not be allocated, and none carries the recorded unique name.");
  }
  // Static IPs carry no tags. Once the ARN is pinned it is the identity; before that, the unique name is the only
  // handle, and an IP attached to a foreign resource can never be ours because the attachment write is ordered
  // after the allocation.
  if (current.staticIpArn === null && ip.isAttached === true && ip.attachedTo !== current.instanceName) {
    candidateUnresolvable("A static IP", [
      { code: "AWS-CANDIDATE", source: "aws", message: `attached to ${typeof ip.attachedTo === "string" ? ip.attachedTo : "an unknown resource"}` },
    ]);
  }
  const ipArn = verifyStaticIp(ip, current, input.config);
  if (current.staticIpArn !== ipArn) {
    current = { ...current, staticIpArn: ipArn };
    await context.write(current);
  }

  let refusal: unknown;
  if (ip.isAttached !== true || ip.attachedTo !== current.instanceName) {
    // Any failure of this write — lost reply or refusal — is settled by the read-back: a previous lost attach may
    // already have landed, which the service answers as a refusal. The refusal resurfaces only when nothing proves.
    refusal = await lsWrite("AttachStaticIp", () => api.write("AttachStaticIp", { staticIpName: current.staticIpName, instanceName: current.instanceName }))
      .then(() => undefined)
      .catch((error: unknown) => error);
  }
  const attached = await beforeDeadline(clock, CREATE_SETTLE_MS, async () => {
    const read = await readStaticIp(api, current.staticIpName).catch(() => undefined);
    return read?.isAttached === true && read.attachedTo === current.instanceName ? read : undefined;
  });
  if (attached === undefined) {
    if (refusal !== undefined && !lostWrite(refusal)) throw refusal;
    lsOwnership("The static IP could not be proven attached to the server.");
  }
  const address = attached.ipAddress;
  if (typeof address !== "string" || !strictIpv4(address)) {
    lsOwnershipField("The static IP read carries no usable IPv4 address.", { name: "ipAddress", value: address });
  }
  if (current.publicIp !== address) {
    current = { ...current, publicIp: address };
    await context.write(current);
  }

  // The instance's own public address must be the attached IP; propagation takes seconds after the attach.
  const exposed = await beforeDeadline(clock, CREATE_SETTLE_MS, async () => {
    const read = await readInstance(api, current.instanceName).catch(() => undefined);
    return read?.publicIpAddress === address ? read : undefined;
  });
  if (exposed === undefined) lsOwnership("The server's own public address never became the recorded static IP.");

  await ensureAutoSnapshot(context, state);

  return {
    handle: {
      instanceName: current.instanceName,
      publicIp: address,
      connect: () => connectOnce(context, current.instanceName, address),
    },
    created,
    price: { text: LS_PRICE_TEXT, bundleUsdMonthly: LS_BUNDLE_PRICE_USD_MONTHLY },
  };
}

// Every later command: find the server from the record, verify account, region, ARN and attachment, and hand back
// the connect() cycle. "missing" means the record stands but the live resources are gone.
export async function findLightsailServer(
  input: EveLightsailInput, deps: EveLightsailDeps = {},
): Promise<{ readonly kind: "found"; readonly handle: EveLightsailHandle } | { readonly kind: "missing" }> {
  const context = await openContext(input, deps);
  const { api } = context;
  const state = await readLightsailTargetState(context.layout, input.config);
  if (state === undefined || state.destroyed === true || state.instanceArn === null ||
      state.staticIpArn === null || state.publicIp === null) {
    return { kind: "missing" };
  }
  const instance = await readInstance(api, state.instanceName);
  const ip = await readStaticIp(api, state.staticIpName);
  if (instance === undefined || ip === undefined) return { kind: "missing" };
  verifyInstance(instance, state, input.config);
  verifyStaticIp(ip, state, input.config);
  if (ip.isAttached !== true || ip.attachedTo !== state.instanceName || ip.ipAddress !== state.publicIp) {
    lsOwnership("The static IP is not attached to the recorded server with the recorded address.");
  }
  if (instanceState(instance) !== "running") {
    throw awsFailure("EVE_LS_SERVER_STOPPED", "The server exists in the account but is not in the running state.");
  }
  const address = verifiedAddress(instance, ip);
  return {
    kind: "found",
    handle: {
      instanceName: state.instanceName,
      publicIp: address,
      connect: () => connectOnce(context, state.instanceName, address),
    },
  };
}

export interface EveLightsailDestroyInput extends EveLightsailInput {
  readonly deleteData: boolean;
}

// Destroy, safe to repeat: refuse without --delete-data; delete the recorded instance by verified identity always
// with forceDeleteAddOns; release the verified static IP; list manual snapshots that stay and bill; prove absence.
export async function destroyLightsailServer(input: EveLightsailDestroyInput, deps: EveLightsailDeps = {}): Promise<EveLightsailDestroyResult> {
  if (!input.deleteData) {
    throw awsFailure("EVE_LS_DELETE_DATA_REQUIRED",
      "Destroy removes the server, its disk, its automatic snapshots and everything on them permanently.");
  }
  const lock = await acquireLightsailTargetLock(lightsailLayout(input.selector), "destroy", randomUUID());
  try {
    return await destroyLightsailServerLocked(input, deps);
  } finally {
    await releaseLightsailTargetLock(lightsailLayout(input.selector), lock);
  }
}

async function destroyLightsailServerLocked(input: EveLightsailDestroyInput, deps: EveLightsailDeps): Promise<EveLightsailDestroyResult> {
  const context = await openContext(input, deps);
  const { api, clock } = context;
  const warnings: string[] = [];

  const state = await readLightsailTargetState(context.layout, input.config);
  if (state === undefined) return { status: "absent", retainedSnapshots: [], warnings };

  // Instance: delete only when the identity verifies; an already-absent instance is done.
  const instance = await readInstance(api, state.instanceName);
  if (instance !== undefined) {
    verifyInstance(instance, state, input.config);
    await lsWrite("DeleteInstance", () => api.write("DeleteInstance", { instanceName: state.instanceName, forceDeleteAddOns: true }))
      .catch((error: unknown) => {
        if (!lostWrite(error) && !notFound(error)) throw error;
      });
    const gone = await beforeDeadline(clock, DELETE_BUDGET_MS, async () =>
      (await readInstance(api, state.instanceName).catch(() => undefined)) === undefined || undefined);
    if (gone === undefined) lsOwnership("The server could not be proven deleted.");
  }

  // Static IP: release only when the identity verifies and it is not attached to a foreign resource.
  const ip = await readStaticIp(api, state.staticIpName);
  if (ip !== undefined) {
    verifyStaticIp(ip, state, input.config);
    if (ip.isAttached === true && ip.attachedTo !== undefined && ip.attachedTo !== state.instanceName) {
      warnings.push(`The recorded static IP is attached to another resource (${String(ip.attachedTo)}); it was not released and keeps billing. Detach it in the Lightsail console, then run destroy again.`);
    } else {
      await lsWrite("ReleaseStaticIp", () => api.write("ReleaseStaticIp", { staticIpName: state.staticIpName })).catch((error: unknown) => {
        if (!lostWrite(error) && !notFound(error)) throw error;
      });
      const gone = await beforeDeadline(clock, DELETE_BUDGET_MS, async () =>
        (await readStaticIp(api, state.staticIpName).catch(() => undefined)) === undefined || undefined);
      if (gone === undefined) lsOwnership("The static IP could not be proven released.");
    }
  }

  // Snapshots: automatic ones die with the instance and must prove absent; manual ones stay and bill and are
  // listed, never deleted. Attribution is the recorded exact name or ARN, never a prefix.
  const snapshots = await lsRead("GetInstanceSnapshots", () => pages(api.read, "GetInstanceSnapshots", {}, "instanceSnapshots", "pageToken", "nextPageToken"));
  const mine = snapshots.filter((snapshot) =>
    (state.instanceArn !== null && snapshot.fromInstanceArn === state.instanceArn) ||
    snapshot.fromInstanceName === state.instanceName);
  const retained: { name: string; sizeInGb: number; fromInstanceArn?: string }[] = [];
  for (const snapshot of mine) {
    const name = snapshot.name;
    const sizeInGb = snapshot.sizeInGb;
    if (typeof name !== "string" || typeof sizeInGb !== "number") {
      lsOwnership("AWS returned an instance snapshot without a name and size.");
    }
    if (snapshot.isFromAutoSnapshot === true) {
      lsOwnership(`The automatic snapshot ${name} survived the server deletion; remove it in the Lightsail console and run destroy again.`);
    }
    const entry: { name: string; sizeInGb: number; fromInstanceArn?: string } = { name, sizeInGb };
    if (typeof snapshot.fromInstanceArn === "string") entry.fromInstanceArn = snapshot.fromInstanceArn;
    retained.push(entry);
  }

  const hadLiveResources = instance !== undefined || ip !== undefined;
  await context.write({ ...state, destroyed: true });
  return { status: state.destroyed === true && !hadLiveResources ? "absent" : "destroyed", retainedSnapshots: retained, warnings };
}
