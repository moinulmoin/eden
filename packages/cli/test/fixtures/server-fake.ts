/**
 * A scripted fake server for the small-server engine tests. The seam is
 * runEveServerCommand in eve-server-ssh.js, the one place the engine would
 * spawn ssh; tests install the mock once and point it at the active fake.
 * The fake acts like the real server-side script does: it answers probes,
 * stores stdin uploads, writes an append-only operation record, and finishes
 * operations on the reads the laptop's watch performs, so every test still
 * exercises the real record-reading, lock, and reconnect logic.
 */

import { createHash } from "node:crypto";

import { readEveRuntimeConfig } from "../../src/eve-runtime-config.js";

type Dispatch = (
  session: unknown,
  command: string,
  options?: { input?: unknown; timeoutMs?: number },
) => Promise<{ code: number | null; stdout: string; stderr: string; transport: boolean }>;

let active: Dispatch | undefined;

export function setActiveServerDispatch(dispatch: Dispatch | undefined): void {
  active = dispatch;
}

/** The vi.mock replacement for runEveServerCommand; delegates to the active fake. */
export async function runServerCommandThroughFake(
  session: unknown,
  command: string,
  options?: { input?: unknown; timeoutMs?: number },
): Promise<{ code: number | null; stdout: string; stderr: string; transport: boolean }> {
  if (active === undefined) {
    return { code: null, stdout: "", stderr: "no active fake server", transport: true };
  }
  return active(session, command, options);
}

async function consumeInput(input: unknown): Promise<string | undefined> {
  if (typeof input === "string") return input;
  if (input instanceof Uint8Array) return Buffer.from(input).toString("utf8");
  if (input !== undefined && input !== null && typeof (input as { pipe?: unknown }).pipe === "function") {
    const chunks: Buffer[] = [];
    for await (const chunk of input as AsyncIterable<Buffer>) chunks.push(chunk);
    return Buffer.concat(chunks).toString("utf8");
  }
  return undefined;
}

export interface FakeServerOptions {
  readonly os?: string;
  readonly arch?: string;
  readonly docker?: "ready" | "installable" | "broken";
  readonly target?: { readonly project: string; readonly name: string; readonly environment: string };
  readonly portsOccupied?: boolean;
  readonly lockBusy?: boolean;
  readonly phase?: string;
  /** Fail the transport on the Nth ssh command (1-based), once; reconnects count as connections. */
  readonly killTransportAtCommand?: number;
  /** Execute the Nth ssh command fully but lose its reply: the lost-answer simulation. */
  readonly loseReplyAtCommand?: number;
  /** Execute the first ssh command containing this text fully but lose its reply. */
  readonly loseReplyOnInclude?: string;
  /** The terminal result the fake's script writes, default ok. */
  readonly operationResult?: string;
  /** Extra lines the fake's script writes into the record before its terminal result. */
  readonly recordExtra?: readonly string[];
  /** The fake's script dies after writing its run line: no result ever, lock released. */
  readonly scriptDies?: boolean;
  /** The fake's script dies before writing even its run line: only the run-id anchor exists. */
  readonly diesBeforeRun?: boolean;
  /** Pair directories the fake reports as complete backups, oldest first. */
  readonly completePairs?: readonly string[];
  /** Pair directories the fake reports as proven backups, oldest first. */
  readonly provenPairs?: readonly string[];
  /** Plant an operation still running on the server: its run file has no result, the lock is held. */
  readonly runningOperation?: "deploy" | "backup" | "restore";
  /** A deployed server: its record names an image that runs this Eve version. */
  readonly servingEve?: string;
  /** The line the fake answers a read of Caddy's log with. */
  readonly caddyLog?: string;
}

export interface FakeServerState {
  connections: number;
  commands: string[];
  /** Durable server state (state/op.env): what serves, which generation. */
  durableLines: string[];
  /** Per-run volatile state (state/runs/r-<nonce>.env): one file per launch. */
  runFiles: Map<string, string[]>;
  uploads: Map<string, string>;
  transportKills: number;
  launches: string[];
}

