
import {
  type AwsApi, type AwsClock, type AwsData, AwsRequestFailure, awsClock, awsFailureShown, beforeDeadline, object, pages,
} from "./eve-aws-api.js";
import { isAwsAccessDenied } from "./eve-aws-api.js";
import { awsFailure, awsWithCleanupFailure } from "./eve-aws-contract.js";
import {
  fetchAccessDetails, lightsailSessionRoot, openLightsailSession, systemSshRunner, type EveLightsailAccessDeps, type EveLightsailSession,
} from "./eve-lightsail-access.js";
import {
  LS_AUTOSNAPSHOT_TIME_UTC, LS_BIRTH_TAG_KEY, LS_BLUEPRINT_ID, LS_BUNDLE_ID, LS_BUNDLE_PRICE_USD_MONTHLY, LS_CONNECT_ALIAS, LS_PRICE_TEXT,
  LS_SESSION_PREFIX, lightsailArnInScope, lightsailBirth, lightsailNames, strictIpv4, type EveLightsailConfig,
} from "./eve-lightsail-contract.js";
import {
  acquireLightsailTargetLock, initialLightsailState, lightsailLayout, readLightsailTargetState, releaseLightsailTargetLock,
  writeLightsailTargetState, type EveLightsailTargetState,
} from "./eve-lightsail-state.js";
import { randomUUID } from "node:crypto";
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { AwsSelector } from "./eve-aws-contract.js";
import { EveCliError, type EveCliDiagnostic } from "./eve.js";

// Create, find, connect to and destroy the one Lightsail server of a target. Facts pinned by the live test
// (reports/EDEN-131.md): create-to-running is about 33 seconds; credentials are fresh per reply and last 13 minutes;
// PutInstancePublicPorts replaces the whole set and established sessions survive closing 22; historical AutoSnapshot
// enablement blocks delete-instance without forceDeleteAddOns; automatic snapshots die with the instance, a manual
// one outlives it and keeps billing at $0.05/GB-month. Every lost write reply is settled from live state.

export interface EveLightsailHandle {
  readonly instanceName: string;
  readonly publicIp: string;
  // Back-to-back calls are supported: each is the full cycle — fresh credentials, 22 open for the caller's IPv4 /32 only,
  // the session verified, then 22 closed with read-back proof.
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
}

const RUNNING_BUDGET_MS = 300_000;
const DELETE_BUDGET_MS = 300_000;
const CREATE_SETTLE_MS = 90_000;
// A lost allocate either landed synchronously or not at all: a few seconds of reads decide whether an address
// is there to name, and the failure says "may exist" either way, so a long settle only delays the refusal.
const ALLOCATE_EVIDENCE_MS = 10_000;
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

