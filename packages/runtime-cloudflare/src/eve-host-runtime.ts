import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { WorldCore } from "@moinulmoin/eden-world-cloudflare/core";

import {
  EVE_HOST_DEFAULTS,
  EVE_HOST_SLEEP_SNAPSHOT_MARGIN_MS,
  EVE_SCHEDULE_WAKE_LEAD_MS,
  parseEveSleepAfterMs,
  EveHostError,
  assertNonEmpty,
  assertStableOrigin,
  createEveReadinessGate,
  createTrustedEveRequest,
  eveScheduleCronFiresWithin,
  readProtectedRuntimeVariables,
  WORKER_NAME_PATTERN,
  type EveHostContainerEnvironment,
  type EveDeploymentRoute,
  type EveHostForwardingMetadata,
  type EveHostReadinessEvidence,
  type EveScheduleCronEntry,
  isEveWorkflowInternalRoute,
  type EveReadinessGate,
} from "./eve-host.js";

const EVE_CLOUDFLARE_CONTAINERS_CA_PATH =
  "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
const EVE_HOST_STALE_WORKER_REASON = "stale Worker version";
/**
 * How long a request waits for an object that is still on the release before
 * its caller's. A reset object can come back on the old code until Cloudflare
 * has the new version where the object runs: 20 s was seen on 2026-11-20.
 */
const EVE_HOST_RELEASE_WAIT_MS = 30_000;
const EVE_HOST_RELEASE_RETRY_DELAYS_MS = [0, 250, 500, 1_000, 2_000, 4_000];

function isStaleRelease(error: unknown): boolean {
  return error instanceof Error && error.message.includes(EVE_HOST_STALE_WORKER_REASON);
}

function switchingVersions(retryAfterSeconds: number): Response {
  return new Response("Eden is switching versions. Retry the request.\n", {
    status: 503,
    headers: { "retry-after": String(retryAfterSeconds) },
  });
}

/** The release stamp an object uses to place its caller. */
function releaseHeaders(env: EveHostContainerEnvironment): Record<string, string> {
  const release = env.EDEN_EVE_RELEASE_ID ?? env.EDEN_EVE_DEPLOYMENT_ID;
  return {
    ...(release === undefined ? {} : { "x-eden-eve-release-id": release }),
    ...(env.EDEN_EVE_PREVIOUS_RELEASE_ID === undefined
      ? {}
      : { "x-eden-eve-previous-release-id": env.EDEN_EVE_PREVIOUS_RELEASE_ID }),
  };
}

/**
 * Where an object places a caller. It serves its own release and the one it
 * replaced. It resets only for the release that names it as the one it
 * replaces, which proves that caller is newer. Any other release gets a 503,
 * so two releases can never reset each other.
 */
function placeCaller(
  env: EveHostContainerEnvironment,
  headers: Headers,
  caller: string | undefined,
): "current" | "older" | "newer" | "unknown" {
  if (caller === undefined || caller === (env.EDEN_EVE_RELEASE_ID ?? env.EDEN_EVE_DEPLOYMENT_ID)) return "current";
  if (caller === env.EDEN_EVE_PREVIOUS_RELEASE_ID) return "older";
  return headers.get("x-eden-eve-previous-release-id") === (env.EDEN_EVE_RELEASE_ID ?? env.EDEN_EVE_DEPLOYMENT_ID)
    ? "newer"
    : "unknown";
}

/**
 * Sends a request that is safe to repeat (a read) until the object stops
 * resetting for it. An object-wide reset says nothing about whether a request
 * ran, so a write is never sent through here. No try starts after
 * `deadline`; a failed stub can stay broken, so `send` resolves the object
 * anew on every try.
 */
async function sendWhileSwitching(
  send: () => Promise<Response>,
  deadline: number,
  signal?: AbortSignal,
): Promise<Response> {
  const gone = (): boolean => signal?.aborted === true;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await send();
    } catch (error: unknown) {
      if (!isStaleRelease(error)) throw error;
      const left = deadline - Date.now();
      if (left <= 0 || gone()) return switchingVersions(5);
      const delay = EVE_HOST_RELEASE_RETRY_DELAYS_MS[attempt] ?? 4_000;
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(delay, left)));
      // A timer can fire late; the deadline is checked again before the try.
      if (Date.now() > deadline || gone()) return switchingVersions(5);
    }
  }
}

/** A retained version's object could not place this release; see `placeCaller`. */
const EVE_HOST_RETAINED_SWITCHING = new Error("A retained deployment is switching versions.");
/** The container of the replaced image is still running; nothing is served from it. */
const EVE_HOST_OLD_IMAGE_RUNNING = new Error("The container of the replaced image has not stopped.");

type EveWorldNamespace = { idFromName(name: string): unknown; get(id: unknown): { fetch(request: Request): Promise<Response> } };
const worldsOnThisRelease = new WeakSet<EveWorldNamespace>();

/**
 * One read-only request before a World call, bounded by `deadline`. A World
 * object on the release before this one resets itself for it and the call
 * throws. It proves nothing about routes: it only keeps a World call from
 * being the request that meets the reset. The World object answers a GET
 * with 405; only that answer is remembered.
 */
async function nudgeWorld(env: EveHostContainerEnvironment, world: EveWorldNamespace, deadline: number): Promise<Response> {
  if (worldsOnThisRelease.has(world)) return new Response(null, { status: 405 });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await Promise.race([
      world.get(world.idFromName("world")).fetch(
        new Request(new URL("/__eden/world/rpc", env.EVE_PUBLIC_ORIGIN), { headers: releaseHeaders(env) }),
      ),
      new Promise<Response>((resolve) => {
        timer = setTimeout(() => resolve(switchingVersions(5)), Math.max(0, deadline - Date.now()));
      }),
    ]);
    if (response.status === 405) worldsOnThisRelease.add(world);
    return response;
  } finally {
    clearTimeout(timer);
  }
}

function deploymentImages(env: EveHostContainerEnvironment): Record<string, EveDeploymentRoute> {
  const raw = env.EDEN_EVE_DEPLOYMENTS;
  return typeof raw === "string" ? JSON.parse(raw) as Record<string, EveDeploymentRoute> : {};
}

function deploymentInstance(env: EveHostContainerEnvironment, deploymentId: string, base = env.EVE_CONTAINER_INSTANCE_NAME): string {
  if (typeof base !== "string") throw new Error("The Container instance identity is unavailable.");
  // Existing runs used this identity before affinity was introduced.
  return env.EDEN_EVE_DEPLOYMENTS === undefined || deploymentId === "eden-cloudflare" ? base : `${base}:${deploymentId}`;
}

function deploymentRequest(request: Request, deploymentId: string): Request {
  const headers = new Headers(request.headers);
  headers.set("x-eden-eve-deployment-id", deploymentId);
  return new Request(request, { headers });
}

async function sandboxSessionDirectory(sessionId: string): Promise<string> {
  // Eve 0.91.0 and 1.0.0-rc.3 just-bash both use provider identity version 2.
  // Sorting these keys produces ordinary compact JSON. The adjacent braces
  // in Eve's template literal close the interpolation and object separately.
  const identity = JSON.stringify({ sessionId, version: 2 });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 24);
}

const EVE_HOST_IMPORT_SANDBOXES = String.raw`
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { createReadStream } = require("node:fs");
async function digest(file) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}
async function equal(a, b) {
  const [x, y] = await Promise.all([fs.lstat(a), fs.lstat(b)]);
  if (x.isSymbolicLink() || y.isSymbolicLink()) {
    return x.isSymbolicLink() && y.isSymbolicLink() && await fs.readlink(a) === await fs.readlink(b);
  }
  if (x.isDirectory() && y.isDirectory()) {
    const [left, right] = await Promise.all([fs.readdir(a), fs.readdir(b)]);
    left.sort(); right.sort();
    if (left.length !== right.length || left.some((name, i) => name !== right[i])) return false;
    for (const name of left) if (!await equal(path.join(a, name), path.join(b, name))) return false;
    return true;
  }
  return x.isFile() && y.isFile() && x.size === y.size && await digest(a) === await digest(b);
}
async function publish(from, to) {
  // Both paths are on the destination workspace filesystem. Linux performs
  // one atomic directory publication; an existing destination is never replaced.
  const script = "import ctypes,os,sys;libc=ctypes.CDLL(None,use_errno=True);result=libc.renameat2(-100,os.fsencode(sys.argv[1]),-100,os.fsencode(sys.argv[2]),1);err=ctypes.get_errno();sys.exit(0) if result==0 else (_ for _ in ()).throw(OSError(err,os.strerror(err)))";
  const { spawnSync } = require("node:child_process");
  const result = spawnSync("python3", ["-c", script, from, to], { encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    // A racing destination creation is a conflict unless its complete tree
    // is identical. Never merge into or overwrite a live session directory.
    if (!await equal(from, to)) throw new Error(result.stderr || "Atomic sandbox publication failed");
  }
}
(async () => {
  const [stage, root] = process.argv.slice(1);
  const source = path.join(stage, "sessions");
  await fs.mkdir(path.join(root, "sessions"), { recursive: true });
  const pending = [];
  for (const name of await fs.readdir(source)) {
    const from = path.join(source, name);
    const to = path.join(root, "sessions", name);
    let exists = true;
    try { await fs.lstat(to); } catch (error) { if (error.code !== "ENOENT") throw error; exists = false; }
    if (exists) {
      if (!await equal(from, to)) throw new Error("Sandbox import conflicts with an existing target session: " + name);
    } else pending.push([from, to]);
  }
  // Validate every conflict before publishing. Never replace a directory
  // that may belong to a turn already running on the target.
  for (const [from, to] of pending) await publish(from, to);
})().catch(error => { console.error(error.message); process.exitCode = 1; });
`;

/**
 * Cloudflare's durable_object containers expose `/dev/kvm`, which makes Eve
 * versions before 0.83 pick microsandbox at runtime, although Eden's isolated
 * builder prepared just-bash. Hide it to keep those versions' provider
 * selection aligned. Eve 0.83 removed microsandbox and records its provider
 * during build, so no supported Eve release needs the device removal; it stays
 * as a precaution.
 */
const EVE_HOST_ENTRYPOINT = Object.freeze([
  "/bin/sh",
  "-c",
  "unset EVE_DEV VERCEL VERCEL_ENV VERCEL_TARGET_ENV; rm -f /dev/kvm; cd /workspace && exec ./node_modules/.bin/eve start --host 0.0.0.0 --port 8080",
]);

/**
 * The native `ctx.container` surface under `scheduling_policy:
 * "durable_object"`. Declared structurally so the emitted declarations never
 * depend on a specific `@cloudflare/workers-types` revision.
 */
interface EveContainerPort {
  fetch(request: Request): Promise<Response>;
}

/** Structural slice of `ExecProcess` from `@cloudflare/workers-types`. */
interface EveContainerExecProcess {
  readonly exitCode: Promise<number>;
  readonly stdout: ReadableStream | null;
  readonly stderr: ReadableStream | null;
}

