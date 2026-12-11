import { diskAvailable, diskThresholds } from "./disk.mjs";
import { hasCreateIntent, requireReceipts, reservesWorker, retainsWorkspace } from "./ledger.mjs";
import {
  BODY_LIMIT, CALL_ENV, CANARY_LIMIT, COMMAND_MS, FILE_MS, IDLE_MS, INPUT_LIMIT, MiB, OUTPUT_LIMIT, SESSION_LIMIT, WORKER_LIMIT,
  SandboxError, base64, fields, nonce, parseJson, readTemplate, requireThat, safeError, sessionHash, sessionId, stateOf,
} from "./protocol.mjs";

const newRow = (hash, birth, templateKey, phase, volume) => ({ version: 1, hash, birth, templateKey, phase, volume, worker: null });
const interrupted = () => new SandboxError("IO");
const workerCrashed = () => new SandboxError("INDETERMINATE");

function beforeDeadline(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(workerCrashed());
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export class Broker {
  constructor(config, ledger, engine, {
    now = () => performance.now(), commandMs = COMMAND_MS, idleMs = IDLE_MS, drainMs = 120_000,
    disk = () => diskAvailable(ledger.root),
  } = {}) {
    this.config = config;
    this.ledger = ledger;
    this.engine = engine;
    this.now = now;
    this.idleMs = idleMs;
    this.commandMs = commandMs;
    this.drainMs = drainMs;
    this.disk = disk;
    this.tail = Promise.resolve();
    this.reconciled = false;
    this.draining = false;
    this.bootPending = ledger.bootAdmission === "open" && !ledger.interruptedWrite;
    this.lastUsed = new Map();
    this.readyRelays = new Set();
    this.waitingRelays = new Map();
    this.active = new Map();
  }

  serial(fn) {
    const result = this.tail.then(fn);
    this.tail = result.catch(() => {});
    return result;
  }

  hash(session) {
    return sessionHash(this.config.instance, session);
  }

  assertAdmitted(op, hash) {
    requireThat(!this.ledger.closed, "FENCED");
    requireThat(!this.ledger.failed, "INDETERMINATE");
    if (["input", "kill"].includes(op) && this.active.has(hash)) return;
    requireThat(!this.draining && this.reconciled && (this.ledger.meta.admission === "open" ||
      (this.ledger.meta.admission === "canaries" && this.ledger.meta.canaries.includes(hash))), "FENCED");
    const row = this.ledger.rows.get(hash);
    if (row) requireReceipts(row);
  }

  status() {
    const reconciled = this.reconciled && !this.ledger.failed && !this.ledger.closed;
    return {
      epoch: this.ledger.meta.epoch,
      admission: reconciled ? this.ledger.meta.admission : "fenced",
      reconciled,
      active: this.active.size,
    };
  }

  async quarantine() {
    this.reconciled = false;
    this.cancelRelays();
    if (this.ledger.meta.admission !== "fenced") await this.ledger.admission("fenced").catch(() => {});
  }

  cancelRelays() {
    for (const waiting of this.waitingRelays.values()) waiting.controller.abort();
  }

  async admin(op, data, boot = false) {
    if (!boot) this.bootPending = false;
    requireThat(!this.ledger.closed, "FENCED");
    requireThat(!this.draining, "BUSY");
    if (op === "disk") {
      await this.engine.pin();
      requireThat(await this.disk(), "DISK");
      return diskThresholds;
    }
    if (op === "promotion") return this.promotion();
    if (op === "fence" || op === "reconcile") {
      await this.ledger.admission("fenced");
      this.cancelRelays();
    }
    if (op === "reconcile") {
      this.reconciled = false;
      requireThat(this.active.size === 0, "BUSY");
      await this.engine.pin(true);
      await this.engine.image(this.config.workerImageId);
      await this.engine.proxy(this.config.proxyIpc?.birth ?? null);
      for (const row of this.ledger.rows.values()) {
        if (!hasCreateIntent(row)) continue;
        let recovered;
        try {
          recovered = await this.engine.recoverCreate(row);
        } catch (error) {
          if (!["OWNERSHIP", "INDETERMINATE"].includes(safeError(error).kind)) throw error;
          continue;
        }
        await this.engine.pin();
        await this.ledger.write(row, recovered);
      }
      await this.stopInventory(undefined, true);
      await this.checkInventory(undefined, true, true);
      this.reconciled = !this.draining;
    }
    if (op === "canaries" || op === "admit") {
      requireThat(this.reconciled, "FENCED");
      await this.engine.pin();
      const previous = this.ledger.meta.canaries;
      const unfinished = previous.some((hash) => this.ledger.rows.get(hash)?.phase !== "ended");
      if (op === "canaries") {
        requireThat(fields(data, ["sessions"]) && Array.isArray(data.sessions) &&
          data.sessions.length > 0 && data.sessions.length <= CANARY_LIMIT &&
          data.sessions.every(sessionId) && new Set(data.sessions).size === data.sessions.length);
        const canaries = data.sessions.map((session) => this.hash(session));
        if (unfinished) {
          requireThat(previous.length === canaries.length && previous.every((hash) => canaries.includes(hash)), "FENCED");
        } else {
          requireThat(canaries.every((hash) => !this.ledger.rows.has(hash)));
        }
        await this.ledger.admission("canaries", canaries);
        this.cancelRelays();
      } else {
        requireThat(!unfinished, "FENCED");
        await this.ledger.admission("open");
        this.cancelRelays();
      }
    }
    return this.status();
  }

  async boot() {
    if (!this.bootPending) return this.status();
    await this.admin("reconcile", undefined, true);
    const disputed = [...this.ledger.rows.values()].some(hasCreateIntent);
    if (!this.bootPending || !this.reconciled || disputed || this.ledger.meta.canaries.length > 0) {
      this.bootPending = false;
      return this.status();
    }
    await this.engine.pin();
    this.bootPending = false;
    await this.ledger.bootReceipt();
    this.cancelRelays();
    return this.status();
  }

  async checkInventory(signal, quiescent = false, isolateDisputed = false) {
    requireThat(!this.ledger.failed && !signal?.aborted, "INDETERMINATE");
    await this.engine.pin(false, signal);
    let incomplete = false;
    const disputed = new Set();
    for (const row of this.ledger.rows.values()) {
      if (isolateDisputed && hasCreateIntent(row)) {
        disputed.add(row.hash);
        continue;
      }
      requireReceipts(row);
      if (row.phase === "ended") continue;
      const worker = await this.engine.worker(row, signal);
      const workspace = await this.engine.workspace(row, worker?.Id, signal);
      requireThat(!quiescent || (!worker && row.worker?.stage !== "created"), "INDETERMINATE");
      incomplete ||= retainsWorkspace(row) && (row.phase !== "ready" || !workspace);
    }
    await this.engine.inventory(this.ledger.rows, signal, disputed);
    await this.engine.pin(false, signal);
    requireThat(!signal?.aborted, "INDETERMINATE");
    return incomplete;
  }

  async stopInventory(signal, isolateDisputed = false) {
    await this.checkInventory(signal, false, isolateDisputed);
    for (const row of this.ledger.rows.values()) {
      if (row.worker?.stage === "created") await this.stopWorker(row, interrupted(), signal);
    }
  }

  drain() {
    this.bootPending = false;
    requireThat(!this.ledger.closed, "FENCED");
    requireThat(!this.draining, "BUSY");
    const signal = AbortSignal.timeout(this.drainMs);
    const previouslyReconciled = this.reconciled;
    this.draining = true;
    this.reconciled = false;
    this.cancelRelays();
    const work = this.drainToQuiescence(signal, previouslyReconciled).finally(() => { this.draining = false; });
    return beforeDeadline(work, signal);
  }

  async drainToQuiescence(signal, previouslyReconciled) {
    const active = await this.serial(async () => {
      await this.ledger.admission("fenced");
      const commands = [...this.active.values()];
      await this.stopInventory(signal);
      return commands;
    });
    await beforeDeadline(Promise.all(active.map((command) => command.completion.promise)), signal);
    return this.serial(async () => {
      requireThat(this.active.size === 0, "BUSY");
      const incomplete = await this.checkInventory(signal, true);
      requireThat(!incomplete, "INCOMPLETE");
      this.reconciled = previouslyReconciled;
      return this.status();
    });
  }

  async promotion() {
    const status = this.status();
    requireThat(status.reconciled && status.admission === "fenced", "FENCED");
    requireThat(status.active === 0, "BUSY");
    requireThat(this.ledger.meta.canaries.length === CANARY_LIMIT, "INDETERMINATE");
    const canaries = this.ledger.meta.canaries.map((hash) => this.ledger.rows.get(hash));
    requireThat(canaries.every((row) => row?.phase === "ended" && row.volume === "removed" && row.worker?.stage === "removed"),
      "INDETERMINATE");
    await this.engine.pin();
    for (const row of canaries) {
      const [named, exact, workspace] = await Promise.all([
        this.engine.worker(row), this.engine.inspectContainer(row.worker.id), this.engine.workspace(row),
      ]);
      requireThat(!named && !exact && !workspace, "OWNERSHIP");
    }
    await this.engine.inventory(this.ledger.rows);
    await this.engine.pin();
    requireThat(!this.draining, "BUSY");
    return { version: 1, ...status, canaries };
  }

  async checkSpace() {
    if (await this.disk()) return;
    const pressure = new SandboxError("DISK");
    let failure;
    for (const row of this.ledger.rows.values()) {
      if (this.ledger.failed || this.ledger.closed) break;
      if (row.worker?.stage !== "created") continue;
      try {
        await this.stopWorker(row, pressure);
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) {
      await this.quarantine();
      throw failure;
    }
    throw pressure;
  }

  async sweep() {
    if (!this.reconciled || this.ledger.failed || this.ledger.closed || this.draining) return;
    await this.engine.pin();
    await this.checkSpace();
    for (const row of this.ledger.rows.values()) {
      if (row.worker?.stage !== "created" || this.active.has(row.hash)) continue;
      if (this.now() - (this.lastUsed.get(row.hash) ?? 0) >= this.idleMs) await this.stopWorker(row);
    }
  }

  existing(hash, state) {
    const row = this.ledger.rows.get(hash);
    requireThat(row, "GONE");
    requireThat(row.birth === state?.handle, "OWNERSHIP");
    requireThat(row.phase !== "ended" && row.phase !== "ending", "GONE");
    requireThat(row.volume !== "not-created", "GONE");
    requireThat(row.phase === "ready", "INDETERMINATE");
    return row;
  }

  async ensureWorker(row) {
    const worker = await this.engine.worker(row);
    requireThat(await this.engine.workspace(row, worker?.Id), "GONE");
    await this.engine.proxy(this.config.proxyIpc?.birth ?? null);
    requireThat(row.worker?.stage !== "intent", "INDETERMINATE");
    if (worker?.State.Running) {
      requireThat(worker.Image === this.config.workerImageId &&
        row.worker.proxyBirth === (this.config.proxyIpc?.birth ?? null), "OWNERSHIP");
      this.lastUsed.set(row.hash, this.now());
      return row;
    }
    requireThat(!this.active.has(row.hash), "BUSY");
    if (row.worker?.stage === "created") row = await this.stopWorker(row);
    await this.reserveWorker(row.hash);
    await this.engine.pin();
    row = await this.ledger.write(row, {
      worker: {
        stage: "intent", birth: nonce(), id: null, imageId: this.config.workerImageId, proxyBirth: this.config.proxyIpc?.birth ?? null,
      },
    });
    const id = await this.engine.createWorker(row);
    row = await this.ledger.write(row, { worker: { ...row.worker, stage: "created", id } });
    await this.engine.workspace(row, id);
    await this.engine.startWorker(row);
    this.lastUsed.set(row.hash, this.now());
    return row;
  }

  async reserveWorker(hash) {
    const { canaries } = this.ledger.meta;
    const canary = canaries.includes(hash);
    const limit = canary ? CANARY_LIMIT : WORKER_LIMIT;
    const retained = [];
    for (const row of this.ledger.rows.values()) {
      if (reservesWorker(row) && canaries.includes(row.hash) === canary) retained.push(row);
    }
    let reserved = retained.length;
    if (reserved >= limit) {
      for (const item of retained) {
        if (item.worker.stage !== "created" || this.active.has(item.hash)) continue;
        const state = await this.engine.worker(item);
        if (state?.State.Running) continue;
        await this.stopWorker(item);
        reserved--;
      }
    }
    requireThat(reserved < limit, "LIMIT");
  }

  async withWorker(op, body, signal, finish) {
    const hash = this.hash(body.session);
    const prepared = await this.serial(async () => {
      this.assertAdmitted(op, hash);
      requireThat(!signal.aborted, "IO");
      requireThat(!this.waitingRelays.has(hash) && (op !== "spawn" || !this.active.has(hash)), "BUSY");
      await this.engine.pin();
      await this.checkSpace();
      if (op === "resume" && !this.ledger.rows.has(hash)) {
        const missing = newRow(hash, null, null, "ended", null);
        await this.engine.worker(missing);
        await this.engine.workspace(missing);
      }
      const row = op === "start" ? await this.start(hash, body.template) :
        await this.ensureWorker(this.existing(hash, body.state));
      if (row.worker.proxyBirth === null || this.readyRelays.has(row.worker.id)) {
        if (op === "spawn") {
          this.assertAdmitted(op, hash);
          requireThat(!signal.aborted, "IO");
        }
        return { result: finish(row) };
      }
      const waiting = { row, epoch: this.ledger.meta.epoch, controller: new AbortController() };
      this.waitingRelays.set(hash, waiting);
      return { waiting };
    });
    if (!prepared.waiting) return prepared.result;
    const { waiting } = prepared;
    let available, failure;
    try {
      available = await this.engine.relayReady(waiting.row, AbortSignal.any([signal, waiting.controller.signal]));
    } catch (error) {
      failure = error;
    }
    return this.serial(async () => {
      let row = this.ledger.rows.get(hash);
      const sameWorker = row?.birth === waiting.row.birth && row.worker?.stage === "created" &&
        row.worker.id === waiting.row.worker.id && row.worker.birth === waiting.row.worker.birth;
      try {
        this.assertAdmitted(op, hash);
        requireThat(this.ledger.meta.epoch === waiting.epoch, "FENCED");
        row = this.existing(hash, stateOf(waiting.row.birth));
        requireThat(sameWorker, "GONE");
        requireThat(!signal.aborted, "IO");
        requireThat(!waiting.controller.signal.aborted, "GONE");
        requireThat(op !== "spawn" || !this.active.has(hash), "BUSY");
        if (failure) throw failure;
        requireThat(available, "BUSY", "The sandbox relay is not ready. Check the live proxy and retry the same session.");
        await this.engine.pin();
        requireThat((await this.engine.worker(row))?.State.Running, "GONE");
        requireThat(await this.engine.workspace(row, row.worker.id), "GONE");
        await this.engine.proxy(row.worker.proxyBirth);
        this.assertAdmitted(op, hash);
        requireThat(!signal.aborted, "IO");
        this.readyRelays.add(row.worker.id);
        return finish(row);
      } catch (error) {
        if (sameWorker && !this.ledger.closed && !this.ledger.failed) {
          await this.stopWorker(row).catch(async (failure) => {
            await this.quarantine();
            throw failure;
          });
        }
        throw error;
      } finally {
        if (this.waitingRelays.get(hash) === waiting) this.waitingRelays.delete(hash);
      }
    });
  }

  async start(hash, template) {
    const files = readTemplate(template, this.config.egress);
    const existing = this.ledger.rows.get(hash);
    if (existing && !(existing.phase === "creating" && existing.volume === "not-created")) {
      requireThat(existing.phase !== "ended" && existing.phase !== "ending", "GONE");
      requireThat(existing.phase === "ready", "INDETERMINATE",
        "The workspace did not finish creation. End the incomplete session and start a new Eve session.");
      return this.ensureWorker(existing);
    }
    let retained = 0;
    for (const row of this.ledger.rows.values()) if (retainsWorkspace(row)) retained++;
    const canary = this.ledger.meta.admission === "canaries";
    requireThat(retained < SESSION_LIMIT + (canary ? CANARY_LIMIT : 0), "LIMIT");
    await this.reserveWorker(hash);
    requireThat(!await this.engine.inspectContainer(this.engine.name("worker", hash)), "OWNERSHIP");
    let row = newRow(hash, nonce(), template.templateKey, "creating", "intent");
    await this.engine.workspace(row);
    await this.engine.pin();
    row = await this.ledger.write(row);
    await this.engine.createVolume(row);
    row = await this.ledger.write(row, { volume: "created" });
    row = await this.ensureWorker(row);
    if (files.length > 0) await this.files(row, { op: "writeFiles", files });
    return this.ledger.write(row, { phase: "ready" });
  }

  async stopWorker(row, terminal, signal) {
    requireThat(row.worker?.stage !== "intent", "INDETERMINATE");
    const waiting = this.waitingRelays.get(row.hash);
    if (waiting && waiting.row.worker.id === row.worker?.id) waiting.controller.abort();
    const command = this.active.get(row.hash);
    if (command && terminal !== undefined && command.outcome === undefined) {
      command.outcome = terminal;
      command.controller.abort();
    }
    try {
      const worker = await this.engine.worker(row, signal);
      await this.engine.workspace(row, worker?.Id, signal);
      if (row.worker?.stage === "created") {
        await this.engine.removeWorker(row, signal);
        this.readyRelays.delete(row.worker.id);
        row = await this.ledger.write(row, { worker: { ...row.worker, stage: "removed" } });
      }
      this.lastUsed.delete(row.hash);
      return row;
    } catch (error) {
      if (command) {
        command.outcome = safeError(error);
        await this.quarantine();
      }
      throw error;
    }
  }

  async stopOrEnd(op, hash, state) {
    let row = this.ledger.rows.get(hash);
    if (!row) {
      requireThat(state === null, "GONE");
      requireThat(!await this.engine.inspectContainer(this.engine.name("worker", hash)), "OWNERSHIP");
      await this.engine.workspace(newRow(hash, null, null, "ended", null));
      if (op === "end") await this.ledger.write(newRow(hash, null, null, "ended", null));
      return {};
    }
    requireThat(state === null || row.birth === state.handle, "OWNERSHIP");
    if (row.phase === "ended" || (op === "idle" && this.active.has(hash))) return {};
    requireReceipts(row);
    if (op === "end" && row.phase !== "ending") row = await this.ledger.write(row, { phase: "ending" });
    row = await this.stopWorker(row, interrupted());
    if (op === "end") {
      if (row.volume === "created") {
        await this.engine.deleteVolume(row);
        row = await this.ledger.write(row, { volume: "removed" });
      }
      await this.ledger.write(row, { phase: "ended" });
    }
    return {};
  }

  async files(row, request) {
    let exec;
    let data;
    try {
      exec = await this.engine.exec(row.worker.id, ["files"], true, AbortSignal.timeout(FILE_MS));
      exec.socket.end(JSON.stringify(request));
      let size = 0;
      const chunks = [];
      for await (const frame of exec.frames) {
        size += frame.data.length;
        requireThat(frame.stdout && size <= BODY_LIMIT, "INDETERMINATE");
        chunks.push(frame.data);
      }
      await exec.finished();
      data = parseJson(Buffer.concat(chunks, size), "INDETERMINATE");
      requireThat(fields(data, request.op === "readFile" ? ["data"] : []) ||
        (fields(data, ["error"]) && ["IO", "LIMIT"].includes(data.error)), "INDETERMINATE");
      if (request.op === "readFile" && data.data != null) base64(data.data, 32 * MiB);
    } catch {
      await this.stopWorker(row).catch(async (error) => {
        await this.quarantine();
        throw error;
      });
      throw workerCrashed();
    } finally {
      exec?.close();
    }
    if (data.error) throw new SandboxError(data.error);
    return data;
  }

  execute(op, body, signal) {
    if (op === "start" || op === "resume") return this.withWorker(op, body, signal, (row) => ({ state: stateOf(row.birth) }));
    return this.serial(() => this.executeLocked(op, body));
  }

  async executeLocked(op, body) {
    const hash = this.hash(body.session);
    this.assertAdmitted(op, hash);
    if (op === "kill") {
      const command = this.commandFor(hash, body);
      await this.stopWorker(this.existing(hash, body.state), { exitCode: 137 });
      requireThat(command.outcome?.exitCode === 137, "GONE");
      return {};
    }
    await this.engine.pin();
    if (op === "stop" || op === "idle" || op === "end") return this.stopOrEnd(op, hash, body.state);
    await this.checkSpace();
    let row = this.existing(hash, body.state);
    requireThat(!this.active.has(hash), "BUSY");
    row = await this.ensureWorker(row);
    const { path, files, recursive, force } = body;
    return this.files(row, { op, path, files, recursive, force });
  }

  commandFor(hash, body) {
    this.existing(hash, body.state);
    const command = this.active.get(hash);
    requireThat(command?.id === body.process && !command.outcome, "GONE");
    return command;
  }

  async input(body, signal) {
    const hash = this.hash(body.session);
    this.assertAdmitted("input", hash);
    const command = this.commandFor(hash, body);
    requireThat(command.stdin && command.socket?.writable && !command.socket.destroyed && !command.eof, "IO");
    requireThat(!command.inputTask, "BUSY");
    requireThat(!signal.aborted && !command.controller.signal.aborted, "IO");
    command.eof = body.eof;
    const written = new Promise((resolve, reject) => {
      const done = (error) => {
        if (error) reject(interrupted());
        else resolve();
      };
      if (body.eof) command.socket.end(done);
      else command.socket.write(body.data, done);
    });
    command.inputTask = written;
    try {
      await written;
    } finally {
      command.inputTask = undefined;
    }
    return {};
  }

  async spawn(body, signal, send) {
    const hash = this.hash(body.session);
    const command = await this.withWorker("spawn", body, signal, (row) => {
      const value = { id: nonce(), stdin: body.stdin, row, controller: new AbortController(), completion: Promise.withResolvers() };
      this.active.set(hash, value);
      return value;
    });
    const deadline = AbortSignal.timeout(this.commandMs);
    const control = AbortSignal.any([command.controller.signal, signal, deadline]);
    let exec;
    let outcome;
    try {
      requireThat(!control.aborted, "IO");
      const env = Buffer.from(Object.entries(body.env).flat().join("\0")).toString("base64");
      exec = await this.engine.exec(command.row.worker.id, [
        "command", body.cwd, body.command, body.stdin ? "stdin" : "closed",
      ], body.stdin, control, [`${CALL_ENV}=${env}`]);
      command.socket = exec.socket;
      outcome = await commandEvents(exec, command.id, (event) => send(event, control), control);
    } catch (error) {
      outcome = deadline.aborted ? new SandboxError("TIMEOUT") : signal.aborted ? interrupted() : safeError(error);
    } finally {
      exec?.close();
      command.controller.abort();
      await command.inputTask?.catch(() => {});
    }
    return this.serial(async () => {
      try {
        if (this.ledger.closed) return interrupted();
        if (command.outcome !== undefined) return command.outcome;
        if (outcome instanceof SandboxError) {
          await this.stopWorker(command.row, outcome);
          return command.outcome;
        }
        this.lastUsed.set(hash, this.now());
        return outcome;
      } finally {
        this.active.delete(hash);
        command.completion.resolve();
      }
    });
  }
}

async function commandEvents(exec, id, send, signal) {
  let observed = false;
  let stopped;
  let used = 0;
  let buffer = "";
  for await (const frame of exec.frames) {
    requireThat(frame.stdout, "INDETERMINATE");
    buffer += frame.data.toString("utf8");
    let lf;
    while ((lf = buffer.indexOf("\n")) !== -1) {
      requireThat(lf <= 96 * 1024 && stopped === undefined && !signal.aborted, "INDETERMINATE");
      const event = parseJson(Buffer.from(buffer.slice(0, lf)), "INDETERMINATE");
      buffer = buffer.slice(lf + 1);
      if (!observed) {
        requireThat(fields(event, ["type"]) && event.type === "started", "INDETERMINATE");
        observed = true;
        await send({ type: "started", process: id });
      } else if (event?.type === "exit") {
        requireThat(fields(event, ["type", "exitCode"]) && Number.isInteger(event.exitCode) &&
          event.exitCode >= 0 && event.exitCode <= 255, "INDETERMINATE");
        stopped = { exitCode: event.exitCode };
      } else {
        requireThat(fields(event, ["type", "data"]) && ["stdout", "stderr"].includes(event.type), "INDETERMINATE");
        used += base64(event.data, INPUT_LIMIT).length;
        requireThat(used <= OUTPUT_LIMIT, "LIMIT");
        await send(event);
      }
    }
    requireThat(buffer.length <= 96 * 1024, "INDETERMINATE");
  }
  requireThat(buffer.length === 0 && stopped && !signal.aborted, "INDETERMINATE");
  await exec.finished();
  return stopped;
}
