import { spawn } from "node:child_process";
import { TextDecoder } from "node:util";

import { DOCKER_OBJECT_ID, dockerFailure, type DockerEngine } from "./eve-docker-engine.js";
import { EveCliError } from "./eve.js";
import {
  sandboxResourceOperations,
  validateSandboxLedgerIdentity,
  validateSandboxResourceReceipt,
  type SandboxEgress,
  type SandboxLedgerIdentity,
  type SandboxResourceReceipt,
} from "./eve-docker-sandbox-resources.js";

export interface SandboxCliOptions {
  readonly stdin?: Uint8Array;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly onStdout?: (chunk: Buffer) => Promise<void>;
  readonly signal?: AbortSignal;
}

const EXEC_REMEDIATION = "Keep the Docker sandbox evidence and inspect the exact recorded container on the pinned engine before retrying the corresponding command.";
const NONCE = /^[a-f0-9]{32}$/u;
const HASH = /^[a-f0-9]{64}$/u;
const IMAGE = /^sha256:[a-f0-9]{64}$/u;
type ObjectValue = Record<string, unknown>;
const obj = (value: unknown): ObjectValue => typeof value === "object" && value !== null && !Array.isArray(value) ? value as ObjectValue : {};
const fields = (value: unknown, keys: readonly string[]) => Object.keys(obj(value)).length === keys.length && keys.every((key) => Object.hasOwn(obj(value), key));
const match = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);
function fail(): never { throw dockerFailure("DEPLOY_INDETERMINATE", "The sandbox command did not return complete, verified evidence.", EXEC_REMEDIATION); }
const requireThat: (condition: unknown) => asserts condition = (condition) => { if (!condition) fail(); };