// The classifier every AWS failure crosses: lost replies and absence/occupancy answers are re-raised raw so
// settlement recognizes them; access denied names the action; anything unconfirmed surfaces as ownership failure.
function lsClassify(error: unknown, action: string): never {
  if (error instanceof EveCliError) {
    // Shared eve-aws-api helpers throw the Fargate family code; this slice's stable code carries the same meaning.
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

// Transient reads retry twice, 250 ms apart on the injected clock; writes never retry. The shared eve-aws-api
// wrapper is not used because it sleeps in real time, which the injected clock cannot compress.
function withLsReadRetry(api: AwsApi, clock: AwsClock, attempts = 3): AwsApi {
  const read = async (action: string, input: Readonly<AwsData>) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await api.read(action, input);
      } catch (error: unknown) {
        if (!(error instanceof AwsRequestFailure)) throw error;
        error.action ??= action;
        // A denial is never retried: lsRead classifies it into the stable access failure that names the action.
        if (isAwsAccessDenied(error.response) || !error.kind.transient || attempt >= attempts) throw error;
        await clock.sleep(250);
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
    // A read has no lost-reply settlement use: an answer that never arrived is an unconfirmed read.
    if (error instanceof AwsRequestFailure && error.response.kind === "unknown") {
      throw awsFailure("EVE_LS_OWNERSHIP_UNPROVEN", `The lightsail:${action} call did not reach a confirmed answer.`,
        [{ code: "AWS-REQUEST-FAILED", source: "aws", message: `lightsail:${action}: ${awsFailureShown(error.kind)}` }]);
    }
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

// The instance is verified when the fixed name lines up with the pinned in-scope ARN; before the ARN is pinned,
// the birth tag must carry exactly the recorded birth value — the only proof a lost create reply leaves. Anything else
// is an unresolved candidate, possibly billing, never adopted and never deleted.
function verifyInstance(instance: AwsData, state: EveLightsailTargetState, config: EveLightsailConfig, name: string): string {
  if (instance.name !== name) lsOwnership("AWS returned an instance whose name is not the target's one.");
  const arn = instance.arn;
  if (!lightsailArnInScope(arn, config, "Instance")) {
    lsOwnershipField("The instance ARN is absent or outside the pinned account and region.", { name: "arn", value: arn });
  }
  if (state.instanceArn !== null) {
    if (state.instanceArn !== arn) {
      lsOwnershipField("The instance carrying the target's name has an ARN that is not the pinned one.",
        { name: "arn", value: arn });
    }
    return arn;
  }
  if (tagsOf(instance)[LS_BIRTH_TAG_KEY] !== state.birth) {
    candidateUnresolvable(`An instance ${name}`, [
      { code: "AWS-CANDIDATE", source: "aws", message: `${name} exists without the recorded birth value in its birth tag` },
    ]);
  }
  return arn;
}

function verifyStaticIp(
  ip: AwsData, state: EveLightsailTargetState, config: EveLightsailConfig, name: string, opts?: { readonly confirmed?: boolean },
): string {
  if (ip.name !== name) lsOwnership("AWS returned a static IP whose name is not the target's one.");
  const arn = ip.arn;
  if (!lightsailArnInScope(arn, config, "StaticIp")) {
    lsOwnershipField("The static IP ARN is absent or outside the pinned account and region.", { name: "arn", value: arn });
  }
  if (state.staticIpArn !== null) {
    if (state.staticIpArn !== arn) {
      lsOwnershipField("The static IP carrying the target's name has an ARN that is not the pinned one.",
        { name: "arn", value: arn });
    }
    return arn;
  }
  // Static IPs carry no tags, so nothing on the resource ties it to the write that made it: only an allocate
  // reply confirmed inside this command is that tie. Anything else holding the fixed name — a foreign address,
  // or a lost write's uncertain outcome — is an unresolved candidate, possibly billing, never adopted.
  if (opts?.confirmed !== true) {
    const address = typeof ip.ipAddress === "string" ? ` at ${ip.ipAddress}` : "";
    candidateUnresolvable(`A static IP ${name}${address}`, [
      { code: "AWS-CANDIDATE", source: "aws", message: `${name} exists but no confirmed allocation in this command ties it to this target` },
    ]);
  }
  return arn;
}

// With no local record, whatever exists under the fixed names cannot be proven ours — the birth value that would
// prove it is gone with the record. Nothing changes: the failure names what exists and says it is billing.
function noRecordRefusal(hasInstance: boolean, ip: AwsData | undefined, instanceName: string, staticIpName: string): never {
  const what = [
    hasInstance ? `the server ${instanceName} (about $12/month plus snapshots)` : undefined,
    ip !== undefined ? `the static IP ${staticIpName}${ip.isAttached === true ? "" : " ($0.005/hour while unattached)"}` : undefined,
  ].filter((part) => part !== undefined).join(" and ");
  throw awsFailure("EVE_LS_CANDIDATE_UNRESOLVED",
    `The local record is gone but ${what} exists under this target's fixed name and may be billing. Nothing was changed. ` +
    "Use the folder that holds this target's .eden/ directory, choose another --name, or remove the resources in the Lightsail console.",
    [{ code: "AWS-CANDIDATES", source: "aws", message: what }]);
}

const GONE_RECOVERY =
  "Run destroy with the same selectors to remove what remains, or remove the target state only when nothing is left and deploy fresh.";

function candidateUnresolvable(what: string, diagnostics?: readonly EveCliDiagnostic[]): never {
  throw awsFailure("EVE_LS_CANDIDATE_UNRESOLVED",
    `${what} carries the target's fixed name but cannot be proven to be the one this command created, and it may be billing. ` +
    "Nothing was changed with it. When it is not needed, remove it in the Lightsail console and run the same command again.",
    diagnostics);
}

interface FirewallRule {
  readonly port: number;
  readonly ipv4: readonly string[];
  readonly ipv6: readonly string[];
  readonly aliases: readonly string[];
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
    const aliases = row.cidrListAliases;
    // An alias-only rule may answer without the IPv4 list; absent source lists parse as empty and any real drift
    // is caught by the whole-set comparison, which rewrites the rule.
    if (cidrs !== undefined && (!Array.isArray(cidrs) || cidrs.some((cidr) => typeof cidr !== "string"))) {
      lsOwnership("The instance firewall carries a rule without a complete IPv4 source list.");
    }
    const strings = (value: unknown): string[] =>
      Array.isArray(value) ? [...value.filter((entry): entry is string => typeof entry === "string")].sort() : [];
    rules.push({
      port: from,
      ipv4: strings(cidrs),
      ipv6: strings(ipv6),
      aliases: strings(aliases),
    });
  }
  return rules;
}

function firewallMatches(actual: readonly FirewallRule[], wanted: readonly FirewallRule[]): boolean {
  const normalize = (rules: readonly FirewallRule[]) =>
    [...rules].sort((a, b) => a.port - b.port)
      .map((rule) => `${rule.port}:${rule.ipv4.join(",")}|${rule.ipv6.join(",")}|${rule.aliases.join(",")}`).join(";");
  return normalize(actual) === normalize(wanted);
}

// The three states port 22 is ever in. "session" opens it for exactly the caller's /32 plus the lightsail-connect
// alias — the caller's ssh needs the first, and Lightsail's own witness of the host keys needs the second.
// "boot" is the first write after the server exists: the boot default's world-open 22 closes to the alias alone,
// so the keys can witness without ever opening ssh to the caller or the world. "closed" is the resting state.
function wantedFirewall(ssh: "closed" | "boot" | { readonly callerIpv4: string }): readonly FirewallRule[] {
  const web = [80, 443].map((port) => ({ port, ipv4: ["0.0.0.0/0"], ipv6: ["::/0"], aliases: [] as string[] }));
  if (ssh === "closed") return web;
  const sshRule = {
    port: 22,
    ipv4: ssh === "boot" ? [] as string[] : [`${ssh.callerIpv4}/32`],
    ipv6: [] as string[],
    aliases: [LS_CONNECT_ALIAS],
  };
  return [...web, sshRule];
}

function portInfos(rules: readonly FirewallRule[]): readonly AwsData[] {
  return rules.map((rule) => ({
    fromPort: rule.port, toPort: rule.port, protocol: "tcp",
    ...(rule.ipv4.length === 0 ? {} : { cidrs: [...rule.ipv4] }),
    ...(rule.ipv6.length === 0 ? {} : { ipv6Cidrs: [...rule.ipv6] }),
    ...(rule.aliases.length === 0 ? {} : { cidrListAliases: [...rule.aliases] }),
  }));
}

// The whole set is replaced in one write and read back: 80 and 443 to the world, 22 as the wanted state says,
// absent otherwise. Replacement removes boot defaults and rules a killed command left.
async function assertFirewall(
  api: AwsApi, clock: AwsClock, instanceName: string, ssh: "closed" | "boot" | { readonly callerIpv4: string },
): Promise<void> {
  const wanted = wantedFirewall(ssh);
  let refusal: unknown;
  const present = await readInstance(api, instanceName);
  if (present === undefined) lsOwnership("The instance vanished while its firewall was being set.");
  if (!firewallMatches(readFirewallPorts(present), wanted)) {
    // Lost reply or refusal alike, the read-back decides; the refusal resurfaces only when nothing proves.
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
      ssh === "closed"
        ? "Port 22 could not be proven closed after the SSH session was established."
        : "The instance firewall could not be proven to match the intended set.");
  }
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

// Directories of dead session runs: only one with mkdtemp's name, holding nothing but session files, at least
// twenty minutes old, whose control socket has no live master is removed — keys in it are dead after the 13-minute credential lifetime.
async function sweepDeadSessions(deps: EveLightsailDeps): Promise<void> {
  const root = lightsailSessionRoot(deps.sessionRoot);
  const entries = await readdir(root).catch(() => [] as string[]);
  // Directory mtimes are real time no matter which clock the rest of the slice is injected with.
  const cutoff = Date.now();
  for (const entry of entries) {
    if (!entry.startsWith(LS_SESSION_PREFIX) || !/^[A-Za-z0-9]{6}$/u.test(entry.slice(LS_SESSION_PREFIX.length))) continue;
    const dir = join(root, entry);
    const info = await lstat(dir).catch(() => undefined);
    if (info?.isDirectory() !== true) continue;
    if (cutoff - info.mtimeMs < 20 * 60 * 1000) continue;
    const files = await readdir(dir).catch(() => undefined);
    // ssh first binds the socket as ctl.<16 characters>.
    if (files?.every((file) => /^(key|key-cert\.pub|known_hosts|ctl(\.[A-Za-z0-9]{16})?)$/u.test(file)) !== true) continue;
    const socket = join(dir, "ctl");
    const check = await (deps.ssh ?? systemSshRunner())
      .run(["-O", "check", "-o", `ControlPath=${socket}`, "edl-sweep"]).catch(() => ({ code: 255, stderr: "" }));
    if (check.code === 0) continue;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

// One connect() cycle, serialized per target so two commands never interleave their whole-set firewall
// replacements. The record is reverified before the first firewall write: a replacement is never touched.
async function connectOnce(
  context: LsRunContext, state: EveLightsailTargetState, publicIp: string,
): Promise<EveLightsailSession> {
  try {
    return await connectOnceLocked(context, state, publicIp);
  } catch (error: unknown) {
    // connect() failures happen outside the ensure/find bodies and need the same one-place exposure fact.
    await lsExposeFirewall(error, () => probeFirewallExposure(context.api, context.names.instance));
    throw error;
  }
}

async function connectOnceLocked(
  context: LsRunContext, state: EveLightsailTargetState, publicIp: string,
): Promise<EveLightsailSession> {
  const lock = await acquireLightsailTargetLock(context.layout, "connect", randomUUID());
  try {
    const instanceName = context.names.instance;
    const instance = await readInstance(context.api, instanceName);
    if (instance === undefined) lsOwnership("The recorded server vanished before the session could open.");
    verifyInstance(instance, state, context.config, instanceName);
    const ip = await readStaticIp(context.api, context.names.staticIp);
    if (ip === undefined) lsOwnership("The recorded static IP vanished before the session could open.");
    verifyStaticIp(ip, state, context.config, context.names.staticIp);
    if (ip.isAttached !== true || ip.attachedTo !== instanceName || ip.ipAddress !== publicIp) {
      lsOwnership("The static IP is no longer attached to the recorded server with the recorded address.");
    }
    if (instanceState(instance) !== "running") {
      throw awsFailure("EVE_LS_SERVER_STOPPED", "The server exists in the account but is not in the running state.");
    }

    await sweepDeadSessions(context.deps).catch(() => undefined);

    const discover = context.deps.discoverCallerIpv4 ?? (() => discoverCallerIpv4Default(context.deps.fetch ?? fetch));
    const callerIpv4 = await discover();
    if (!strictIpv4(callerIpv4)) {
      throw awsFailure("EVE_LS_CALLER_IPV4_UNKNOWN", "The caller's public IPv4 could not be discovered.");
    }
    // Open 22 for the caller only, plus the lightsail-connect alias: the caller's ssh needs the /32 and
    // Lightsail's own witness of the host keys — which this same cycle is about to read — needs the alias.
    // The whole-set replacement also repairs whatever a killed run left behind.
    await assertFirewall(context.api, context.clock, instanceName, { callerIpv4 });
    const closeFirewall = () => assertFirewall(context.api, context.clock, instanceName, "closed");
    let session: EveLightsailSession;
    try {
      const details = await lsRead("GetInstanceAccessDetails", () => fetchAccessDetails(context.api, context.clock, instanceName, publicIp));
      session = await openLightsailSession(details, publicIp, context.deps);
    } catch (error: unknown) {
      // An unproven closure is never hidden: it is appended to the session failure.
      const closed = await closeFirewall().then(() => undefined).catch((cleanupError: unknown) => cleanupError);
      if (closed !== undefined) {
        // The fact the user must act on is that port 22 may still be open; the underlying error rides as diagnostic.
        const underlying = closed instanceof EveCliError ? `${closed.code}: ${closed.message}` : "the firewall write or read-back failed";
        const cleanup = awsFailure("EVE_LS_FIREWALL_UNPROVEN",
          "Port 22 could not be proven closed after the SSH session failed; it may still be open for the caller's address.",
          [{ code: "AWS-CLEANUP", source: "aws", message: underlying }]);
        throw awsWithCleanupFailure(error instanceof EveCliError ? error : undefined, cleanup);
      }
      throw error;
    }
    const closing = await closeFirewall().then(() => undefined).catch((error: unknown) => error);
    if (closing !== undefined) {
      await session.close().catch(() => undefined);
      throw closing;
    }
    return session;
  } finally {
    await releaseLightsailTargetLock(context.layout, lock);
  }
}

function instanceState(instance: AwsData): string {
  const state = object(instance.state);
  return typeof state?.name === "string" ? state.name : "";
}

// A create-class write lands at most twice: after each attempt whose reply is lost, the settle read decides
// from live state. A collision answer falls to the same read — only it decides whether the occupant is ours.
async function writeAndSettle<T>(
  clock: AwsClock, write: () => Promise<unknown>, settle: () => Promise<T | undefined>,
): Promise<T | undefined> {
  for (let attempt = 0; attempt < 2; attempt++) {
    await write().catch((error: unknown) => {
      if (!lostWrite(error) && !alreadyExists(error)) throw error;
    });
    const found = await beforeDeadline(clock, CREATE_SETTLE_MS, async () => settle().catch(() => undefined));
    if (found !== undefined) return found;
  }
  return undefined;
}

async function waitRunning(context: LsRunContext, state: EveLightsailTargetState): Promise<void> {
  const running = await beforeDeadline(context.clock, RUNNING_BUDGET_MS, async () => {
    const instance = await readInstance(context.api, context.names.instance).catch(() => undefined);
    if (instance === undefined) return undefined;
    verifyInstance(instance, state, context.config, context.names.instance);
    return instanceState(instance) === "running" || undefined;
  });
  if (running !== true) {
    lsOwnership("The server did not reach the running state within five minutes.");
  }
}

// Daily automatic snapshots: enabled unless the add-on already reads Enabled; a Disabled entry is re-enabled.
async function ensureAutoSnapshot(context: LsRunContext): Promise<void> {
  const readAuto = async () => {
    const instance = await readInstance(context.api, context.names.instance).catch(() => undefined);
    const addOns = Array.isArray(instance?.addOns) ? instance.addOns : [];
    return addOns.some((entry) => {
      const row = object(entry);
      return row?.name === "AutoSnapshot" && row.status === "Enabled";
    });
  };
  if (await readAuto()) return;
  const refusal = await lsWrite("EnableAddOn", () => context.api.write("EnableAddOn", {
    resourceName: context.names.instance,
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
  /** Deploy only: the public HTTPS name the target serves, remembered in the record so a later deploy without
   * --domain keeps the same address. Absent means keep what the record remembers. */
  readonly domain?: string | undefined;
}

interface LsRunContext {
  readonly api: AwsApi;
  readonly clock: AwsClock;
  readonly deps: EveLightsailDeps;
  readonly config: EveLightsailConfig;
  readonly layout: ReturnType<typeof lightsailLayout>;
  /** The fixed resource names of this target, derived from the selectors alone. */
  readonly names: { readonly instance: string; readonly staticIp: string };
  write(state: EveLightsailTargetState): Promise<void>;
}

async function openContext(input: EveLightsailInput, deps: EveLightsailDeps): Promise<LsRunContext> {
  const layout = lightsailLayout(input.selector);
  const rawApi = deps.api ?? (await import("./eve-lightsail-sdk.js")).createLightsailApi(input.config);
  const clock = deps.clock ?? awsClock;
  const api = withLsReadRetry(rawApi, clock);
  await lsRead("GetCallerIdentity", () => rawApi.assertScope());
  return {
    api, clock, deps, config: input.config, layout, names: lightsailNames(input.selector),
    write: (state) => writeLightsailTargetState(layout, input.config, state),
  };
}

function appendDiagnostic(error: EveCliError, diagnostic: EveCliDiagnostic): EveCliError {
  return new EveCliError({
    code: error.code, message: error.message, remediation: error.remediation, source: error.source ?? "aws",
    diagnostics: [...error.diagnostics, diagnostic],
  });
}

// The one place every firewall-exposure fact is attached: a failure while port 22 of the live server is not
// proven closed says so and names the console action; an unreadable probe is unproven; a closed or absent server adds nothing.
async function lsExposeFirewall(error: unknown, probe: () => Promise<"absent" | "closed" | string>): Promise<never> {
  if (!(error instanceof EveCliError)) throw error;
  if (error.code === "EVE_LS_FIREWALL_UNPROVEN" ||
      error.diagnostics.some((diagnostic) => diagnostic.code === "EVE_LS_FIREWALL_UNPROVEN" || diagnostic.code === "AWS-EXPOSURE")) {
    throw error;
  }
  const state = await probe().catch(() => undefined);
  if (state === undefined) {
    throw appendDiagnostic(error, {
      code: "AWS-EXPOSURE", source: "aws",
      message: "The server's firewall could not be read, so port 22 is not proven closed. Check it in the Lightsail " +
        "console (instance, Networking) and close it there unless it is open for exactly your own IPv4; every command repairs it.",
    });
  }
  if (state === "absent" || state === "closed") throw error;
  throw appendDiagnostic(error, {
    code: "AWS-EXPOSURE", source: "aws",
    message: `Port 22 of the server is ${state}. Close it in the Lightsail console (instance, Networking) unless it is ` +
      "open for exactly your own IPv4; every command repairs it.",
  });
}

// The probe itself: what the live firewall says about port 22, in words.
async function probeFirewallExposure(api: AwsApi, instanceName: string): Promise<"absent" | "closed" | string> {
  const instance = await readInstance(api, instanceName);
  if (instance === undefined) return "absent";
  const rules = readFirewallPorts(instance);
  const ssh = rules.filter((rule) => rule.port === 22);
  if (ssh.length === 0) return "closed";
  const world = ssh.some((rule) => rule.ipv4.includes("0.0.0.0/0") || rule.ipv6.includes("::/0"));
  const description = ssh.map((rule) => {
    const sources = [...rule.ipv4, ...rule.ipv6, ...rule.aliases];
    return sources.join(", ") || "an empty source list";
  }).join(" and ");
  return world ? `open to the world (${description})` : `open (${description})`;
}

// A failure after a create write may have landed says what may be billing and how to remove it.
function withBillingNotice(error: unknown, resource: string): never {
  if (error instanceof EveCliError) {
    throw new EveCliError({
      code: error.code, message: error.message, remediation: error.remediation, source: error.source ?? "aws",
      diagnostics: [...error.diagnostics, {
        code: "AWS-BILLING", source: "aws",
        message: `The ${resource} may exist and keeps billing. ` +
          "Run destroy with --delete-data and the same selectors to remove it, or inspect it in the Lightsail console.",
      }],
    });
  }
  throw error;
}

// First deploy and every later deploy-side reconciliation: adopt or create the instance, the static IP and the
// attachment, enable automatic snapshots, hand back the verified handle. Safe to repeat after any kill.
export interface EveLightsailInspection {
  /** The local target record exists and parses. */
  readonly state: EveLightsailTargetState | undefined;
  /** A resource under the fixed instance name exists in the account. */
  readonly instancePresent: boolean;
  /** A resource under the fixed static IP name exists in the account. */
  readonly staticIpPresent: boolean;
}

// Read-only inspection of the target before anything is created: the local record as-is (a state error
// propagates — corrupt state is never swallowed) and the presence of the fixed names in the account. No writes
// of any kind: no lock, no firewall repair, no state file. When a record exists, the live resources are verified
// against it exactly as ensure would, so a foreign or replaced resource fails here with the same refusal the
// create path would produce.
export async function inspectLightsailServer(input: EveLightsailInput, deps: EveLightsailDeps = {}): Promise<EveLightsailInspection> {
  const context = await openContext(input, deps);
  const { api } = context;
  const { instance: instanceName, staticIp: staticIpName } = context.names;
  const state = await readLightsailTargetState(context.layout, input.config);
  const instance = await readInstance(api, instanceName);
  const ip = await readStaticIp(api, staticIpName);
  if (state !== undefined && state.destroyed !== true && instance !== undefined) {
    verifyInstance(instance, state, input.config, instanceName);
  }
  if (state !== undefined && state.destroyed !== true && ip !== undefined) {
    verifyStaticIp(ip, state, input.config, staticIpName);
  }
  return { state, instancePresent: instance !== undefined, staticIpPresent: ip !== undefined };
}

export async function ensureLightsailServer(input: EveLightsailInput, deps: EveLightsailDeps = {}): Promise<EveLightsailEnsureResult> {
  // One operation per target at a time: the lock is what keeps two parallel commands from interleaving.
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

  const { instance: instanceName, staticIp: staticIpName } = context.names;
  try {
    let state = await readLightsailTargetState(context.layout, input.config);
    if (state?.destroyed === true) {
      // A finished destroy proved the server gone, so the same name simply starts fresh — unless AWS still
      // holds something under the fixed names, which was never Eden's to recreate over.
      const leftover = await readInstance(api, instanceName);
      const leftoverIp = await readStaticIp(api, staticIpName);
      if (leftover !== undefined || leftoverIp !== undefined) {
        throw awsFailure("EVE_LS_CANDIDATE_UNRESOLVED",
          `The record says this target was destroyed, but the fixed names still hold resources in the account that may be billing. Nothing was changed. ` +
          "Remove them in the Lightsail console when they are not needed, then run the same command again for a fresh server.");
      }
      state = initialLightsailState(input.config, lightsailBirth());
      await context.write(state);
    }
    let created = false;
    if (state === undefined) {
      // No local record: the fixed names are the claim. Never adopt, never create over an occupied one.
      const instance = await readInstance(api, instanceName);
      const ip = await readStaticIp(api, staticIpName);
      if (instance !== undefined || ip !== undefined) {
        noRecordRefusal(instance !== undefined, ip, instanceName, staticIpName);
      }
      state = initialLightsailState(input.config, lightsailBirth());
      await context.write(state);
    }
    // The state is defined from here on; TypeScript cannot keep the narrowing across the reassignments and closures.
    let current: EveLightsailTargetState = state;
    const serverBilling = `server ${instanceName} (about $12/month plus snapshots)`;

    // Instance: adopt the fixed name when present and verified, create it when absent. A pinned ARN whose
    // resource is gone means stop before any create.
    let instance = await readInstance(api, instanceName);
    if (instance === undefined) {
      if (current.instanceArn !== null) {
        const ip = await readStaticIp(api, staticIpName).catch(() => undefined);
        const left = ip === undefined
          ? "nothing else remains of this target"
          : `the static IP ${staticIpName} remains and bills $0.005/hour while unattached`;
        throw awsFailure("EVE_LS_SERVER_GONE",
          `The recorded server ${instanceName} is gone from the account and its ARN is pinned, so no replacement is created: ${left}. ${GONE_RECOVERY}`);
      }
      created = true;
      const request = {
        instanceNames: [instanceName],
        availabilityZone: `${input.config.region}a`,
        blueprintId: LS_BLUEPRINT_ID,
        bundleId: LS_BUNDLE_ID,
        tags: [{ key: LS_BIRTH_TAG_KEY, value: current.birth }],
      };
      // Every failure once the create write is attempted carries what may be billing: the first write may have
      // landed even when its reply, the settle reads and the retry all fail.
      instance = await writeAndSettle(clock,
        () => lsWrite("CreateInstances", () => api.write("CreateInstances", request)),
        () => readInstance(api, instanceName)).catch((error: unknown) => withBillingNotice(error, serverBilling));
      if (instance === undefined) {
        withBillingNotice(awsFailure("EVE_LS_OWNERSHIP_UNPROVEN", "The server create never reached a confirmed outcome."), serverBilling);
      }
    }
    const arnUnpinnedAtStart = state.instanceArn === null;
    const instanceArn = verifyInstance(instance, current, input.config, instanceName);
    if (current.instanceArn !== instanceArn) {
      current = { ...current, instanceArn };
      // The server exists and is proven ours: this write is inside the billing scope like everything after it.
      if (created || arnUnpinnedAtStart) {
        await context.write(current).catch((error: unknown) => withBillingNotice(error, serverBilling));
      } else {
        await context.write(current);
      }
    }
    let address = "";
    try {
      await waitRunning(context, current);

      // The first write after the server exists narrows its firewall: the boot default leaves 22 open to the
      // world, and a killed deploy must never leave that standing. Port 22 keeps only the lightsail-connect
      // alias — the service witnesses the host keys over port 22 itself, and closing it entirely here would
      // leave GetInstanceAccessDetails answering with empty host keys forever. No cidr at all: the caller's
      // ssh never needs an opening outside a session cycle.
      await assertFirewall(api, clock, instanceName, "boot");

      // Static IP: verify what exists, or allocate it — allocated only after the server is proven ours. The
      // address is tied to this target by nothing but the allocate reply itself: it has no tags, so only a
      // success reply in this command confirms the allocation. Everything else is refused, never adopted.
      let ip = await readStaticIp(api, staticIpName);
      let confirmed = false;
      if (ip === undefined) {
        if (current.staticIpArn !== null) {
          throw awsFailure("EVE_LS_SERVER_GONE",
            `The recorded static IP ${staticIpName} is gone from the account and its ARN is pinned, so no replacement is allocated: the server ${instanceName} remains and keeps billing about $12/month. ${GONE_RECOVERY}`);
        }
        const allocateBilling = `static IP ${staticIpName} ($0.005/hour while unattached)`;
        const allocate = () => lsWrite("AllocateStaticIp", () => api.write("AllocateStaticIp", { staticIpName }))
          .then(() => true)
          .catch((error: unknown) => {
            if (lostWrite(error) || alreadyExists(error)) return false;
            throw error;
          });
        // A success reply confirms the allocation; since the name was absent when read, it ties the address
        // holding it to this command. A lost first reply gets one retry: its success proves the first write
        // never landed, because a landed first write would hold the fixed name and refuse the retry.
        confirmed = await allocate().catch((error: unknown) => withBillingNotice(error, allocateBilling));
        if (!confirmed) confirmed = await allocate().catch((error: unknown) => withBillingNotice(error, allocateBilling));
        if (!confirmed) {
          // Neither attempt confirmed anything. When live state shows an address under the fixed name it may
          // be the lost write's or someone else's — unprovable either way, so it is refused, never adopted.
          const settled = await beforeDeadline(clock, ALLOCATE_EVIDENCE_MS, async () =>
            await readStaticIp(api, staticIpName).catch(() => undefined));
          if (settled === undefined) {
            withBillingNotice(awsFailure("EVE_LS_OWNERSHIP_UNPROVEN",
              "The static IP allocation never reached a confirmed outcome."), allocateBilling);
          }
          const address = typeof settled.ipAddress === "string" ? ` at ${settled.ipAddress}` : "";
          throw awsFailure("EVE_LS_CANDIDATE_UNRESOLVED",
            `The static IP ${staticIpName}${address} exists but no confirmed allocation ties it to this target, and it may be billing $0.005/hour while unattached. ` +
            "Nothing was changed with it. When the address is not needed, release it in the Lightsail console and run the same command again.");
        }
        ip = await beforeDeadline(clock, CREATE_SETTLE_MS, async () =>
          await readStaticIp(api, staticIpName).catch(() => undefined));
        if (ip === undefined) {
          withBillingNotice(awsFailure("EVE_LS_OWNERSHIP_UNPROVEN",
            "The confirmed static IP allocation never became readable."), allocateBilling);
        }
      }
      const ipArn = verifyStaticIp(ip, current, input.config, staticIpName, confirmed ? { confirmed: true } : undefined);
      if (current.staticIpArn !== ipArn) {
        current = { ...current, staticIpArn: ipArn };
        await context.write(current);
      }
      // Never attach an address that is attached anywhere else: attaching mutates wherever it is attached now.
      const attachedToUs = ip.isAttached === true && ip.attachedTo === instanceName;
      if (!attachedToUs) {
        if (ip.isAttached === true) {
          lsOwnershipField("The static IP is attached to another resource; it is never detached or reattached by Eden.",
            { name: "attachedTo", value: ip.attachedTo });
        }
        if (ip.isAttached !== false) {
          lsOwnershipField("The static IP read does not prove whether the address is attached; a missing field means unknown, never detached.",
            { name: "isAttached", value: ip.isAttached });
        }
      }

      let refusal: unknown;
      if (!attachedToUs) {
        // Lost reply or refusal alike, the read-back decides; the refusal resurfaces only when nothing proves.
        refusal = await lsWrite("AttachStaticIp", () => api.write("AttachStaticIp", { staticIpName, instanceName }))
          .then(() => undefined)
          .catch((error: unknown) => error);
      }
      const attached = await beforeDeadline(clock, CREATE_SETTLE_MS, async () => {
        const read = await readStaticIp(api, staticIpName).catch(() => undefined);
        if (read?.isAttached !== true || read.attachedTo !== instanceName) return undefined;
        // Attached to the server is not enough: only the pinned ARN proves the attached address is this
        // target's own. A replacement attached in its place fails here instead of being recorded.
        verifyStaticIp(read, current, input.config, staticIpName);
        return read;
      });
      if (attached === undefined) {
        if (refusal !== undefined && !lostWrite(refusal)) throw refusal;
        lsOwnership("The static IP could not be proven attached to the server.");
      }
      const attachedAddress = attached.ipAddress;
      if (typeof attachedAddress !== "string" || !strictIpv4(attachedAddress)) {
        lsOwnershipField("The static IP read carries no usable IPv4 address.", { name: "ipAddress", value: attachedAddress });
      }
      address = attachedAddress;
      if (current.publicIp !== address) {
        current = { ...current, publicIp: address };
        await context.write(current);
      }

      // The instance's own public address must be the attached IP; propagation takes seconds after the attach.
      const exposed = await beforeDeadline(clock, CREATE_SETTLE_MS, async () => {
        const read = await readInstance(api, instanceName).catch(() => undefined);
        return read?.publicIpAddress === address ? read : undefined;
      });
      if (exposed === undefined) lsOwnership("The server's own public address never became the recorded static IP.");

      await ensureAutoSnapshot(context);
    } catch (error: unknown) {
      if (created || arnUnpinnedAtStart) withBillingNotice(error, serverBilling);
      throw error;
    }

    if (input.domain !== undefined && current.domain !== input.domain) {
      // The address the target serves is part of its identity: a later deploy without --domain must keep it.
      current = { ...current, domain: input.domain };
      await context.write(current);
    }

    return {
      handle: {
        instanceName,
        publicIp: address,
        connect: () => connectOnce(context, current, address),
      },
      created,
      price: { text: LS_PRICE_TEXT, bundleUsdMonthly: LS_BUNDLE_PRICE_USD_MONTHLY },
    };
  } catch (error: unknown) {
    await lsExposeFirewall(error, () => probeFirewallExposure(api, instanceName));
    throw error;
  }
}

// Every later command: verify account, region, ARN and attachment, and hand back the connect() cycle.
export async function findLightsailServer(
  input: EveLightsailInput, deps: EveLightsailDeps = {},
): Promise<{ readonly kind: "found"; readonly handle: EveLightsailHandle } | { readonly kind: "missing" }> {
  // The lock is held because find checks and repairs the firewall, which is a write when the set has drifted.
  const lock = await acquireLightsailTargetLock(lightsailLayout(input.selector), "connect", randomUUID());
  try {
    const context = await openContext(input, deps);
    const { api } = context;
    const instanceName = context.names.instance;
    try {
      const state = await readLightsailTargetState(context.layout, input.config);
      if (state === undefined || state.destroyed === true || state.instanceArn === null ||
          state.staticIpArn === null || state.publicIp === null) {
        return { kind: "missing" };
      }
      const instance = await readInstance(api, instanceName);
      const ip = await readStaticIp(api, context.names.staticIp);
      if (instance === undefined || ip === undefined) return { kind: "missing" };
      verifyInstance(instance, state, input.config, instanceName);
      verifyStaticIp(ip, state, input.config, context.names.staticIp);
      if (ip.isAttached !== true || ip.attachedTo !== instanceName || ip.ipAddress !== state.publicIp) {
        lsOwnership("The static IP is not attached to the recorded server with the recorded address.");
      }
      if (instanceState(instance) !== "running") {
        throw awsFailure("EVE_LS_SERVER_STOPPED", "The server exists in the account but is not in the running state.");
      }
      const address = verifiedAddress(instance, ip);
      // Every command checks the firewall: a world-open 22 left by a boot, a restore or a killed run is repaired
      // here to the resting state. When the keys still need witnessing — after a restore — the next connect cycle
      // opens the alias again while it reads them.
      await assertFirewall(api, context.clock, instanceName, "closed");
      return {
        kind: "found",
        handle: {
          instanceName,
          publicIp: address,
          connect: () => connectOnce(context, state, address),
        },
      };
    } catch (error: unknown) {
      await lsExposeFirewall(error, () => probeFirewallExposure(api, instanceName));
      throw error;
    }
  } finally {
    await releaseLightsailTargetLock(lightsailLayout(input.selector), lock);
  }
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
  const { instance: instanceName, staticIp: staticIpName } = context.names;

  try {
    const state = await readLightsailTargetState(context.layout, input.config);
    if (state === undefined) {
      // No record: destroy names what the fixed names hold and never answers absent while either is there.
      const instance = await readInstance(api, instanceName);
      const ip = await readStaticIp(api, staticIpName);
      if (instance !== undefined || ip !== undefined) {
        noRecordRefusal(instance !== undefined, ip, instanceName, staticIpName);
      }
      return { status: "absent", retainedSnapshots: [] };
    }

    // Instance: delete only when the identity verifies; an already-absent instance is done.
    const instance = await readInstance(api, instanceName);
    if (instance !== undefined) {
      verifyInstance(instance, state, input.config, instanceName);
      await lsWrite("DeleteInstance", () => api.write("DeleteInstance", { instanceName, forceDeleteAddOns: true }))
        .catch((error: unknown) => {
          if (!lostWrite(error) && !notFound(error)) throw error;
        });
      // Only an explicit not-found answer proves absence; any other failure fails the destroy, safe to repeat.
      const gone = await beforeDeadline(clock, DELETE_BUDGET_MS, async () =>
        (await readInstance(api, instanceName)) === undefined || undefined);
      if (gone === undefined) lsOwnership("The server could not be proven deleted.");
    }

    // Static IP: release only when the identity verifies and a read proves it detached. The deletion detaches it
    // asynchronously, and a missing field means unknown, never detached. While the address exists — whatever it
    // is attached to — the destroy is failed, never warned past and never written as finished. Once the server
    // is deleted, every failure in this phase names the address it may have left billing unattached.
    let ipExisted = false;
    try {
      const ip = await readStaticIp(api, staticIpName);
      ipExisted = ip !== undefined;
      if (ip !== undefined) {
        verifyStaticIp(ip, state, input.config, staticIpName);
        if (ip.isAttached === true && ip.attachedTo !== undefined && ip.attachedTo !== instanceName) {
          lsOwnershipField(`The recorded static IP is attached to another resource (${String(ip.attachedTo)}); it was not released and keeps billing. ` +
            "Detach it in the Lightsail console, then run destroy again.", { name: "attachedTo", value: ip.attachedTo });
        }
        // A failed read never counts as detached or absent: it propagates and fails the destroy, safe to repeat.
        const detached = await beforeDeadline(clock, DELETE_BUDGET_MS, async () => {
          const read = await readStaticIp(api, staticIpName);
          if (read === undefined) return true; // gone already — nothing to release
          return read.isAttached === false || undefined;
        });
        if (detached === undefined) {
          lsOwnership("The static IP could not be proven detached, so it was not released; it may still be attached and it keeps billing. Run destroy again.");
        }
        // Compare the ARN again right before release: the address that detached is only ours when a fresh read
        // carries the pinned ARN and proves it detached. Anything else fails the destroy instead of releasing.
        const releasing = await readStaticIp(api, staticIpName);
        if (releasing !== undefined) {
          verifyStaticIp(releasing, state, input.config, staticIpName);
          if (releasing.isAttached !== false) {
            lsOwnershipField("The static IP is not proven detached right before its release; it was not released.",
              { name: "isAttached", value: releasing.isAttached });
          }
          await lsWrite("ReleaseStaticIp", () => api.write("ReleaseStaticIp", { staticIpName })).catch((error: unknown) => {
            if (!lostWrite(error) && !notFound(error)) throw error;
          });
        }
        const gone = await beforeDeadline(clock, DELETE_BUDGET_MS, async () =>
          (await readStaticIp(api, staticIpName)) === undefined || undefined);
        if (gone === undefined) lsOwnership("The static IP could not be proven released.");
      }
    } catch (error: unknown) {
      // This phase only runs once the server is absent — deleted here or before — so any failure in it can
      // leave the detached address billing while nothing in the error says so.
      withBillingNotice(error, `static IP ${staticIpName} ($0.005/hour while unattached)`);
      throw error;
    }

    // Snapshots: automatic ones must prove absent; manual ones stay and bill and are listed, never deleted.
    const snapshots = await lsRead("GetInstanceSnapshots", () => pages(api.read, "GetInstanceSnapshots", {}, "instanceSnapshots", "pageToken", "nextPageToken"));
    const mine = snapshots.filter((snapshot) =>
      (state.instanceArn !== null && snapshot.fromInstanceArn === state.instanceArn) ||
      snapshot.fromInstanceName === instanceName);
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

    const hadLiveResources = instance !== undefined || ipExisted;
    await context.write({ ...state, destroyed: true });
    return { status: state.destroyed === true && !hadLiveResources ? "absent" : "destroyed", retainedSnapshots: retained };
  } catch (error: unknown) {
    await lsExposeFirewall(error, () => probeFirewallExposure(api, instanceName));
    throw error;
  }
}