interface EveContainerRuntime {
  readonly running: boolean;
  readonly images: Record<string, string | undefined>;
  start(options: {
    readonly image?: string;
    readonly containerSnapshot?: { readonly id: string };
    readonly instance: string;
    readonly enableInternet: boolean;
    readonly env: Record<string, string>;
    readonly entrypoint: readonly string[];
  }): void;
  monitor(): Promise<void>;
  destroy(error?: unknown): Promise<void>;
  inspect(): Promise<{ readonly image?: string } | null>;
  snapshotContainer(options: {
    readonly name: string;
  }): Promise<{ readonly id: string }>;
  setInactivityTimeout(ms: number): Promise<void> | void;
  interceptOutboundHttps(hostname: string, entrypoint: unknown): Promise<void> | void;
  getTcpPort(port: number): EveContainerPort;
  exec(
    command: readonly string[],
    options?: {
      readonly stdin?: ReadableStream;
      readonly stdout?: "pipe" | "ignore";
      readonly stderr?: "pipe" | "ignore" | "combined";
    },
  ): Promise<EveContainerExecProcess>;
}

interface EveContainerContext {
  readonly container?: EveContainerRuntime | undefined;
  readonly storage: {
    get<T>(key: string): Promise<T | undefined> | T | undefined;
    put(key: string, value: unknown): Promise<void> | void;
    delete(key: string): Promise<boolean> | boolean;
    setAlarm(ms: number): Promise<void> | void;
    deleteAlarm(): Promise<void> | void;
    sql?: { exec(query: string): unknown };
    transactionSync?(callback: () => void): unknown;
  };
  readonly exports?: Record<string, unknown> | undefined;
  blockConcurrencyWhile(callback: () => Promise<void>): void | Promise<void>;
}

/** Durable Object storage keys owned by `EveHostDurableContainer`. */
const EVE_HOST_CONTAINER_ACTIVITY_KEY =
  "eden.eve.host.last-activity-at";
const EVE_HOST_CONTAINER_SNAPSHOT_KEY =
  "eden.eve.host.workspace-snapshot";
const EVE_HOST_CONTAINER_SNAPSHOT_ATTEMPTS_KEY =
  "eden.eve.host.snapshot-attempts";
/**
 * The image the current container was started with. `inspect()` reports an
 * empty image for a container restored from a snapshot (and while one is
 * starting), so update detection falls back to this record.
 */
const EVE_HOST_CONTAINER_STARTED_IMAGE_KEY =
  "eden.eve.host.started-image";

/**
 * Sandbox-session carry keys. The meta record names the active carry; its
 * archive streams into `<chunkPrefix>.<carryId>.<index>` values so no single
 * key+value pair approaches the SQLite-backed 2 MiB storage limit and the
 * whole archive never sits in isolate memory (128 MB limit).
 */
const EVE_HOST_SANDBOX_CARRY_KEY = "eden.eve.host.sandbox-carry";
const EVE_HOST_SANDBOX_CARRY_CHUNK_PREFIX = "eden.eve.host.sandbox-carry";
/** The only `/workspace` subtree carried across an image update. */
const EVE_HOST_SANDBOX_CARRY_SOURCE = "/workspace/.eve/sandbox-cache/just-bash";
/**
 * Carry archive limits. `chunkBytes` stays safely under the per-key limit;
 * `maxBytes` caps the compressed archive (tests shrink both).
 */
export const EVE_HOST_CARRY_LIMITS = {
  chunkBytes: 1024 * 1024,
  maxBytes: 1024 * 1024 * 1024,
};

/** Meta record for the active carried sandbox-session archive. */
interface EveStoredSandboxCarry {
  readonly id: string;
  readonly chunks: number;
  readonly bytes: number;
  readonly at: number;
}

/**
 * A required carry can never succeed while the sessions archive exceeds the
 * carry cap, so the sandbox transfer must settle as terminally failed
 * instead of retrying forever.
 */
class EveSandboxCarryLimitError extends Error {
  constructor() {
    super("The imported sandbox carry exceeds the archive limit.");
    this.name = "EveSandboxCarryLimitError";
  }
}

/** When the running container was started; a later start is a higher number. */
const EVE_HOST_CONTAINER_INSTANCE_KEY = "eden.eve.host.container-instance";

/** Snapshot attempts the alarm retries before destroying anyway so a stuck
 * snapshot path never keeps billing alive forever. */
const EVE_HOST_SNAPSHOT_MAX_ATTEMPTS = 3;

interface EveStoredContainerSnapshot {
  readonly id: string;
  readonly image: string;
  readonly at: number;
}

/** Cloudflare rejects a start from a deleted snapshot through `monitor()`
 * with `Snapshot "<id>" was not found.` (observed live 2026-10-22). */
function isMissingContainerSnapshot(error: unknown): boolean {
  return error instanceof Error &&
    /Snapshot ".*" was not found/u.test(error.message);
}

interface EveQueueDeliveryClaim {
  readonly messageId: string;
  readonly attempt: number;
}

type EveSandboxImportResult = "source-export-failed" | "carry-limit-exceeded" | undefined;

interface EveContainerLoopbackNamespace {
  getByName(name: string): {
    loopbackFetch(request: Request, claim?: EveQueueDeliveryClaim, world?: Record<string, string>): Promise<Response>;
    exportSandboxSessions(deploymentId: string, sessionId: string): Promise<Response>;
    importSandboxSessions(sourceDeploymentId: string, deploymentId: string, transferId: string, sessionId: string, world?: Record<string, string>): Promise<EveSandboxImportResult>;
    retire(deploymentId: string): Promise<void>;
  };
}

/** The deployment's single SQLite-backed Workflow World. */
export class EdenWorldDurableObject extends DurableObject<EveHostContainerEnvironment> {
  private readonly core: WorldCore;

  constructor(ctx: DurableObjectState, env: EveHostContainerEnvironment) {
    super(ctx, env);
    this.core = new WorldCore({
      ...(env.EDEN_EVE_DEPLOYMENT_ID === undefined ? {} : { currentDeploymentId: env.EDEN_EVE_DEPLOYMENT_ID }),
      // The published route table is authoritative, including before cleanup
      // has finished fencing and deleting an insecure legacy container.
      isDeploymentRemoved: (id) => env.EDEN_EVE_DEPLOYMENTS !== undefined &&
        id !== env.EDEN_EVE_DEPLOYMENT_ID && deploymentImages(env)[id] === undefined,
      sql: {
        exec: ctx.storage.sql.exec.bind(ctx.storage.sql),
        transactionSync: ctx.storage.transactionSync.bind(ctx.storage),
      },
      waitUntil: (promise) => ctx.waitUntil(promise),
      scheduleAlarm: async (atMs) => {
        if (atMs === null) await ctx.storage.deleteAlarm();
        else await ctx.storage.setAlarm(atMs);
      },
      retireDeployment: async (deploymentId) => {
        if (deploymentId === env.EDEN_EVE_DEPLOYMENT_ID) throw new Error("Cannot retire the current ingress deployment.");
        if (!env.EVE_CONTAINER) throw new Error("The Container namespace is unavailable for retirement.");
        if (env.EDEN_EVE_DEPLOYMENTS === undefined) throw new Error("Cannot retire a deployment without deployment-aware Container routing.");
        const namespace = env.EVE_CONTAINER as EveContainerLoopbackNamespace;
        await namespace.getByName(deploymentInstance(env, deploymentId)).retire(deploymentId);
      },
      delivery: {
        deliver: async (message) => {
          const origin = env.EVE_PUBLIC_ORIGIN;
          const deploymentId = env.EDEN_EVE_DEPLOYMENTS === undefined ? env.EDEN_EVE_DEPLOYMENT_ID! : message.deploymentId ?? "eden-cloudflare";
          let sandboxTransferCompleted = false;
          const settleUnstarted = async (): Promise<void> => {
            const world = env.EDEN_WORLD as {
              getByName(name: string): { deliverySettled(messageId: string, attempt: number): Promise<void> };
            };
            await world.getByName("world").deliverySettled(message.messageId, message.attempt);
          };
          if (typeof origin !== "string") {
            await settleUnstarted();
            throw new Error("The World queue Container identity is unavailable.");
          }
          const namespace = env.EVE_CONTAINER as EveContainerLoopbackNamespace;
          const target = namespace.getByName(deploymentInstance(env, deploymentId));
          if (message.sourceDeploymentId && message.sourceDeploymentId !== deploymentId && message.sandboxSessionId) {
            try {
              const result = await target.importSandboxSessions(message.sourceDeploymentId, deploymentId, message.messageId, message.sandboxSessionId, releaseHeaders(env));
              if (result === "source-export-failed" || result === "carry-limit-exceeded") {
                await settleUnstarted();
                return { ok: false, sandboxTransferFailed: true };
              }
            } catch (error) {
              await settleUnstarted();
              throw error;
            }
            sandboxTransferCompleted = true;
          }
          try {
            const response = await target.loopbackFetch(
              deploymentRequest(new Request(new URL(`/.well-known/workflow/v1/${message.path}`, origin), {
                method: "POST",
                headers: {
                  ...message.headers,
                  "content-type": "application/json",
                  "x-vqs-queue-name": message.queueName,
                  "x-vqs-message-id": message.messageId,
                  "x-vqs-message-attempt": String(message.attempt),
                },
                body: message.body as Uint8Array<ArrayBuffer>,
              }), deploymentId), { messageId: message.messageId, attempt: message.attempt }, releaseHeaders(env),
            );
            // Body transport errors must remain retryable; an HTTP status alone
            // is not an acknowledgement of a streamed Container response.
            const body = await response.text();
            let result: { timeoutSeconds?: number } | null = null;
            try {
              result = JSON.parse(body) as { timeoutSeconds?: number };
            } catch {
              // World-local also accepts successful non-JSON responses.
            }
            const timeout = result?.timeoutSeconds;
            return {
              ok: response.ok && timeout === undefined,
              sandboxTransferCompleted,
              ...(typeof timeout === "number" && timeout >= 0
                ? { retryAfterMs: timeout * 1_000 }
                : {}),
            };
          } catch (error) {
            if (!sandboxTransferCompleted) throw error;
            return { ok: false, sandboxTransferCompleted: true };
          }
        },
      },
    });
    void ctx.blockConcurrencyWhile(async () => this.core.migrate());
  }

  override async fetch(request: Request): Promise<Response> {
    // Cloudflare can keep this object on an earlier release after a deploy,
    // with that release's route table. It resets only for a container of
    // the release that replaced its own; every other caller is served as
    // before.
    if (placeCaller(this.env, request.headers, request.headers.get("x-eden-eve-release-id") ?? undefined) === "newer") {
      this.ctx.abort(EVE_HOST_STALE_WORKER_REASON);
    }
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const result = await this.core.handleRpc(new Uint8Array(await request.arrayBuffer()));
    return new Response(result as Uint8Array<ArrayBuffer>, {
      headers: { "content-type": "application/cbor" },
    });
  }

  deploymentBusy(deploymentId: string, containersEndedBefore?: number): boolean {
    if (containersEndedBefore !== undefined) this.core.containersEnded(deploymentId, containersEndedBefore);
    const activity = this.core.deploymentActivity(deploymentId);
    return activity.activeDeliveries > 0 || activity.unfinishedTransfers > 0;
  }