export async function runSandboxDockerCli(engine: DockerEngine, args: readonly string[], options: SandboxCliOptions = {}): Promise<{ stdout: Buffer; exitCode: number }> {
  const timeoutMs = options.timeoutMs ?? 190_000;
  const maxOutputBytes = options.maxOutputBytes ?? 8192;
  requireThat(Number.isSafeInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 1_800_000 && Number.isSafeInteger(maxOutputBytes) && maxOutputBytes >= 0 &&
    maxOutputBytes <= 64 * 1024 * 1024 && args.every((arg) => typeof arg === "string" && !arg.includes("\0")) &&
    /^unix:\/\/\//u.test(engine.socket) && !/[\r\n?#\0]/u.test(engine.socket) && (options.stdin?.byteLength ?? 0) <= 8 * 1024 * 1024);
  options.signal?.throwIfAborted();
  await engine.assertPinned(options.signal);
  let child: ReturnType<typeof spawn> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  try {
    child = spawn("docker", ["--host", engine.socket, ...args], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, DOCKER_CONFIG: process.env.DOCKER_CONFIG },
      stdio: ["pipe", "pipe", "pipe"],
      signal: options.signal,
    });
    const client = child;
    const closed = new Promise<number>((resolve, reject) => {
      client.once("error", reject);
      client.once("close", (code, signal) => code === null || signal !== null ? reject(new Error()) : resolve(code));
    });
    void closed.catch(() => {});
    timer = setTimeout(() => { expired = true; client.kill("SIGKILL"); }, timeoutMs);
    const output: Buffer[] = [];
    const read = async () => {
      let total = 0;
      for await (const chunk of client.stdout!) {
        const bytes = Buffer.from(chunk as Uint8Array);
        if (options.onStdout !== undefined) await options.onStdout(bytes);
        else {
          total += bytes.length;
          requireThat(total <= maxOutputBytes);
          output.push(bytes);
        }
      }
    };
    const discard = async () => { for await (const chunk of client.stderr!) { void chunk; } };
    const write = new Promise<void>((resolve, reject) => {
      client.stdin!.on("error", reject);
      client.stdin!.end(options.stdin ?? Buffer.alloc(0), () => resolve());
    });
    const tasks = [read(), discard(), write, closed] as const;
    let result: Awaited<typeof closed>;
    try {
      const completed = await Promise.all(tasks);
      result = completed[3];
    } catch {
      client.kill("SIGKILL");
      await Promise.allSettled(tasks);
      fail();
    }
    requireThat(!expired);
    await engine.assertPinned(options.signal);
    return { stdout: Buffer.concat(output), exitCode: result };
  } catch {
    child?.kill("SIGKILL");
    return fail();
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface SandboxExecOptions {
  readonly command: readonly string[];
  readonly stdin: string;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly signal?: AbortSignal;
}

export async function sandboxExec(engine: DockerEngine, containerId: string, options: SandboxExecOptions): Promise<{ stdout: string; exitCode: number }> {
  requireThat(DOCKER_OBJECT_ID.test(containerId) && options.command.length > 0 && options.command.length <= 16);
  const result = await runSandboxDockerCli(engine, ["exec", "--interactive", containerId, ...options.command], {
    stdin: Buffer.from(options.stdin), timeoutMs: options.timeoutMs, maxOutputBytes: options.maxOutputBytes, ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  try { return { stdout: new TextDecoder("utf-8", { fatal: true }).decode(result.stdout), exitCode: result.exitCode }; } catch { fail(); }
}

export type SandboxAdmission = "fenced" | "canaries" | "open";
export interface SandboxAdminStatus {
  readonly epoch: number;
  readonly admission: SandboxAdmission;
  readonly reconciled: boolean;
  readonly active: number;
}

export interface SandboxDiskProof {
  readonly version: 1;
  readonly minBytes: 1073741824;
  readonly minInodes: 16384;
}

export interface SandboxWorkerRow {
  readonly stage: "intent" | "not-created" | "created" | "removed";
  readonly birth: string;
  readonly imageId: string;
  readonly proxyBirth: string | null;
  readonly id: string | null;
}

export interface SandboxSessionRow {
  readonly version: 1;
  readonly hash: string;
  readonly birth: string | null;
  readonly templateKey: string | null;
  readonly phase: "creating" | "ready" | "ending" | "ended";
  readonly volume: "intent" | "created" | "removed" | "not-created" | null;
  readonly worker: SandboxWorkerRow | null;
}

export interface SandboxPromotionProof extends SandboxAdminStatus {
  readonly version: 1;
  readonly admission: "fenced";
  readonly reconciled: true;
  readonly active: 0;
  readonly canaries: readonly [SandboxSessionRow, SandboxSessionRow];
}

export type SandboxAdminOperation = "status" | "fence" | "drain" | "reconcile" | "admit" | "canaries" | "promotion" | "disk";
export type SandboxAdminResult<T extends SandboxAdminOperation> = T extends "promotion" ? SandboxPromotionProof : T extends "disk" ? SandboxDiskProof : SandboxAdminStatus;

export function validateSandboxSessionRow(value: unknown, egress: SandboxEgress): SandboxSessionRow {
  const row = obj(value);
  requireThat(fields(value, ["version", "hash", "birth", "templateKey", "phase", "volume", "worker"]) && row.version === 1 && match(row.hash, HASH));
  if (row.birth === null) {
    requireThat(row.phase === "ended" && row.volume === null && row.worker === null && row.templateKey === null);
    return value as SandboxSessionRow;
  }
  const phases: Record<string, readonly string[]> = {
    creating: ["intent", "created", "not-created"], ready: ["created"], ending: ["created", "removed", "not-created"], ended: ["removed", "not-created"],
  };
  requireThat(match(row.birth, NONCE) && match(row.templateKey, HASH) && typeof row.phase === "string" && Object.hasOwn(phases, row.phase) &&
    typeof row.volume === "string" && phases[row.phase]!.includes(row.volume));
  if (row.worker === null) requireThat(row.phase !== "ready");
  else {
    const worker = obj(row.worker);
    requireThat(fields(row.worker, ["stage", "birth", "imageId", "proxyBirth", "id"]) && match(worker.birth, NONCE) && match(worker.imageId, IMAGE) &&
      (egress === "none" ? worker.proxyBirth === null : match(worker.proxyBirth, NONCE)) &&
      (["intent", "not-created"].includes(String(worker.stage)) ? worker.id === null : ["created", "removed"].includes(String(worker.stage)) && match(worker.id, HASH)) &&
      (row.volume === "created" || row.volume === "removed" && ["removed", "not-created"].includes(String(worker.stage))) &&
      (worker.stage !== "intent" || row.phase === "creating" || row.phase === "ready"));
  }
  return value as SandboxSessionRow;
}

function status(value: unknown, keys: readonly string[] = ["epoch", "admission", "reconciled", "active"]): SandboxAdminStatus {
  const result = obj(value);
  requireThat(fields(value, keys) && Number.isSafeInteger(result.epoch) && Number(result.epoch) >= 1 &&
    ["fenced", "canaries", "open"].includes(String(result.admission)) && typeof result.reconciled === "boolean" &&
    Number.isSafeInteger(result.active) && Number(result.active) >= 0 && Number(result.active) <= 6 &&
    (result.reconciled === true || result.admission === "fenced"));
  return value as SandboxAdminStatus;
}

function disk(value: unknown): SandboxDiskProof {
  const result = obj(value);
  requireThat(fields(value, ["version", "minBytes", "minInodes"]) && result.version === 1 && result.minBytes === 1073741824 && result.minInodes === 16384);
  return value as SandboxDiskProof;
}

const WIRE_ERRORS: Readonly<Record<string, readonly [string, string]>> = {
  POLICY: ["The sandbox admin request was refused by the supported policy.", "Restore the supported sandbox images and recorded policy before retrying."],
  BUSY: ["The sandbox broker still has active work.", "Wait for the active operation to finish before retrying the corresponding command."],
  FENCED: ["The sandbox broker did not permit admission.", "Reconcile the exact recorded broker before restoring admission."],
  OWNERSHIP: ["The sandbox broker could not prove exact resource ownership.", "Preserve the receipts and inspect the exact objects and consumers on the pinned engine."],
  INDETERMINATE: ["The sandbox broker has unresolved resource evidence.", EXEC_REMEDIATION],
  INCOMPLETE: ["The sandbox broker proved a contained but incomplete birth.", "Preserve the receipts and use the matching internal destroy after independently verifying exact ownership."],
  DISK: ["Docker sandbox storage is below its required reserve.", "Free storage on the Docker engine before retrying the corresponding command."],
  IO: ["The sandbox admin command could not complete its ledger operation.", EXEC_REMEDIATION],
  TIMEOUT: ["The sandbox admin command exceeded its deadline.", EXEC_REMEDIATION],
};

function parseJson(bytes: Uint8Array): unknown {
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { fail(); }
}

function commandResult(value: unknown, exitCode: number) {
  const error = obj(obj(value).error);
  if (Object.hasOwn(obj(value), "error")) {
    requireThat(exitCode !== 0 && fields(value, ["error"]) && fields(error, ["code", "message", "remediation"]) &&
      typeof error.message === "string" && typeof error.remediation === "string" && typeof error.code === "string");
    const suffix = error.code.slice("EVE_DOCKER_SANDBOX_".length);
    const safe = WIRE_ERRORS[suffix];
    requireThat(error.code === `EVE_DOCKER_SANDBOX_${suffix}` && safe !== undefined);
    throw dockerFailure(error.code, safe[0], safe[1]);
  }
  requireThat(exitCode === 0);
}

export function validateSandboxAdminResult<T extends SandboxAdminOperation>(operation: T, value: unknown, egress: SandboxEgress): SandboxAdminResult<T> {
  if (operation === "disk") return disk(value) as SandboxAdminResult<T>;
  if (operation === "promotion") {
    const result = obj(value);
    const parsed = status(value, ["version", "epoch", "admission", "reconciled", "active", "canaries"]);
    requireThat(result.version === 1 && parsed.admission === "fenced" && parsed.reconciled && parsed.active === 0 && Array.isArray(result.canaries) && result.canaries.length === 2);
    const rows = result.canaries.map((row) => validateSandboxSessionRow(row, egress));
    requireThat(rows[0]!.hash !== rows[1]!.hash && rows.every((row) => row.phase === "ended" && row.birth !== null && row.volume === "removed" && row.worker?.stage === "removed"));
    return value as SandboxAdminResult<T>;
  }
  const parsed = status(value);
  if (operation === "fence" || operation === "reconcile" || operation === "drain") requireThat(parsed.admission === "fenced");
  if (operation === "reconcile" || operation === "drain") requireThat(parsed.active === 0);
  if (operation === "reconcile" || operation === "admit" || operation === "canaries") requireThat(parsed.reconciled);
  if (operation === "admit") requireThat(parsed.admission === "open");
  if (operation === "canaries") requireThat(parsed.admission === "canaries");
  return parsed as SandboxAdminResult<T>;
}

export class SandboxAdminUnavailable extends EveCliError {
  constructor() {
    super({ code: "EVE_DOCKER_SANDBOX_INDETERMINATE", message: "The sandbox admin listener did not accept a connection.",
      remediation: EXEC_REMEDIATION, source: "docker" });
  }
}

export async function sandboxAdmin<T extends SandboxAdminOperation>(engine: DockerEngine, receipt: SandboxResourceReceipt, operation: T, sessions?: readonly string[], signal?: AbortSignal): Promise<SandboxAdminResult<T>> {
  const bounded: DockerEngine = signal === undefined ? engine : {
    ...engine,
    assertPinned: () => engine.assertPinned(signal),
    read: (args) => engine.read(args, signal),
    inspect: (kind, identifier, fields) => engine.inspect(kind, identifier, fields, signal),
  };
  signal?.throwIfAborted();
  const ops = sandboxResourceOperations(bounded);
  const verified = await ops.inspect(receipt);
  requireThat(verified?.spec.kind === "container" && verified.spec.role === "broker" && verified.state?.running === true &&
    ["status", "fence", "drain", "reconcile", "admit", "canaries", "promotion", "disk"].includes(operation));
  requireThat(operation === "canaries" ? Array.isArray(sessions) && sessions.length >= 1 && sessions.length <= 2 &&
    new Set(sessions).size === sessions.length && sessions.every((id) => typeof id === "string" && id.length > 0 && Buffer.byteLength(id) <= 1024 &&
      [...id].every((character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127) && Buffer.from(id).toString("utf8") === id) : sessions === undefined);
  const result = await sandboxExec(bounded, receipt.id, { command: ["node", "/opt/eden-sandbox/admin.mjs", operation],
    stdin: sessions === undefined ? "" : JSON.stringify({ sessions }), timeoutMs: 190_000, maxOutputBytes: 8192, ...(signal === undefined ? {} : { signal }) });
  const value = parseJson(Buffer.from(result.stdout));
  try { commandResult(value, result.exitCode); }
  catch (failure: unknown) {
    if (operation !== "status" || result.exitCode !== 75 || !(failure instanceof EveCliError) ||
      failure.code !== "EVE_DOCKER_SANDBOX_INDETERMINATE") throw failure;
    requireThat((await ops.inspect(verified))?.state?.running === true);
    throw new SandboxAdminUnavailable();
  }
  const parsed = validateSandboxAdminResult(operation, value, verified.spec.brokerConfig.egress);
  const after = await ops.inspect(verified);
  requireThat(after?.state?.running === true);
  signal?.throwIfAborted();
  return parsed;
}

export interface SandboxLedgerHeader {
  readonly type: "ledger";
  readonly version: 1;
  readonly identity: SandboxLedgerIdentity;
  readonly epoch: number;
  readonly admission: SandboxAdmission;
  readonly canaries: readonly string[];
}

export interface SandboxInventoryComplete {
  readonly type: "complete";
  readonly records: number;
}

export interface SandboxInventorySink {
  writeHeader(header: SandboxLedgerHeader): Promise<void>;
  writeUniqueSession(row: SandboxSessionRow): Promise<void>;
  complete(proof: SandboxInventoryComplete): Promise<void>;
}

export function sandboxInventoryParser(identity: SandboxLedgerIdentity, sink: SandboxInventorySink) {
  validateSandboxLedgerIdentity(identity);
  let pending = Buffer.alloc(0);
  let header = false;
  let records = 0;
  let retained = 0;
  let ordinaryWorkers = 0;
  let canaryWorkers = 0;
  let canaries: readonly string[] = [];
  const workerIds = new Set<string>();
  let end: SandboxInventoryComplete | undefined;
  let failed = false;
  const line = async (bytes: Buffer) => {
    requireThat(bytes.length > 0 && bytes.length <= 8192 && end === undefined);
    const value = parseJson(bytes);
    requireThat(bytes.equals(Buffer.from(JSON.stringify(value))));
    const item = obj(value);
    if (Object.hasOwn(item, "error")) { commandResult(value, 1); fail(); }
    if (!header) {
      requireThat(fields(value, ["type", "version", "identity", "epoch", "admission", "canaries"]) && item.type === "ledger" && item.version === 1);
      const actualIdentity = validateSandboxLedgerIdentity(item.identity);
      requireThat(Object.keys(identity).every((key) => obj(actualIdentity)[key] === obj(identity)[key]) && Number.isSafeInteger(item.epoch) && Number(item.epoch) >= 1 &&
        ["fenced", "canaries", "open"].includes(String(item.admission)) && Array.isArray(item.canaries) && item.canaries.length <= 2 &&
        item.canaries.every((hash) => match(hash, HASH)) && new Set(item.canaries).size === item.canaries.length &&
        (item.admission !== "canaries" || item.canaries.length > 0) && (item.admission !== "open" || item.canaries.length === 0));
      await sink.writeHeader(value as SandboxLedgerHeader);
      canaries = item.canaries as string[];
      header = true;
    } else if (item.type === "session") {
      requireThat(fields(value, ["type", "row"]) && Number.isSafeInteger(records + 1));
      const row = validateSandboxSessionRow(item.row, identity.egress);
      if (row.phase !== "ended" && row.volume !== "not-created") requireThat(++retained <= 66);
      if (row.worker?.stage === "created" || row.worker?.stage === "intent") {
        if (canaries.includes(row.hash)) requireThat(++canaryWorkers <= 2);
        else requireThat(++ordinaryWorkers <= 4);
        if (row.worker.id !== null) { requireThat(!workerIds.has(row.worker.id)); workerIds.add(row.worker.id); }
      }
      await sink.writeUniqueSession(row);
      records++;
    } else {
      requireThat(fields(value, ["type", "records"]) && item.type === "complete" && item.records === records);
      end = value as SandboxInventoryComplete;
    }
  };
  return {
    async write(chunk: Buffer) {
      requireThat(!failed);
      try {
        let offset = 0;
        for (;;) {
          const next = chunk.indexOf(10, offset);
          const part = chunk.subarray(offset, next < 0 ? chunk.length : next);
          requireThat(pending.length + part.length <= 8192);
          pending = Buffer.concat([pending, part]);
          if (next < 0) break;
          await line(pending);
          pending = Buffer.alloc(0);
          offset = next + 1;
          if (offset === chunk.length) break;
        }
      } catch { failed = true; fail(); }
    },
    async finish(exitCode: number): Promise<SandboxInventoryComplete> {
      requireThat(!failed && pending.length === 0 && header && end !== undefined && exitCode === 0);
      failed = true;
      try { await sink.complete(end); } catch { fail(); }
      return end;
    },
  };
}

async function offlineHelper(engine: DockerEngine, receipt: SandboxResourceReceipt, operation: "inventory" | "disk" | "empty") {
  const helper = validateSandboxResourceReceipt(receipt);
  const actual = await sandboxResourceOperations(engine).inspect(helper);
  requireThat(actual?.spec.kind === "container" && actual.spec.role === "helper" && actual.spec.operation === operation &&
    actual.state?.running === false && actual.state.restart === "no");
  return actual;
}

async function exitedHelper(engine: DockerEngine, receipt: SandboxResourceReceipt) {
  const actual = await sandboxResourceOperations(engine).inspect(receipt);
  const exit = await engine.inspect<[boolean, number]>("container", receipt.id, ["State.Running", "State.ExitCode"]);
  requireThat(actual?.state?.running === false && actual.state.restart === "no" && exit?.[0] === false && exit[1] === 0);
}

export async function sandboxOfflineInventory(engine: DockerEngine, receipt: SandboxResourceReceipt, identity: SandboxLedgerIdentity, sink: SandboxInventorySink): Promise<SandboxInventoryComplete> {
  const helper = await offlineHelper(engine, receipt, "inventory");
  const expected = validateSandboxLedgerIdentity(identity);
  requireThat(expected.engineId === engine.id && ["projectId", "environment", "name", "instance"].every((key) => obj(expected)[key] === obj(helper.spec.identity)[key]));
  const parser = sandboxInventoryParser(identity, sink);
  const result = await runSandboxDockerCli(engine, ["start", "--attach", "--interactive", helper.id], {
    stdin: Buffer.from(JSON.stringify(identity)), timeoutMs: 190_000, onStdout: parser.write,
  });
  await exitedHelper(engine, helper);
  return parser.finish(result.exitCode);
}

export async function sandboxOfflineDisk(engine: DockerEngine, receipt: SandboxResourceReceipt): Promise<SandboxDiskProof> {
  const helper = await offlineHelper(engine, receipt, "disk");
  const result = await runSandboxDockerCli(engine, ["start", "--attach", "--interactive", helper.id], { timeoutMs: 190_000, maxOutputBytes: 8192 });
  const value = parseJson(result.stdout);
  commandResult(value, result.exitCode);
  await exitedHelper(engine, helper);
  return disk(value);
}

export async function sandboxOfflineEmpty(engine: DockerEngine, receipt: SandboxResourceReceipt): Promise<{ readonly version: 1; readonly empty: true }> {
  const helper = await offlineHelper(engine, receipt, "empty");
  const result = await runSandboxDockerCli(engine, ["start", "--attach", "--interactive", helper.id], { timeoutMs: 190_000, maxOutputBytes: 8192 });
  const value = parseJson(result.stdout);
  requireThat(result.exitCode === 0 && fields(value, ["version", "empty"]) && obj(value).version === 1 && obj(value).empty === true);
  await exitedHelper(engine, helper);
  return value as { readonly version: 1; readonly empty: true };
}

export async function sandboxProxyReady(engine: DockerEngine, receipt: SandboxResourceReceipt): Promise<void> {
  const proxy = await sandboxResourceOperations(engine).inspect(receipt);
  requireThat(proxy?.spec.kind === "container" && proxy.spec.role === "proxy" && proxy.state?.running === true);
  const script = "const{lstat,readdir}=require('node:fs/promises');(async()=>{const p='/run/eden-proxy/proxy.sock',s=await lstat(p);if(!s.isSocket()||(s.mode&511)!==384||s.uid!==1000||s.gid!==1000||(await readdir('/run/eden-proxy')).join()!=='proxy.sock')throw 0;await(await import('/opt/eden-egress/sockets.mjs')).checkProxyReady(p)})().catch(()=>{process.exitCode=1})";
  const result = await sandboxExec(engine, proxy.id, { command: ["node", "-e", script], stdin: "", timeoutMs: 190_000, maxOutputBytes: 0 });
  const after = await sandboxResourceOperations(engine).inspect(proxy);
  requireThat(result.exitCode === 0 && after?.state?.running === true);
}