export const FAKE_IMAGE_ID = "sha256:aa168a16a16b09b4ae6daf5416de7f00a16f0a16a16a16a16a16a16a16a16a16";

/** What the AWS caller hands a deploy: a built candidate on the engine it selected. */
export async function fakePrebuilt(envFile: string, mutations: string[][] = []) {
  return {
    generationId: "server-prebuilt-proof",
    imageId: FAKE_IMAGE_ID,
    eveVersion: "1.28.0",
    runtimeConfig: await readEveRuntimeConfig(envFile, { cwd: "/" }),
    engine: {
      id: "fake-engine",
      socket: "unix:///fake.sock",
      assertPinned: async () => undefined,
      read: async () => "1048576\n",
      mutate: async (args: readonly string[]) => {
        mutations.push([...args]);
        return "";
      },
      inspect: async () => undefined,
    },
  };
}

export function serverTargetProjectHash(projectRoot: string): string {
  return createHash("sha256").update(projectRoot).digest("hex");
}

export function fakeServer(options: FakeServerOptions = {}): {
  connect: () => Promise<{
    host: string; user: string; port: number;
    identityFile: string; userKnownHostsFile: string; controlPath: string;
    close: () => Promise<void>;
  }>;
  state: FakeServerState;
} {
  let lockHeld = false;
  const state: FakeServerState = {
    connections: 0,
    commands: [],
    durableLines: [],
    runFiles: new Map(),
    uploads: new Map(),
    transportKills: 0,
    launches: [],
  };
  let seqCounter = 1;
  if (options.phase !== undefined) {
    // An interrupted deploy's run file, exactly as the server script leaves it.
    state.runFiles.set("planted", ["seq=1", `run=deploy 1`, "op=deploy", `phase=${options.phase}`]);
    seqCounter = 2;
  }
  if (options.runningOperation !== undefined) {
    state.runFiles.set("planted-run", [
      `seq=${seqCounter}`, `run=${options.runningOperation} 1`, `op=${options.runningOperation}`,
      "phase=migrating", `pair=${options.provenPairs?.[0] ?? "/srv/eden/backups/p1"}`,
    ]);
    lockHeld = true;
  }
  const targetLines = options.target === undefined ? [] : [
    `target-project=${options.target.project}`,
    `target-name=${options.target.name}`,
    `target-environment=${options.target.environment}`,
  ];
  const probeOutput = [
    `os=${options.os ?? "ubuntu"}`,
    `arch=${options.arch ?? "x86_64"}`,
    `docker=${options.docker ?? "ready"}`,
    ...targetLines,
    "caddy=absent",
    `listeners=${options.portsOccupied === true ? "2" : "0"}`,
    "diskkb=40000000",
    `phase=${options.phase ?? ""}`,
    ...(options.servingEve === undefined ? [] : ["currentimage=eden-runtime:served"]),
  ].join("\n");

  const launchArgs = new Map<string, string[]>();
  let commandCount = 0;
  let killFired = false;
  let replyLost = false;
  let scriptDiedOnce = false;
  let deadRunLine = "";

  const dispatch: Dispatch = async (_session, wrapped, execOptions) => {
    // The login is not root: a command outside the sudo wrapper fails, as on the server.
    const sudo = "sudo -n bash -c ";
    if (!wrapped.startsWith(sudo)) return { code: 1, stdout: "", stderr: "permission denied", transport: false };
    const command = wrapped.slice(sudo.length + 1, -1).replaceAll("'\\''", "'");
    commandCount += 1;
    state.commands.push(command.slice(0, 120));
    if (!killFired && options.killTransportAtCommand !== undefined && commandCount === options.killTransportAtCommand) {
      killFired = true;
      state.transportKills += 1;
      return { code: null, stdout: "", stderr: "Connection closed", transport: true };
    }
    const loseReply = !replyLost && (
      (options.loseReplyAtCommand !== undefined && commandCount === options.loseReplyAtCommand) ||
      (options.loseReplyOnInclude !== undefined && command.includes(options.loseReplyOnInclude)));
    if (loseReply) replyLost = true;
    const input = await consumeInput(execOptions?.input);
    const ok = (stdout: string, code = 0) => loseReply
      ? { code: null, stdout: "", stderr: "Connection closed after the command ran", transport: true }
      : { code, stdout, stderr: "", transport: false };
    if (command.includes("/etc/os-release")) return ok(`${probeOutput}\n`);
    if (command.includes("eve/package.json")) return ok(`${options.servingEve}\n`);
    if (command.startsWith("umask 077; mkdir -p") && input !== undefined) {
      const match = /cat > (\S+)/u.exec(command);
      if (match?.[1] !== undefined) {
        // The upload lands in a temporary file and is renamed into place;
        // the recorded state is the final path, as on a real server.
        state.uploads.set(match[1].replace(/\.part$/u, ""), input);
      }
      return ok(`${Buffer.byteLength(input)}\n`);
    }
    if (command.includes("docker image inspect") && command.includes("echo present || echo absent")) return ok("present\n");
    if (command.includes("docker image inspect")) return ok(`${FAKE_IMAGE_ID}\n`);
    if (command.includes("flock -n")) return ok(options.lockBusy === true || lockHeld ? "busy\n" : "free\n");
    if (command.includes("cp /srv/eden/bin/eden-server.sh")) {
      const launchMatch = /eden-op-run\.sh (\w+) (\w+)/u.exec(command);
      const nonce = launchMatch?.[1] ?? "unknown";
      const operation = launchMatch?.[2] ?? "unknown";
      state.launches.push(nonce);
      // The script writes its own run file: nonce, operation, then result,
      // exactly one file per launch — busy when the lock is already held.
      if (lockHeld || options.lockBusy === true) {
        state.runFiles.set(nonce, ["result=busy"]);
        return ok("launched\n");
      }
      if (options.diesBeforeRun === true) {
        // The script died before its first line: the file exists but no run=
        // ever appears, and the lock is free immediately.
        state.runFiles.set(nonce, []);
        return ok("launched\n");
      }
      seqCounter += 1;
      state.runFiles.set(nonce, [`seq=${seqCounter}`, `run=${operation} ${Date.now()}`, `op=${operation}`]);
      const argMatch = new RegExp(`eden-op-run\\.sh ${nonce} ${operation} (\\S+)(?: (\\S+))?`, "u").exec(command);
      if (argMatch !== null) launchArgs.set(nonce, [argMatch[1] ?? "", argMatch[2] ?? ""]
        .map((arg) => arg.replace(/^'|'$/gu, ""))
        .filter((arg) => arg !== ""));
      lockHeld = true;
      return ok("launched\n");
    }
    const runFileMatch = /cat \/srv\/eden\/state\/runs\/r-([0-9a-f]+)\.env/u.exec(command);
    if (runFileMatch !== null) {
      const nonce = runFileMatch[1] as string;
      const lines = state.runFiles.get(nonce);
      if (lines === undefined) return ok("__absent__\n");
      if (options.scriptDies === true && !scriptDiedOnce && lockHeld && lines.some((line) => line.startsWith("run="))) {
        scriptDiedOnce = true;
        deadRunLine = lines.filter((line) => line.startsWith("run=")).at(-1) ?? "";
        // The script died silently after writing one phase line: the lock is
        // released and no result ever appears for this run.
        if (!lines.some((line) => line === "phase=migrating")) {
          lines.push("phase=migrating");
        }
        lockHeld = false;
        return ok(`${lines.join("\n")}\n`);
      }
      const runLine = lines.filter((line) => line.startsWith("run=")).at(-1) ?? "";
      if (runLine !== "" && runLine !== deadRunLine && !lines.some((line) => line.startsWith("result="))) {
        const opLine = lines.filter((line) => line.startsWith("op=")).at(-1) ?? "";
        if (opLine === "op=deploy") {
          const [gen = "server-fakegen", image = FAKE_IMAGE_ID] = launchArgs.get(nonce) ?? [];
          lines.push(
            "old=sha256:00", `new=${image}`, `generation=${gen}`, `currentimage=${image}`,
          );
          state.durableLines.push(`generation=${gen}`, `currentimage=${image}`);
        }
        if (opLine === "op=backup") {
          lines.push("pair=/srv/eden/backups/p1");
        }
        if (opLine === "op=restore") {
          const [restorePair = "/srv/eden/backups/p1"] = launchArgs.get(nonce) ?? [];
          // Pre-wipe failures die before the restoring phase is written, exactly
          // like the script: the laptop's retry advice depends on the difference.
          const preWipe = /failed-restore-(pair-missing|checksum|pair-invalid|generation-unknown|image-missing|disable|stop)/u
            .test(options.operationResult ?? "");
          lines.push(`pair=${restorePair}`);
          if (!preWipe && (options.operationResult ?? "ok") !== "ok") lines.push("phase=restoring");
          if ((options.operationResult ?? "ok") === "ok") {
            lines.push("phase=restoring");
            state.durableLines.push(`lastrestore=${restorePair}`);
          }
        }
        for (const extra of options.recordExtra ?? []) {
          lines.push(extra);
        }
        lines.push(`result=${options.operationResult ?? "ok"}`);
        lockHeld = false;
      }
      return ok(`${lines.join("\n")}\n`);
    }
    // The server-latest-operation scan the restore guard performs: interrupted
    // runs count (they lift the refusal), busy-only and refused runs do not.
    // The order is each file's seq — the order the runs took the server lock.
    if (command.includes("for x in /srv/eden/state/runs/r-*.env")) {
      const seqOf = (lines: string[]) => Number(lines.filter((line) => line.startsWith("seq=")).at(-1)?.slice(4) ?? "0");
      const candidates = [...state.runFiles.values()]
        .filter((lines) => lines.some((line) => line.startsWith("op="))
          && !lines.some((line) => line.startsWith("result=refused")))
        .sort((a, b) => seqOf(b) - seqOf(a));
      const newest = candidates[0];
      if (newest === undefined) return ok("\n");
      return ok(`${newest.join("\n")}\n__endrun__\n`);
    }
    // Durable state reads (gen file upload path / consistency checks).
    if (command.includes("cat /srv/eden/state/op.env")) {
      return ok(`${state.durableLines.join("\n")}\n__rc_0\n`);
    }
    // The site-name read the restore's public verification performs: a real
    // server answers the file's content plus the cat exit marker.
    if (command.includes("cat /srv/eden/etc/site.env")) {
      return ok(`SITE_HOST=\n__rc_0\n`);
    }
    if (command.startsWith("docker logs eden-caddy")) return ok(`${options.caddyLog ?? ""}\n`);
    const runFileTest = /test -f \/srv\/eden\/state\/runs\/r-([0-9a-f]+)\.env/u.exec(command);
    if (runFileTest !== null) return ok(state.runFiles.has(runFileTest[1] as string) ? "present\n" : "absent\n");
    if (command.includes("/srv/eden/backups/") && command.includes("pairimage=")) {
      return ok(options.provenPairs === undefined ? "" : `${options.provenPairs.map((pair) => `${pair}/`).join("\n")}\n`);
    }
    if (command.includes("/srv/eden/backups/")) {
      // Every proven pair is a complete pair: when a test only seeds proven
      // ones, the complete listing answers with the same set, as on a server.
      const complete = options.completePairs ?? options.provenPairs;
      return ok(complete === undefined ? "" : `${complete.map((pair) => `${pair}/`).join("\n")}\n`);
    }
    return ok("");
  };

  const connect = async () => {
    state.connections += 1;
    setActiveServerDispatch(dispatch);
    return {
      host: "203.0.113.10",
      user: "ubuntu",
      port: 22,
      identityFile: "/fixture/key",
      userKnownHostsFile: "/fixture/kh",
      controlPath: "/fixture/ctl",
      close: () => Promise.resolve(),
    };
  };

  return { connect, state };
}