  deliverySettled(messageId: string, attempt: number): void {
    this.core.deliverySettled(messageId, attempt);
  }

  deliveryStarted(messageId: string, attempt: number, instance: number): void {
    this.core.deliveryStarted(messageId, attempt, instance);
  }

  async controlFetch(request: Request): Promise<Response> {
    const result = await this.core.handleControlRpc(new Uint8Array(await request.arrayBuffer()));
    return new Response(result as Uint8Array<ArrayBuffer>, { headers: { "content-type": "application/cbor" } });
  }

  override async alarm(): Promise<void> {
    await this.core.runAlarm();
  }
}

/**
 * Delivers the container's own HTTPS requests to its public workers.dev
 * origin back into the deployment without crossing the public edge. The
 * Workflow local World posts queue deliveries to `WORKFLOW_LOCAL_BASE_URL`,
 * which must remain the public origin so Eve's externally visible callback
 * URLs stay correct; the DO registers an outbound-HTTPS intercept for that
 * hostname aimed at `EveHostLoopback`, and this function routes the request:
 * non-public hosts egress plainly, `/__eden/world/rpc` reaches the World
 * Durable Object, and local World queue deliveries re-enter the container
 * over its internal port. Cloudflare World queue delivery uses direct DO RPC,
 * so its unauthenticated outbound queue requests remain forbidden.
 */
export async function routeEveOutboundRequest(
  request: Request,
  env: EveHostContainerEnvironment,
  sourceDeploymentId?: string,
  expectedWorldToken?: string,
): Promise<Response> {
  const publicOrigin = env.EVE_PUBLIC_ORIGIN;
  const deploymentId = sourceDeploymentId ?? "eden-cloudflare";
  const instanceName = typeof deploymentId === "string"
    ? deploymentInstance(env, deploymentId) : undefined;
  if (
    typeof publicOrigin !== "string" ||
    typeof instanceName !== "string"
  ) {
    throw new EveHostError(
      "HOST_ORIGIN_UNAVAILABLE",
      "The container loopback identity is unavailable to the outbound handler.",
    );
  }
  assertStableOrigin(publicOrigin);
  assertNonEmpty(instanceName, "Container instance name");
  const hostname = new URL(request.url).hostname;
  if (hostname !== new URL(publicOrigin).hostname) {
    return fetch(request);
  }
  if (new URL(request.url).pathname === "/__eden/world/rpc") {
    const route = deploymentImages(env)[deploymentId];
    if (env.EDEN_EVE_DEPLOYMENTS !== undefined && route === undefined) {
      return new Response("Deployment retired; its sessions ended.", { status: 403 });
    }
    const supplied = request.headers.get("x-eden-world-token") ?? "";
    const encoder = new TextEncoder();
    const expected = encoder.encode(expectedWorldToken ?? "");
    const actual = encoder.encode(supplied);
    const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual(a: ArrayBufferView, b: ArrayBufferView): boolean };
    if (expected.length === 0 || actual.length !== expected.length || !subtle.timingSafeEqual(actual, expected)) {
      return new Response(null, { status: 403 });
    }
    const world = env.EDEN_WORLD as {
      idFromName(name: string): unknown;
      get(id: unknown): { fetch(request: Request): Promise<Response> };
    } | undefined;
    if (world === undefined) return new Response(null, { status: 404 });
    const deadline = Date.now() + EVE_HOST_RELEASE_WAIT_MS;
    const nudge = await sendWhileSwitching(() => nudgeWorld(env, world, deadline), deadline);
    if (nudge.status === 503) return nudge;
    await nudge.body?.cancel();
    const headers = new Headers(request.headers);
    headers.delete("x-eden-eve-release-id");
    headers.delete("x-eden-eve-previous-release-id");
    for (const [name, value] of Object.entries(releaseHeaders(env))) headers.set(name, value);
    try {
      return await world.get(world.idFromName("world")).fetch(new Request(request, { headers }));
    } catch (error: unknown) {
      if (!isStaleRelease(error)) throw error;
      // The World object was reset while this call was in flight. Whether it
      // ran is unknown, so it is not sent again.
      worldsOnThisRelease.delete(world);
      return switchingVersions(1);
    }
  }
  if (env.EDEN_EVE_WORLD_CLOUDFLARE && isEveWorkflowInternalRoute(new URL(request.url).pathname)) {
    return new Response(null, { status: 403 });
  }
  const namespace = env.EVE_CONTAINER as
    | EveContainerLoopbackNamespace
    | undefined;
  if (namespace === undefined) {
    throw new EveHostError(
      "HOST_READINESS_UNPROVEN",
      "The configured Container binding is unavailable to the outbound handler.",
    );
  }
  return namespace.getByName(instanceName).loopbackFetch(deploymentRequest(request, deploymentId!));
}

/**
 * This module is the only Eve-host surface that depends on provider runtime
 * packages. It is bundled into the deployed Worker directory instead of the
 * package's public declaration surface, so plain-Node consumers never load
 * `cloudflare:workers`-dependent code.
 */

/**
 * The WorkerEntrypoint the container's intercepted outbound HTTPS traffic is
 * delivered to (registered by `EveHostDurableContainer` right after every
 * `ctx.container.start()`). Props carry the DO instance name because
 * entrypoint props cannot hold a Fetcher.
 */
export class EveHostLoopback extends WorkerEntrypoint<EveHostContainerEnvironment> {
  override async fetch(request: Request): Promise<Response> {
    const props = this.ctx.props as { deploymentId?: string; expectedWorldToken?: string };
    return routeEveOutboundRequest(request, this.env, props.deploymentId, props.expectedWorldToken);
  }
}

/**
 * The Eve host Durable Object. It drives `ctx.container` directly: the
 * image is selected at `start()` from this Worker version's `images.eve`
 * entry, the writable filesystem is preserved across sleep via a container
 * snapshot, and an update restarts the instance when `inspect()` shows the
 * running image predates the configured one.
 */
export class EveHostDurableContainer extends DurableObject<EveHostContainerEnvironment> {
  /** Evidence is cached only while the container it was proven on keeps running. */
  private readinessEvidence: EveHostReadinessEvidence | undefined;
  /** True once the running container's image was proven to equal `images.eve`. */
  private imageVerified = false;
  /**
   * Bumped whenever the Container stops or is reset. Readiness work captures
   * the epoch it started under and may only cache evidence if no stop
   * happened in between.
   */
  private readinessEpoch = 0;
  private monitorAttached = false;
  /** Serializes sandbox-session carry-outs on this Durable Object instance. */
  private carryOutQueue: Promise<void> = Promise.resolve();
  /** True only while the last start was fresh from `images.eve`, not a snapshot. */
  private pendingCarryRestore = false;
  /** True while the current container start came from a stored snapshot. */
  private startedFromSnapshot = false;
  /** Shared single-flight carry restore for the current container generation. */
  private carryRestorePromise: Promise<void> | undefined;
  private readonly envVars: Record<string, string>;
  private readonly sleepAfterMs: number;
  private readonly readiness: EveReadinessGate;
  private deploymentId: string | undefined;
  private readonly imports = new Map<string, Promise<EveSandboxImportResult>>();
  private importQueue: Promise<void> = Promise.resolve();
  private activeExports = 0;
  private activeDeliveries = 0;
  private activeForwarding = 0;
  /** Counts `touchActivity` calls, so a stop can tell that one happened. */
  private activityCount = 0;
  private schedulerRoleReconcile: Promise<void> | undefined;
  private imageReconcile: Promise<void> | undefined;
  private retainedFences: Promise<void> | undefined;
  private readonly deliveryClaims = new Map<EveQueueDeliveryClaim, { generation: number; fail(error: Error): void }>();

  private async identifyDeployment(requested?: string): Promise<string> {
    const affinity = this.env.EDEN_EVE_DEPLOYMENTS !== undefined;
    let stored = affinity ? this.deploymentId ?? await this.ctx.storage.get<string>("eden.eve.host.deployment-id") : undefined;
    const namespace = this.env.EVE_CONTAINER as DurableObjectNamespace;
    const legacy = affinity && this.ctx.id.equals(namespace.idFromName(this.env.EVE_CONTAINER_INSTANCE_NAME!));
    if (legacy && stored !== undefined && stored !== "eden-cloudflare" && deploymentImages(this.env)[stored] === undefined) stored = undefined;
    const named = affinity && !legacy
      ? Object.keys(deploymentImages(this.env)).find((id) =>
        this.ctx.id.equals(namespace.idFromName(deploymentInstance(this.env, id))))
      : undefined;
    const owner = affinity ? (legacy ? "eden-cloudflare" : named) : this.env.EDEN_EVE_DEPLOYMENT_ID;
    const id = affinity ? requested ?? stored ?? owner : owner;
    if (affinity && (owner === undefined || id !== owner)) {
      throw new Error("The Container deployment identity does not match its instance name.");
    }
    if (!id || (stored !== undefined && stored !== id)) {
      throw new Error("The Container deployment identity does not match its persisted owner.");
    }
    const record = deploymentImages(this.env)[id];
    if (affinity && record === undefined) {
      throw new Error(`Deployment ${id} has been retired; its sessions ended. Start a new session.`);
    }
    if (stored === undefined) await this.ctx.storage.put("eden.eve.host.deployment-id", id);
    this.deploymentId = id;
    this.envVars.EDEN_EVE_DEPLOYMENT_ID = id;
    this.envVars.EDEN_EVE_RELEASE_ID = record?.releaseId ?? this.env.EDEN_EVE_RELEASE_ID ?? id;
    this.envVars.EVE_SCHEDULES_DISABLED = id === this.env.EDEN_EVE_DEPLOYMENT_ID ? "false" : "true";
    this.envVars.EDEN_EVE_GENERATION_ID = record?.generationId ?? this.env.EDEN_EVE_GENERATION_ID!;
    if (record?.runtimeRevisionHandle !== undefined) {
      this.envVars.EDEN_EVE_RUNTIME_REVISION = record.runtimeRevisionHandle;
    } else {
      delete this.envVars.EDEN_EVE_RUNTIME_REVISION;
    }
    return id;
  }

  private async fenceRetainedSchedules(): Promise<void> {
    if (this.deploymentId !== this.env.EDEN_EVE_DEPLOYMENT_ID) return;
    this.retainedFences ??= (async () => {
      const namespace = this.env.EVE_CONTAINER as EveContainerNamespace;
      for (const id of Object.keys(deploymentImages(this.env))) {
        if (id === this.deploymentId) continue;
        const request = new Request(new URL("/__eden/internal/fence-schedules", this.env.EVE_PUBLIC_ORIGIN), {
          headers: { "x-eden-eve-deployment-id": id, ...releaseHeaders(this.env) },
        });
        // One try: a retained object still on the old release resets itself
        // and this throws, and the Worker that owns the request waits.
        const response = await namespace.getByName(deploymentInstance(this.env, id)).fetch(request);
        if (response.status === 503) throw EVE_HOST_RETAINED_SWITCHING;
        if (!response.ok) throw new Error(`Cannot fence schedules on retained deployment ${id}.`);
        await response.body?.cancel();
      }
    })().catch((error) => { this.retainedFences = undefined; throw error; });
    await this.retainedFences;
  }

  /**
   * What arrived at this object since `activityCount` was `seen`. A World
   * answer may be older than that, so check this after it, right before a stop.
   */
  private activeSince(seen: number): boolean {
    return this.activityCount !== seen || this.activeDeliveries > 0 || this.activeExports > 0 || this.imports.size > 0;
  }

  private async deploymentBusy(deploymentId: string): Promise<boolean> {
    if (this.activeSince(this.activityCount)) return true;
    return this.env.EDEN_EVE_WORLD_CLOUDFLARE ? this.worldBusy(deploymentId) : false;
  }

  /**
   * Asks the World for unfinished work, telling it which container starts are
   * over so that it stops counting what they were running. A running container
   * with no recorded start proves nothing.
   */
  private async worldBusy(deploymentId: string): Promise<boolean> {
    const last = await this.ctx.storage.get<number>(EVE_HOST_CONTAINER_INSTANCE_KEY);
    const endedBefore = this.containerRuntime()?.running ? last : Math.max(Date.now(), (last ?? 0) + 1);
    const world = this.env.EDEN_WORLD as { getByName(name: string): { deploymentBusy(deploymentId: string, containersEndedBefore?: number): Promise<boolean> } };
    return world.getByName("world").deploymentBusy(deploymentId, endedBefore);
  }

  private async reconcileSchedulerRole(): Promise<void> {
    const runtime = this.containerRuntime();
    if (this.deploymentId !== this.env.EDEN_EVE_DEPLOYMENT_ID || !runtime?.running) return;
    if (await this.ctx.storage.get<boolean>("eden.eve.host.started-schedules-disabled") !== true) return;
    this.schedulerRoleReconcile ??= (async () => {
      await this.ctx.storage.put("eden.eve.host.scheduler-fence-pending", true);
      const canRestart = async (): Promise<boolean> => {
        // Requests waiting for this restart count as deliveries, not as forwarding.
        const active = (): boolean => this.activeForwarding > 0 || this.activeExports > 0 || this.imports.size > 0;
        if (active()) return false;
        if (!this.env.EDEN_EVE_WORLD_CLOUDFLARE) return true;
        return !await this.worldBusy(this.deploymentId!) && !active();
      };
      if (!await canRestart()) {
        throw new EveHostError("HOST_READINESS_UNPROVEN", "Scheduler promotion awaits active retained deployment work.");
      }
      const snapshot = await runtime.snapshotContainer({ name: "eden-workspace" });
      const image = (await runtime.inspect().catch(() => null))?.image ||
        await this.ctx.storage.get<string>(EVE_HOST_CONTAINER_STARTED_IMAGE_KEY) || this.expectedImage(runtime);
      if (!image) throw new Error("Cannot identify the scheduler promotion snapshot image.");
      await this.ctx.storage.put(EVE_HOST_CONTAINER_SNAPSHOT_KEY, { id: snapshot.id, image, at: Date.now() } satisfies EveStoredContainerSnapshot);
      if (!await canRestart()) {
        throw new EveHostError("HOST_READINESS_UNPROVEN", "Scheduler promotion awaits active retained deployment work.");
      }
      await runtime.destroy(new Error("scheduler-role-promotion"));
      const stoppedAt = Date.now();
      while (runtime.running && Date.now() - stoppedAt < 10_000) {
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      }
      if (runtime.running) {
        throw new EveHostError("HOST_READINESS_UNPROVEN", "The previous scheduler process has not stopped.");
      }
      this.recordContainerStopped();
    })().finally(() => { this.schedulerRoleReconcile = undefined; });
    await this.schedulerRoleReconcile;
  }

  private expectedImage(runtime: EveContainerRuntime): string | undefined {
    const id = this.deploymentId;
    if (id === undefined) throw new Error("Container deployment identity has not been resolved.");
    const record = deploymentImages(this.env)[id];
    if (this.env.EDEN_EVE_DEPLOYMENTS !== undefined && record === undefined) throw new Error(`Deployment ${id} has no retained Container image.`);
    return runtime.images[record?.image ?? "eve"];
  }

  constructor(
    ctx: DurableObjectState,
    env: EveHostContainerEnvironment,
  ) {
    super(ctx, env);
    const publicOrigin = env.EVE_PUBLIC_ORIGIN;
    const deploymentId = env.EDEN_EVE_DEPLOYMENT_ID;
    const generationId = env.EDEN_EVE_GENERATION_ID;
    if (
      publicOrigin === undefined ||
      deploymentId === undefined ||
      generationId === undefined
    ) {
      throw new EveHostError(
        "HOST_ORIGIN_UNAVAILABLE",
        "The verified public origin and deployment identity must exist before Eve starts.",
      );
    }
    assertStableOrigin(publicOrigin);
    assertNonEmpty(deploymentId, "deployment identity");
    const runtimeEnv = readProtectedRuntimeVariables(env);
    this.envVars = {
      ...runtimeEnv,
      HOST: "0.0.0.0",
      NITRO_HOST: "0.0.0.0",
      PORT: String(EVE_HOST_DEFAULTS.internalPort),
      NITRO_PORT: String(EVE_HOST_DEFAULTS.internalPort),
      NODE_ENV: "production",
      WORKFLOW_LOCAL_BASE_URL: publicOrigin,
      EDEN_EVE_DEPLOYMENT_ID: deploymentId,
      ...(env.EDEN_EVE_WORLD_CLOUDFLARE
        ? {
            EDEN_WORLD_URL: `${publicOrigin}/__eden/world/rpc`,
            CBOR_NATIVE_ACCELERATION_DISABLED: "true",
          }
        : {}),
      EDEN_EVE_GENERATION_ID: generationId,
      // Trust the runtime-mounted Cloudflare Containers CA so the intercepted
      // HTTPS deliveries to the public origin below complete TLS.
      NODE_EXTRA_CA_CERTS: EVE_CLOUDFLARE_CONTAINERS_CA_PATH,
      ...(env.EDEN_EVE_RUNTIME_REVISION === undefined
        ? {}
        : { EDEN_EVE_RUNTIME_REVISION: env.EDEN_EVE_RUNTIME_REVISION }),
    };
    this.sleepAfterMs = parseEveSleepAfterMs(
      env.EDEN_EVE_CONTAINER_SLEEP_AFTER ?? EVE_HOST_DEFAULTS.sleepAfter,
    );
    this.readiness = createEveReadinessGate({
      start: async () => {
        await this.ensureContainerStarted();
      },
      healthFetch: (request) => {
        const container = this.containerRuntime();
        if (container === undefined) {
          throw new EveHostError(
            "HOST_READINESS_UNPROVEN",
            "The Container runtime is unavailable.",
          );
        }
        const url = new URL(request.url);
        return container
          .getTcpPort(EVE_HOST_DEFAULTS.internalPort)
          .fetch(
            new Request(`http://container${url.pathname}${url.search}`, request),
          );
      },
    });
    const runtime = this.containerRuntime();
    if (runtime?.running === true) {
      // DO restarts lose the inactivity timeout; the monitor for this
      // container generation is also gone, so both are re-attached here.
      this.ctx.blockConcurrencyWhile(async () => {
        if (env.EDEN_EVE_DEPLOYMENTS !== undefined) {
          const stored = await this.ctx.storage.get<string>("eden.eve.host.deployment-id");
          const namespace = env.EVE_CONTAINER as DurableObjectNamespace;
          const owner = stored ?? (this.ctx.id.equals(namespace.idFromName(env.EVE_CONTAINER_INSTANCE_NAME!)) ? "eden-cloudflare" : undefined);
          // This release has no route for the owner. That is true of a
          // retired version, and also of a newer version when Cloudflare
          // wakes the object on the release before. It proves neither, so
          // nothing is stopped here: `retire` stops a retired container.
          if (owner === undefined || deploymentImages(env)[owner] !== undefined) {
            await this.identifyDeployment();
            await this.registerLoopbackIntercept(runtime);
          }
        }
        await runtime.setInactivityTimeout(this.inactivityTimeoutMs);
        this.attachMonitor(runtime);
      });
    }
  }

  private containerRuntime(): EveContainerRuntime | undefined {
    return (this.ctx as EveContainerContext).container;
  }

  /** Container lifetime the platform keeps after the DO goes inactive: long
   * enough for the idle alarm to snapshot first, within Cloudflare's 6 h cap. */
  private get inactivityTimeoutMs(): number {
    return this.sleepAfterMs + EVE_HOST_SLEEP_SNAPSHOT_MARGIN_MS;
  }

  private attachMonitor(runtime: EveContainerRuntime): void {
    if (this.monitorAttached) return;
    this.monitorAttached = true;
    const generation = this.readinessEpoch;
    runtime.monitor().then(
      () => {
        if (generation !== this.readinessEpoch) return;
        this.monitorAttached = false;
        this.recordContainerStopped();
      },
      (error: unknown) => {
        if (generation !== this.readinessEpoch) return;
        this.monitorAttached = false;
        if (this.startedFromSnapshot && isMissingContainerSnapshot(error)) {
          // Cloudflare deletes a snapshot 30 days after it was created or
          // last restored, and a start from it never runs. Forget it and keep
          // the in-flight readiness attempt: its next start uses the image and
          // restores the carried conversation files instead.
          this.startedFromSnapshot = false;
          console.error(
            "The Eve workspace snapshot no longer exists; starting from the image.",
          );
          void this.ctx.storage.delete(EVE_HOST_CONTAINER_SNAPSHOT_KEY);
          return;
        }
        this.recordContainerStopped();
      },
    );
  }

  private recordContainerStopped(): void {
    this.readinessEpoch += 1;
    this.monitorAttached = false;
    for (const [claim, pending] of this.deliveryClaims) {
      if (pending.generation !== this.readinessEpoch - 1) continue;
      this.deliveryClaims.delete(claim);
      pending.fail(new Error("The Container generation stopped before its queue delivery completed."));
      this.ctx.waitUntil(this.settleQueueDelivery(claim));
    }
    this.readinessEvidence = undefined;
    this.imageVerified = false;
    this.pendingCarryRestore = false;
    this.carryRestorePromise = undefined;
    this.readiness.reset();
  }

  /** Routes the container's own requests to its public origin back inside. */
  private async registerLoopbackIntercept(
    runtime: EveContainerRuntime,
  ): Promise<void> {
    const exportsMap = (this.ctx as EveContainerContext).exports;
    const entryFactory = exportsMap?.["EveHostLoopback"];
    if (typeof entryFactory !== "function") return;
    const entrypoint = (
      entryFactory as (options: {
        props: Record<string, string>;
      }) => unknown
    )({ props: {
      deploymentId: await this.identifyDeployment(),
      expectedWorldToken: await this.ctx.storage.get<string>("eden.eve.host.world-token") ?? "",
    } });
    await runtime.interceptOutboundHttps(
      new URL(this.env.EVE_PUBLIC_ORIGIN ?? "").hostname,
      entrypoint,
    );
  }

  /**
   * Records request activity and arms the sleep alarm at
   * `lastActivityAt + sleepAfter`. The alarm — not the inactivity timeout —
   * is what snapshots the writable filesystem before the container stops.
   */
  private async touchActivity(): Promise<void> {
    const now = Date.now();
    this.activityCount += 1;
    await this.ctx.storage.put(EVE_HOST_CONTAINER_ACTIVITY_KEY, now);
    const fencing = await this.ctx.storage.get<boolean>("eden.eve.host.scheduler-fence-pending") === true;
    await this.ctx.storage.setAlarm(fencing ? now : now + this.sleepAfterMs);
  }

  /**
   * Starts the container when it is not running. A stored workspace snapshot
   * is restored only when it was captured from the exact image this Worker
   * version configures — restoring an older snapshot silently runs the
   * previous image — so after an image update the container starts fresh and
   * the readiness path restores the carried sandbox sessions instead.
   */
  private async ensureContainerStarted(): Promise<void> {
    const runtime = this.containerRuntime();
    if (runtime === undefined) {
      throw new EveHostError(
        "HOST_READINESS_UNPROVEN",
        "The Container runtime is unavailable on this Durable Object.",
      );
    }
    if (runtime.running) return;
    const expectedImage = this.expectedImage(runtime);
    if (expectedImage === undefined) {
      throw new EveHostError(
        "HOST_READINESS_UNPROVEN",
        "The configured Container image is unavailable to this Worker version.",
      );
    }
    const storedSnapshot = await this.ctx.storage.get<EveStoredContainerSnapshot>(
      EVE_HOST_CONTAINER_SNAPSHOT_KEY,
    );
    const snapshotId = storedSnapshot !== undefined &&
        storedSnapshot.image === expectedImage
      ? storedSnapshot.id
      : undefined;
    // Persist the fresh-start restore obligation before the process exists:
    // a DO replacement must not mistake a partially restored process for ready.
    if (snapshotId === undefined) {
      await this.ctx.storage.put("eden.eve.host.restore-pending", globalThis.crypto.randomUUID());
    } else {
      await this.ctx.storage.delete("eden.eve.host.restore-pending");
    }
    await this.ctx.storage.put("eden.eve.host.started-schedules-disabled", this.envVars.EVE_SCHEDULES_DISABLED === "true");
    const worldToken = globalThis.crypto.randomUUID();
    await this.ctx.storage.put("eden.eve.host.world-token", worldToken);
    this.envVars.EDEN_WORLD_TOKEN = worldToken;
    // Both start sources run `expectedImage` (a snapshot is only restored
    // from that image). Recorded before the start, so a request that inspects
    // the new container before it reports its image does not replace it.
    await this.ctx.storage.put(EVE_HOST_CONTAINER_STARTED_IMAGE_KEY, expectedImage);
    const previousInstance = await this.ctx.storage.get<number>(EVE_HOST_CONTAINER_INSTANCE_KEY);
    runtime.start({
      ...(snapshotId === undefined
        ? { image: expectedImage }
        : { containerSnapshot: { id: snapshotId } }),
      instance: EVE_HOST_DEFAULTS.instance,
      enableInternet: true,
      env: this.envVars,
      entrypoint: EVE_HOST_ENTRYPOINT,
    });
    console.log("eden.container.start", JSON.stringify({
      deploymentId: this.deploymentId, image: expectedImage,
      source: snapshotId === undefined ? "image" : "snapshot",
    }));
    // Set before any await: a failure below makes the readiness retry see a
    // running container and skip this method, so the restore must already be
    // pending. A start from the configured image (an update) has no sandbox
    // sessions yet; a same-image snapshot wake already contains them.
    this.pendingCarryRestore = snapshotId === undefined;
    this.startedFromSnapshot = snapshotId !== undefined;
    // No await since the start, so nothing can forward to this container
    // under the previous number.
    await this.ctx.storage.put(EVE_HOST_CONTAINER_INSTANCE_KEY, Math.max(Date.now(), (previousInstance ?? 0) + 1));
    // A fresh process receives the retained scheduler fence even when its
    // filesystem came from a snapshot of the formerly-current deployment.
    await this.ctx.storage.delete("eden.eve.host.scheduler-fence-pending");
    // Intercepts do not survive a container start and late registration lags;
    // register inside the same block before readiness polling.
    await this.registerLoopbackIntercept(runtime);
    this.attachMonitor(runtime);
    await runtime.setInactivityTimeout(this.inactivityTimeoutMs);
  }

  /**
   * Replaces the running container when it still serves a pre-update image:
   * this Worker version's `images.eve` is selected at `start()`, so an
   * in-place update must stop the stale instance itself. `inspect()` reports
   * an empty image for a snapshot-restored container, so the image recorded
   * at start stands in for it.
   */
  private async reconcileRunningImage(): Promise<void> {
    // One replacement at a time: a second caller that judged the old
    // container would otherwise destroy the new one the first just started.
    this.imageReconcile ??= this.replaceStaleImage().finally(() => { this.imageReconcile = undefined; });
    await this.imageReconcile;
  }

  private async replaceStaleImage(): Promise<void> {
    if (this.imageVerified) return;
    const runtime = this.containerRuntime();
    if (runtime === undefined || !runtime.running) return;
    const expectedImage = this.expectedImage(runtime);
    let info: { readonly image?: string } | null;
    try {
      info = await runtime.inspect();
    } catch {
      info = null;
    }
    const runningImage = info?.image !== undefined && info.image !== ""
      ? info.image
      : await this.ctx.storage.get<string>(EVE_HOST_CONTAINER_STARTED_IMAGE_KEY);
    if (runningImage === expectedImage) {
      this.imageVerified = true;
      return;
    }
    this.recordContainerStopped();
    // The stale container's conversation sandboxes must survive the update:
    // stream them into Durable Object storage before the destroy makes the
    // container unreachable. A failed carry still lets the update proceed.
    try {
      await this.carrySandboxSessionsOut(runtime);
    } catch (error: unknown) {
      console.error(
        "The Eve sandbox session carry failed before the image update:",
        error instanceof Error ? error.message : "unknown",
      );
    }
    await runtime.destroy();
    const stoppedAt = Date.now();
    while (runtime.running && Date.now() - stoppedAt < 10_000) {
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
    // Readiness would find the old container running and pass on it.
    if (runtime.running) throw EVE_HOST_OLD_IMAGE_RUNNING;
  }

  /**
   * Streams `/workspace/.eve/sandbox-cache/just-bash/sessions` — every
   * conversation's sandbox files and metadata — into Durable Object storage,
   * so a fresh container started by an image update can restore them. Not
   * carried: templates and the rest of `/workspace`, which come from the new
   * image. One carry runs at a time on this Durable Object; a failure never
   * blocks the destroy that follows and leaves the previous carry intact.
   */
  private carrySandboxSessionsOut(
    runtime: EveContainerRuntime,
    required = false,
  ): Promise<void> {
    const run = this.carryOutQueue.then(() =>
      this.carrySandboxSessionsOutNow(runtime, required)
    );
    this.carryOutQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async carrySandboxSessionsOutNow(
    runtime: EveContainerRuntime,
    required = false,
  ): Promise<void> {
    const previous = await this.ctx.storage.get<EveStoredSandboxCarry>(
      EVE_HOST_SANDBOX_CARRY_KEY,
    );
    const carryId = globalThis.crypto.randomUUID();
    const chunkPrefix = `${EVE_HOST_SANDBOX_CARRY_CHUNK_PREFIX}.${carryId}.`;
    const writtenChunkKeys: string[] = [];
    const discardWrittenChunks = async (): Promise<void> => {
      for (const key of writtenChunkKeys) await this.ctx.storage.delete(key);
    };
    const exec = await runtime.exec(
      [
        "sh",
        "-c",
        // No sessions directory exits 0 with no bytes (nothing to carry); a
        // tar failure must surface as a non-zero exit so the previous carry
        // is kept instead of being replaced by a partial archive.
        `if [ -d ${EVE_HOST_SANDBOX_CARRY_SOURCE}/sessions ]; then cd ${EVE_HOST_SANDBOX_CARRY_SOURCE} && tar -czf - sessions; fi`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const buffered: Uint8Array[] = [];
    let bufferedBytes = 0;
    let chunks = 0;
    let bytes = 0;
    const flushOnce = async (): Promise<void> => {
      if (bufferedBytes === 0) return;
      const size = Math.min(bufferedBytes, EVE_HOST_CARRY_LIMITS.chunkBytes);
      const value = new Uint8Array(size);
      let offset = 0;
      while (offset < size) {
        const part = buffered[0];
        if (part === undefined) break;
        const take = Math.min(part.byteLength, size - offset);
        value.set(
          take === part.byteLength ? part : part.subarray(0, take),
          offset,
        );
        offset += take;
        if (take === part.byteLength) buffered.shift();
        else buffered[0] = part.subarray(take);
      }
      bufferedBytes -= size;
      const key = `${chunkPrefix}${chunks}`;
      writtenChunkKeys.push(key);
      await this.ctx.storage.put(key, value);
      chunks += 1;
      bytes += value.byteLength;
    };
    const flushBufferedChunks = async (): Promise<void> => {
      while (bufferedBytes >= EVE_HOST_CARRY_LIMITS.chunkBytes) {
        await flushOnce();
      }
    };
    try {
      const stdout = exec.stdout;
      if (stdout === null) throw new Error("the exec stdout was not piped");
      const reader = stdout.getReader();
      let overflowed = false;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value === undefined) continue;
        buffered.push(value);
        bufferedBytes += value.byteLength;
        if (bytes + bufferedBytes > EVE_HOST_CARRY_LIMITS.maxBytes) {
          overflowed = true;
          break;
        }
        await flushBufferedChunks();
      }
      await reader.cancel().catch(() => undefined);
      if (overflowed) {
        await discardWrittenChunks();
        if (required) throw new EveSandboxCarryLimitError();
        console.error(
          `The Eve sandbox session carry exceeded ${EVE_HOST_CARRY_LIMITS.maxBytes} compressed bytes; keeping the previous carry.`,
        );
        return;
      }
      await flushOnce();
    } catch (error: unknown) {
      await discardWrittenChunks();
      throw error;
    }
    let exitCode = -1;
    try {
      exitCode = await exec.exitCode;
    } catch {
      exitCode = -1;
    }
    if (exitCode !== 0) {
      await discardWrittenChunks();
      if (required) throw new Error(`The imported sandbox carry failed with exit code ${exitCode}.`);
      console.error(
        `The Eve sandbox session carry failed with exit code ${exitCode}; keeping the previous carry.`,
      );
      return;
    }
    if (bytes === 0) {
      // No sessions directory in this container (nothing to carry); keep any
      // previous carry as the restore source.
      return;
    }
    await this.ctx.storage.put(EVE_HOST_SANDBOX_CARRY_KEY, {
      id: carryId,
      chunks,
      bytes,
      at: Date.now(),
    } satisfies EveStoredSandboxCarry);
    if (previous !== undefined) {
      for (let index = 0; index < previous.chunks; index += 1) {
        await this.ctx.storage.delete(
          `${EVE_HOST_SANDBOX_CARRY_CHUNK_PREFIX}.${previous.id}.${index}`,
        );
      }
    }
  }

  /**
   * Single restore per fresh container generation, shared by every
   * concurrent readiness caller: the first caller starts it, everyone awaits
   * the same promise, and no request is forwarded before it settles.
   */
  private async restoreCarriedSandboxSessions(): Promise<void> {
    const restoreGeneration = await this.ctx.storage.get<string>("eden.eve.host.restore-pending");
    if (!this.pendingCarryRestore && restoreGeneration === undefined) return;
    const required = await this.ctx.storage.get<boolean>("eden.eve.host.has-imported-sandboxes") === true;
    this.carryRestorePromise ??= this.carrySandboxSessionsIn(required);
    try { await this.carryRestorePromise; } catch (error) {
      this.carryRestorePromise = undefined;
      throw error;
    }
    if (restoreGeneration !== undefined &&
      await this.ctx.storage.get<string>("eden.eve.host.restore-pending") === restoreGeneration) {
      await this.ctx.storage.delete("eden.eve.host.restore-pending");
    }
    this.pendingCarryRestore = false;
  }

  /**
   * Extracts the carried sandbox sessions into a container that started
   * fresh from `images.eve`. The archive streams chunk by chunk from Durable
   * Object storage through exec stdin, so it never sits in isolate memory. A
   * failure is logged and swallowed: the agent still serves, only the
   * carried files are missing.
   */
  private async carrySandboxSessionsIn(required = false): Promise<void> {
    try {
      const carry = await this.ctx.storage.get<EveStoredSandboxCarry>(
        EVE_HOST_SANDBOX_CARRY_KEY,
      );
      if (carry === undefined) {
        if (required) throw new Error("The imported sandbox carry is missing.");
        return;
      }
      let nextChunk = 0;
      const archive = new ReadableStream<Uint8Array>({
        pull: async (controller) => {
          if (nextChunk >= carry.chunks) {
            controller.close();
            return;
          }
          const chunk = await this.ctx.storage.get<Uint8Array>(
            `${EVE_HOST_SANDBOX_CARRY_CHUNK_PREFIX}.${carry.id}.${nextChunk}`,
          );
          const index = nextChunk;
          nextChunk += 1;
          if (chunk === undefined) {
            controller.error(
              new Error(`The sandbox carry chunk ${index} is missing.`),
            );
            return;
          }
          controller.enqueue(chunk);
        },
      });
      const runtime = this.containerRuntime();
      if (runtime === undefined) {
        throw new Error("the Container runtime is unavailable");
      }
      const restoreGeneration = await this.ctx.storage.get<string>("eden.eve.host.restore-pending");
      const stageId = await sandboxSessionDirectory(restoreGeneration ?? carry.id);
      const stage = `${EVE_HOST_SANDBOX_CARRY_SOURCE}/.eden-restores/${stageId}`;
      const exec = await runtime.exec(
        [
          "sh",
          "-c",
          required
            ? `rm -rf ${stage} && mkdir -p ${stage} && tar -xzf - -C ${stage}`
            : `mkdir -p ${EVE_HOST_SANDBOX_CARRY_SOURCE} && tar -xzf - -C ${EVE_HOST_SANDBOX_CARRY_SOURCE}`,
        ],
        { stdin: archive, stderr: "pipe" },
      );
      let exitCode = -1;
      try {
        exitCode = await exec.exitCode;
      } catch {
        exitCode = -1;
      }
      if (exitCode !== 0) throw new Error(`The sandbox restore failed with exit code ${exitCode}.`);
      if (required) {
        const publish = await runtime.exec(
          ["node", "-e", EVE_HOST_IMPORT_SANDBOXES, stage, EVE_HOST_SANDBOX_CARRY_SOURCE],
          { stdout: "ignore", stderr: "pipe" },
        );
        const error = publish.stderr === null ? "" : await new Response(publish.stderr).text();
        if (await publish.exitCode !== 0) throw new Error(`The imported sandbox restore publication failed: ${error}`);
        const cleanup = await runtime.exec(["rm", "-rf", stage], { stdout: "ignore", stderr: "ignore" });
        await cleanup.exitCode;
      }
      await this.ctx.storage.delete("eden.eve.host.sandbox-restore-failed");
    } catch (error: unknown) {
      await this.ctx.storage.put("eden.eve.host.sandbox-restore-failed", true);
      if (required) throw error;
      console.error(
        "The Eve sandbox session restore failed; the agent serves without the carried files:",
        error instanceof Error ? error.message : "unknown",
      );
    }
  }

  async ensureEveReady(
    signal: AbortSignal = new AbortController().signal,
    requireSchedulerRole = true,
  ): Promise<EveHostReadinessEvidence> {
    await this.identifyDeployment();
    await this.fenceRetainedSchedules();
    if (requireSchedulerRole) await this.reconcileSchedulerRole();
    await this.reconcileRunningImage();
    if (this.readinessEvidence !== undefined) {
      return this.readinessEvidence;
    }
    const epoch = this.readinessEpoch;
    const evidence = await this.readiness(signal);
    if (epoch === this.readinessEpoch) {
      // Restore carried sandbox sessions while still inside the single-flight
      // readiness path, before evidence is cached: every fetch and loopback
      // request waits on this evidence, so nothing reaches Eve first.
      await this.restoreCarriedSandboxSessions();
      this.readinessEvidence = evidence;
      // Readiness under this Worker version proves the running container
      // serves `images.eve`: it was either verified by inspect() or freshly
      // started from the configured image above.
      this.imageVerified = true;
    }
    return evidence;
  }

  override async fetch(request: Request): Promise<Response> {
    const requestDeploymentId =
      request.headers.get("x-eden-eve-deployment-id") ?? undefined;
    const requestedRelease = request.headers.get("x-eden-eve-release-id") ?? requestDeploymentId;
    const caller = placeCaller(this.env, request.headers, requestedRelease);
    if (caller === "newer") this.ctx.abort(EVE_HOST_STALE_WORKER_REASON);
    if (caller === "unknown") return switchingVersions(5);
    const olderCaller = caller === "older";
    // A Worker of the release this one replaced is still serving while
    // Cloudflare switches versions. It is served only as the deployment it
    // names: with affinity, one this release still routes (the same one after
    // a same-version update, the kept one after an Eve upgrade); without
    // affinity every release is its own deployment, so it never is. Otherwise
    // the client retries and reaches the new Worker.
    if (olderCaller && requestDeploymentId !== undefined && (this.env.EDEN_EVE_DEPLOYMENTS === undefined
      ? requestDeploymentId !== this.env.EDEN_EVE_DEPLOYMENT_ID
      : deploymentImages(this.env)[requestDeploymentId] === undefined)) {
      return switchingVersions(1);
    }
    await this.identifyDeployment(requestDeploymentId);
    if (new URL(request.url).pathname === "/__eden/internal/fence-schedules") {
      if (this.deploymentId !== this.env.EDEN_EVE_DEPLOYMENT_ID) {
        await this.ctx.storage.put("eden.eve.host.scheduler-fence-pending", true);
        await this.ctx.storage.setAlarm(Date.now());
      }
      return new Response(null, { status: 204 });
    }
    let response: Response;
    try {
      response = await this.forwardToEve(request);
    } catch (error: unknown) {
      if (error !== EVE_HOST_RETAINED_SWITCHING && error !== EVE_HOST_OLD_IMAGE_RUNNING) throw error;
      return switchingVersions(5);
    }
    // Reporting the verified start back lets deploy health-gate promotion on
    // the served container actually running this generation's image: the
    // header echoes only when the running container's image equals this
    // Worker version's configured image and the request names this
    // deployment.
    if (
      requestDeploymentId !== undefined &&
      requestDeploymentId === this.deploymentId &&
      !olderCaller &&
      this.readinessEvidence !== undefined &&
      this.imageVerified
    ) {
      const headers = new Headers(response.headers);
      headers.set("x-eden-eve-started-deployment", this.env.EDEN_EVE_RELEASE_ID ?? requestDeploymentId);
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
    return response;
  }

  async retire(deploymentId: string): Promise<void> {
    // World routes the fenced target to its named DO. Retirement must not
    // restore or trust a stored owner left by an earlier retirement attempt.
    const removed = this.env.EDEN_EVE_DEPLOYMENTS !== undefined &&
      deploymentId !== this.env.EDEN_EVE_DEPLOYMENT_ID && deploymentImages(this.env)[deploymentId] === undefined;
    const namespace = this.env.EVE_CONTAINER as DurableObjectNamespace;
    if (!this.ctx.id.equals(namespace.idFromName(deploymentInstance(this.env, deploymentId)))) {
      throw new Error("The retirement target does not match its Container instance.");
    }
    if (!removed && await this.deploymentBusy(deploymentId)) {
      throw new Error("Cannot retire a deployment with active deliveries or transfers.");
    }
    const runtime = this.containerRuntime();
    if (runtime?.running) await runtime.destroy(new Error("deployment-retired"));
    this.recordContainerStopped();
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  /** Read-only export: never replace the source carry or stop its process. */
  async exportSandboxSessions(deploymentId: string, sessionId: string): Promise<Response> {
    this.activeExports += 1;
    let released = false;
    const release = (): void => {
      if (!released) this.activeExports -= 1;
      released = true;
    };
    try {
      await this.identifyDeployment(deploymentId);
      await this.ensureEveReady(undefined, false);
      if (await this.ctx.storage.get<boolean>("eden.eve.host.sandbox-restore-failed") === true) {
        throw new Error("Cannot export sandbox sessions after a failed carry restore.");
      }
      await this.touchActivity();
      const directory = await sandboxSessionDirectory(sessionId);
      const runtime = this.containerRuntime()!;
      const probe = await runtime.exec(["sh", "-c", `if [ -d ${EVE_HOST_SANDBOX_CARRY_SOURCE}/sessions/${directory} ]; then exit 0; elif [ ! -e ${EVE_HOST_SANDBOX_CARRY_SOURCE}/sessions/${directory} ]; then exit 3; else exit 2; fi`], { stdout: "ignore", stderr: "ignore" });
      const existence = await probe.exitCode;
      if (existence === 3) {
        release();
        return new Response(new Uint8Array(), { headers: { "x-eden-sandbox-directory-exists": "false" } });
      }
      if (existence !== 0) throw new Error("Cannot establish source sandbox directory existence.");
      const exec = await runtime.exec([
        "sh", "-c",
        `cd ${EVE_HOST_SANDBOX_CARRY_SOURCE} && tar -czf - sessions/${directory}`,
      ], { stdout: "pipe", stderr: "ignore" });
      if (exec.stdout === null) throw new Error("Sandbox export stdout is unavailable.");
      const reader = exec.stdout.getReader();
      let bytes = 0;
      const archive = new ReadableStream<Uint8Array>({
        pull: async (controller) => {
          try {
            const result = await reader.read();
            if (result.done) {
              if (await exec.exitCode !== 0) throw new Error("The source sandbox archive failed.");
              release();
              controller.close();
              return;
            }
            bytes += result.value.byteLength;
            if (bytes > EVE_HOST_CARRY_LIMITS.maxBytes) throw new Error("The source sandbox archive exceeds the carry limit.");
            controller.enqueue(result.value);
          } catch (error) {
            release();
            await reader.cancel().catch(() => undefined);
            controller.error(error);
          }
        },
        cancel: async () => { release(); await reader.cancel(); },
      });
      return new Response(archive, { headers: { "content-type": "application/gzip", "x-eden-sandbox-directory-exists": "true" } });
    } catch (error) { release(); throw error; }
  }

  /** Retry-idempotent imports finish before the migrated queue is dispatched. */
  async importSandboxSessions(sourceDeploymentId: string, deploymentId: string, transferId: string, sessionId: string, world?: Record<string, string>): Promise<EveSandboxImportResult> {
    this.refuseNewerWorld(world);
    await this.identifyDeployment(deploymentId);
    const key = `eden.eve.host.sandbox-import.v2.${sourceDeploymentId}.${sessionId}.${transferId}`;
    if (await this.ctx.storage.get<boolean>(key)) {
      await this.ensureEveReady(undefined, false);
      return;
    }
    const existing = this.imports.get(key);
    if (existing !== undefined) return existing;
    const run = this.importQueue.then(async (): Promise<EveSandboxImportResult> => {
      await this.ensureEveReady(undefined, false);
      if (await this.ctx.storage.get<boolean>(key)) return;
      await this.touchActivity();
      const namespace = this.env.EVE_CONTAINER as EveContainerLoopbackNamespace;
      let response: Response;
      try {
        response = await namespace.getByName(deploymentInstance(this.env, sourceDeploymentId))
          .exportSandboxSessions(sourceDeploymentId, sessionId);
      } catch {
        return "source-export-failed";
      }
      if (!response.ok || response.body === null) return "source-export-failed";
      const noDirectory = response.headers.get("x-eden-sandbox-directory-exists") === "false";
      const stageId = await sandboxSessionDirectory(JSON.stringify([sourceDeploymentId, sessionId, transferId]));
      const stage = `${EVE_HOST_SANDBOX_CARRY_SOURCE}/.eden-imports/${stageId}`;
      const runtime = this.containerRuntime()!;
      let sourceExportFailed = false;
      const reader = response.body.getReader();
      const archive = new ReadableStream<Uint8Array>({
        pull: async (controller) => {
          try {
            const result = await reader.read();
            if (result.done) controller.close();
            else controller.enqueue(result.value);
          } catch (error) {
            sourceExportFailed = true;
            controller.error(error);
          }
        },
        cancel: (reason) => reader.cancel(reason),
      });
      try {
        const extract = await runtime.exec([
          "sh", "-c",
          `rm -rf ${stage} && mkdir -p ${stage} && cat > ${stage}/archive.tgz && if [ -s ${stage}/archive.tgz ]; then tar -xzf ${stage}/archive.tgz -C ${stage}; else ${noDirectory ? `mkdir -p ${stage}/sessions` : "exit 1"}; fi`,
        ], { stdin: archive, stdout: "ignore", stderr: "ignore" });
        const exitCode = await extract.exitCode;
        if (sourceExportFailed) return "source-export-failed";
        if (exitCode !== 0) throw new Error(`Sandbox archive extraction failed; staging retained at ${stage}.`);
      } catch (error) {
        if (sourceExportFailed) return "source-export-failed";
        throw error;
      }
      const publish = await runtime.exec([
        "node", "-e", EVE_HOST_IMPORT_SANDBOXES, stage, EVE_HOST_SANDBOX_CARRY_SOURCE,
      ], { stdout: "ignore", stderr: "pipe" });
      const errorText = publish.stderr === null ? "" : await new Response(publish.stderr).text();
      if (await publish.exitCode !== 0) throw new Error(`Sandbox import refused: ${errorText.trim()}; staging retained at ${stage}.`);
      // Persist imports before acknowledging them, including crash recovery.
      // An older whole-container snapshot must not hide the refreshed carry.
      await this.ctx.storage.delete(EVE_HOST_CONTAINER_SNAPSHOT_KEY);
      try {
        await this.carrySandboxSessionsOut(runtime, true);
      } catch (error: unknown) {
        // An archive over the carry cap can never succeed, so the transfer
        // must settle as terminally failed instead of retrying forever and
        // pinning the deployment busy.
        if (error instanceof EveSandboxCarryLimitError) {
          console.error(
            `The imported sandbox session carry exceeded ${EVE_HOST_CARRY_LIMITS.maxBytes} compressed bytes; failing the sandbox transfer.`,
          );
          return "carry-limit-exceeded";
        }
        throw error;
      }
      await this.ctx.storage.put("eden.eve.host.has-imported-sandboxes", true);
      await this.ctx.storage.put(key, true);
      const cleanup = await runtime.exec(["rm", "-rf", stage], { stdout: "ignore", stderr: "ignore" });
      await cleanup.exitCode;
    });
    this.importQueue = run.then(() => undefined, () => undefined);
    this.imports.set(key, run);
    try { return await run; } finally { this.imports.delete(key); }
  }

  /**
   * The World object stamps its queue deliveries and file transfers like any
   * other caller. An object still on the release that World's release
   * replaced would run them on the replaced image, and replace a container
   * the new release already started. It runs nothing and the World sends
   * the delivery again. It does not reset itself, so work it is already
   * running is left alone.
   */
  private refuseNewerWorld(world: Record<string, string> | undefined): void {
    if (placeCaller(this.env, new Headers(world), world?.["x-eden-eve-release-id"]) === "newer") {
      throw new Error("This Container object is on the release before the World object's.");
    }
  }

  /**
   * Queue deliveries and loopback traffic enter here: same readiness and
   * forwarding as `fetch` without the deployment-header echo rules (the
   * loopback path is not a deployment-health signal).
   */
  async loopbackFetch(request: Request, claim?: EveQueueDeliveryClaim, world?: Record<string, string>): Promise<Response> {
    try {
      this.refuseNewerWorld(world);
    } catch (error: unknown) {
      // Nothing started, so the World may send this delivery again.
      await this.settleQueueDelivery(claim);
      throw error;
    }
    await this.identifyDeployment(request.headers.get("x-eden-eve-deployment-id") ?? undefined);
    return this.forwardToEve(request, claim);
  }

  private async settleQueueDelivery(claim?: EveQueueDeliveryClaim): Promise<void> {
    if (!this.env.EDEN_EVE_WORLD_CLOUDFLARE || claim === undefined) return;
    const { messageId, attempt } = claim;
    const world = this.env.EDEN_WORLD as {
      getByName(name: string): { deliverySettled(messageId: string, attempt: number): Promise<void> };
    };
    // Resolve the current World actor rather than relying on the dispatcher
    // instance that initiated this potentially long-lived HTTP request.
    await world.getByName("world").deliverySettled(messageId, attempt);
  }

  /** Tells the World which container start is about to run this delivery. */
  private async recordDeliveryStart({ messageId, attempt }: EveQueueDeliveryClaim, generation: number): Promise<void> {
    const instance = await this.ctx.storage.get<number>(EVE_HOST_CONTAINER_INSTANCE_KEY);
    if (instance === undefined) return;
    const world = this.env.EDEN_WORLD as {
      getByName(name: string): { deliveryStarted(messageId: string, attempt: number, instance: number): Promise<void> };
    };
    await world.getByName("world").deliveryStarted(messageId, attempt, instance);
    // The delivery must reach the start just recorded, or none.
    if (await this.ctx.storage.get<number>(EVE_HOST_CONTAINER_INSTANCE_KEY) !== instance || generation !== this.readinessEpoch) {
      throw new Error("The Container was replaced before this queue delivery reached it.");
    }
  }

  private async forwardToEve(request: Request, claim?: EveQueueDeliveryClaim): Promise<Response> {
    this.activeDeliveries += 1;
    let released = false;
    let forwarding = false;
    let forwardingGeneration: number | undefined;
    const release = (): void => {
      if (released) return;
      released = true;
      if (claim !== undefined) this.deliveryClaims.delete(claim);
      this.activeDeliveries -= 1;
      if (forwarding) this.activeForwarding -= 1;
      if (forwardingGeneration === undefined || forwardingGeneration === this.readinessEpoch) {
        this.ctx.waitUntil(this.touchActivity());
      }
    };
    try {
      // Already-pinned work must be able to drain a scheduler-disabled
      // promoted instance; public readiness waits for its safe role restart.
      const workflowDelivery = /^\/\.well-known\/workflow\/v1\/(?:flow|step)(?:\/|$)/u.test(new URL(request.url).pathname);
      await this.ensureEveReady(request.signal, !workflowDelivery);
      await this.touchActivity();
      const runtime = this.containerRuntime();
      if (runtime === undefined) throw new Error("The Container runtime is unavailable.");
      const url = new URL(request.url);
      let failGeneration!: (reason: Error) => void;
      const generationStopped = new Promise<never>((_resolve, reject) => {
        failGeneration = reject;
      });
      forwardingGeneration = this.readinessEpoch;
      if (claim !== undefined && this.env.EDEN_EVE_WORLD_CLOUDFLARE) {
        await this.recordDeliveryStart(claim, forwardingGeneration);
      }
      if (claim !== undefined) {
        this.deliveryClaims.set(claim, {
          generation: forwardingGeneration,
          fail: (error) => { release(); failGeneration(error); },
        });
      }
      forwarding = true;
      this.activeForwarding += 1;
      const upstreamInit: RequestInit & { duplex: "half" } = {
        method: request.method,
        headers: request.headers,
        body: request.body,
        redirect: request.redirect,
        duplex: "half",
        // A dispatcher replacement must not cancel the actual queue handler.
        ...(workflowDelivery ? {} : { signal: request.signal }),
      };
      const response = await Promise.race([runtime.getTcpPort(EVE_HOST_DEFAULTS.internalPort).fetch(
        new Request(`http://container${url.pathname}${url.search}`, upstreamInit),
      ), generationStopped]);
      if (response.body === null) {
        await this.settleQueueDelivery(claim);
        release();
        return response;
      }
      const reader = response.body.getReader();
      let downstreamCancelled = false;
      const body = new ReadableStream<Uint8Array>({
        pull: async (controller) => {
          try {
            const result = await Promise.race([reader.read(), generationStopped]);
            if (result.done) {
              await this.settleQueueDelivery(claim);
              release();
              if (!downstreamCancelled) controller.close();
            }
            else if (!downstreamCancelled) controller.enqueue(result.value);
          } catch (error) {
            if (!downstreamCancelled) {
              release();
              controller.error(error);
            }
          }
        },
        cancel: async (reason) => {
          if (!workflowDelivery) {
            try { await reader.cancel(reason); } finally { release(); }
            return;
          }
          downstreamCancelled = true;
          // Keep observing the upstream invocation independently of its old
          // dispatcher consumer. Only actual EOF permits exact settlement.
          this.ctx.waitUntil((async () => {
            try {
              while (!(await Promise.race([reader.read(), generationStopped])).done) { /* Discard the response body. */ }
              await this.settleQueueDelivery(claim);
            } finally {
              release();
            }
          })());
        },
      });
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    } catch (error) {
      try {
        if (!forwarding) await this.settleQueueDelivery(claim);
      } finally {
        release();
      }
      throw error;
    }
  }

  /**
   * The idle-sleep path: once the container has been quiet for `sleepAfter`,
   * snapshot the writable filesystem (so `/workspace` survives the sleep)
   * and destroy the instance. A snapshot failure retries up to
   * `EVE_HOST_SNAPSHOT_MAX_ATTEMPTS` times, then destroys anyway so billing
   * for the running container stops.
   */
  override async alarm(): Promise<void> {
    const deploymentId = await this.identifyDeployment();
    const runtime = this.containerRuntime();
    const seen = this.activityCount;
    const lastActivity =
      (await this.ctx.storage.get<number>(EVE_HOST_CONTAINER_ACTIVITY_KEY)) ?? 0;
    const now = Date.now();
    if (await this.deploymentBusy(deploymentId)) {
      await this.ctx.storage.setAlarm(now + this.sleepAfterMs);
      return;
    }
    const fencePending = await this.ctx.storage.get<boolean>("eden.eve.host.scheduler-fence-pending") === true;
    if (!fencePending && now - lastActivity < this.sleepAfterMs) {
      await this.ctx.storage.setAlarm(lastActivity + this.sleepAfterMs);
      return;
    }
    if (runtime === undefined || !runtime.running) return;
    // The snapshot restores same-image wakes; the carry additionally lets an
    // update that lands while asleep restore the conversation sandboxes. A
    // failed carry must not degrade the snapshot path, so it is only logged.
    try {
      await this.carrySandboxSessionsOut(runtime);
    } catch (error: unknown) {
      console.error(
        "The Eve sandbox session carry failed during idle sleep:",
        error instanceof Error ? error.message : "unknown",
      );
    }
    const attempts =
      (await this.ctx.storage.get<number>(
        EVE_HOST_CONTAINER_SNAPSHOT_ATTEMPTS_KEY,
      )) ?? 0;
    try {
      const snapshot = await runtime.snapshotContainer({
        name: "eden-workspace",
      });
      const image = (await runtime.inspect().catch(() => null))?.image ??
        this.expectedImage(runtime) ??
        "";
      const record: EveStoredContainerSnapshot = {
        id: snapshot.id,
        image,
        at: now,
      };
      await this.ctx.storage.put(EVE_HOST_CONTAINER_SNAPSHOT_KEY, record);
      await this.ctx.storage.put(EVE_HOST_CONTAINER_SNAPSHOT_ATTEMPTS_KEY, 0);
      // The snapshot takes seconds and requests may interleave with it; a
      // request that arrived meanwhile must not have its container destroyed
      // underneath it. Keep running and re-arm sleep from that activity.
      const activityAfterSnapshot =
        (await this.ctx.storage.get<number>(EVE_HOST_CONTAINER_ACTIVITY_KEY)) ?? 0;
      if (activityAfterSnapshot !== lastActivity || await this.deploymentBusy(deploymentId) || this.activeSince(seen)) {
        const fencing = await this.ctx.storage.get<boolean>("eden.eve.host.scheduler-fence-pending") === true;
        await this.ctx.storage.setAlarm(fencing ? Date.now() : activityAfterSnapshot + this.sleepAfterMs);
        return;
      }
      await runtime.destroy(new Error("idle-snapshot-done"));
      this.recordContainerStopped();
      await this.ctx.storage.delete("eden.eve.host.scheduler-fence-pending");
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : "unknown";
      if (await this.deploymentBusy(deploymentId) || this.activeSince(seen)) {
        await this.touchActivity();
        return;
      }
      if (attempts + 1 >= EVE_HOST_SNAPSHOT_MAX_ATTEMPTS) {
        console.error(
          `The Eve workspace snapshot failed ${attempts + 1} times; destroying the container without it: ${message}`,
        );
        await runtime.destroy(
          new Error("idle-snapshot-abandoned"),
        );
        this.recordContainerStopped();
        await this.ctx.storage.put(
          EVE_HOST_CONTAINER_SNAPSHOT_ATTEMPTS_KEY,
          0,
        );
        return;
      }
      console.error(
        `The Eve workspace snapshot failed (attempt ${attempts + 1}): ${message}`,
      );
      await this.ctx.storage.put(
        EVE_HOST_CONTAINER_SNAPSHOT_ATTEMPTS_KEY,
        attempts + 1,
      );
      await this.ctx.storage.setAlarm(now + 60_000);
    }
  }
}

export interface EveHostWorkerOptions extends EveHostForwardingMetadata {
  readonly workerName: string;
  readonly stableContainerInstanceName: string;
  readonly schedules?: readonly EveScheduleCronEntry[];
}

/**
 * Structural worker-handler shape. Declared locally so the emitted module
 * declarations never reference provider ambient types.
 */
export interface EveHostWorkerHandler {
  fetch(request: Request, env: EveHostContainerEnvironment): Promise<Response>;
  scheduled?(
    event: { readonly cron: string; readonly scheduledTime: number },
    env: EveHostContainerEnvironment,
    ctx: { waitUntil(task: Promise<unknown>): void },
  ): void;
}

interface EveContainerNamespace {
  getByName(name: string): {
    fetch(request: Request): Promise<Response>;
  };
}

export function createEveHostWorker(
  options: EveHostWorkerOptions,
): EveHostWorkerHandler {
  if (!WORKER_NAME_PATTERN.test(options.workerName)) {
    throw new EveHostError(
      "HOST_ORIGIN_UNAVAILABLE",
      "The exact Worker name is not valid.",
    );
  }
  assertStableOrigin(options.publicOrigin, options.workerName);
  assertNonEmpty(options.stableContainerInstanceName, "Container instance name");
  const schedules = options.schedules ?? [];
  const resolveContainer = (env: EveHostContainerEnvironment) => {
    const namespace = env.EVE_CONTAINER as EveContainerNamespace | undefined;
    if (namespace === undefined) {
      throw new EveHostError(
        "HOST_READINESS_UNPROVEN",
        "The configured Container binding is unavailable.",
      );
    }
    return namespace.getByName(deploymentInstance(env, options.deploymentId, options.stableContainerInstanceName));
  };
  const forwardToContainer = async (
    request: Request,
    env: EveHostContainerEnvironment,
  ): Promise<Response> => {
    const metadata = {
      publicOrigin: options.publicOrigin,
      deploymentId: options.deploymentId,
      releaseId: options.releaseId ?? options.deploymentId,
      ...(env.EDEN_EVE_PREVIOUS_RELEASE_ID === undefined ? {} : { previousReleaseId: env.EDEN_EVE_PREVIOUS_RELEASE_ID }),
      generationId: options.generationId,
      correlationId: globalThis.crypto.randomUUID(),
      ...(options.runtimeRevisionHandle === undefined
        ? {}
        : { runtimeRevisionHandle: options.runtimeRevisionHandle }),
    };
    const forwarded = createTrustedEveRequest(request, metadata);
    // A read is its own version check. Anything else waits for a health read
    // first, so the object is on a release that serves this Worker before the
    // request is sent. Cloning a body would retain an unread tee of the entire
    // upload in isolate memory.
    const read = request.method === "GET" || request.method === "HEAD";
    const check = read
      ? forwarded
      : createTrustedEveRequest(new Request(
          new URL(EVE_HOST_DEFAULTS.healthPath, options.publicOrigin),
          { signal: forwarded.signal },
        ), metadata);
    let container!: ReturnType<typeof resolveContainer>;
    const response = await sendWhileSwitching(
      () => {
        container = resolveContainer(env);
        return container.fetch(check);
      },
      Date.now() + EVE_HOST_RELEASE_WAIT_MS,
      request.signal,
    );
    if (read || !response.ok) return response;
    await response.body?.cancel();
    try {
      // Sent exactly once: a reset from here on does not say whether it ran.
      return await container.fetch(forwarded);
    } catch (error: unknown) {
      if (!isStaleRelease(error)) throw error;
      return switchingVersions(1);
    }
  };
  return {
    async fetch(request, env): Promise<Response> {
      if (new URL(request.url).pathname === "/__eden/world/rpc") {
        if (request.method !== "POST") return new Response(null, { status: 405 });
        const token = env.EDEN_EVE_CONTROL_TOKEN;
        const authorization = request.headers.get("authorization") ?? "";
        if (typeof token !== "string" || token.length === 0) return new Response(null, { status: 404 });
        // Hash both values to fixed lengths before comparing every byte.
        const digest = async (value: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
        const [expected, supplied] = await Promise.all([digest(`Bearer ${token}`), digest(authorization)]);
        let mismatch = 0;
        for (let index = 0; index < expected.length; index += 1) mismatch |= expected[index]! ^ supplied[index]!;
        if (mismatch !== 0) return new Response(null, { status: 401 });
        const world = env.EDEN_WORLD as { getByName(name: string): { controlFetch(request: Request): Promise<Response> } } | undefined;
        return world === undefined ? new Response(null, { status: 404 }) : world.getByName("world").controlFetch(request);
      }
      // Queue deliveries to these endpoints arrive through the container's
      // intercepted outbound loopback instead, so any request that reaches
      // the public Worker fetch path is external and unauthenticated.
      if (isEveWorkflowInternalRoute(new URL(request.url).pathname) || new URL(request.url).pathname.startsWith("/__eden/internal/")) {
        return new Response(null, { status: 404 });
      }
      const response = await forwardToContainer(request, env);
      const headers = new Headers(response.headers);
      headers.set("x-eden-eve-worker-name", options.workerName);
      headers.set("x-eden-eve-public-origin", options.publicOrigin);
      headers.set("x-eden-eve-deployment-id", options.deploymentId);
      headers.set("x-eden-eve-release-id", options.releaseId ?? options.deploymentId);
      headers.set("x-eden-eve-generation-id", options.generationId);
      headers.set(
        "x-eden-eve-container-instance",
        deploymentInstance(env, options.deploymentId, options.stableContainerInstanceName),
      );
      if (options.runtimeRevisionHandle !== undefined) {
        headers.set(
          "x-eden-eve-runtime-revision",
          options.runtimeRevisionHandle,
        );
      }
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    },
    ...(schedules.length === 0
      ? {}
      : {
          scheduled(event, env, ctx) {
            const due = schedules.some((schedule) =>
              eveScheduleCronFiresWithin(
                schedule.cron,
                event.scheduledTime,
                EVE_SCHEDULE_WAKE_LEAD_MS,
              ));
            if (!due) return;
            // Wake only: the in-process Nitro runner inside the container
            // fires the tick itself, so the schedule runs exactly once.
            ctx.waitUntil(
              forwardToContainer(new Request(
                new URL(EVE_HOST_DEFAULTS.healthPath, options.publicOrigin),
              ), env)
                .then((response) => {
                  if (!response.ok) console.error("The scheduled wake request failed:", `HTTP ${response.status}`);
                  return response;
                })
                .catch((error: unknown) => {
                  console.error(
                    "The scheduled wake request failed:",
                    error instanceof Error ? error.message : "unknown",
                  );
                }),
            );
          },
        }),
  };
}
