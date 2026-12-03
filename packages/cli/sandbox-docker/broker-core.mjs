import { statfs } from "node:fs/promises";

import {
  BODY_LIMIT, CALL_ENV, COMMAND_MS, FILE_MS, IDLE_MS, INPUT_LIMIT, MiB, OUTPUT_LIMIT, SESSION_LIMIT, WORKER_LIMIT,
  SandboxError, base64, fields, nonce, parseJson, readTemplate, requireThat, safeError, sessionHash, sessionId, stateOf,
} from "./protocol.mjs";

const newRow = (hash, birth, templateKey, phase, volume) => ({ version: 1, hash, birth, templateKey, phase, volume, worker: null });
const interrupted = () => new SandboxError("IO");
const workerCrashed = () => new SandboxError("INDETERMINATE");

export class Broker {
  constructor(config, ledger, engine, {
    now = () => performance.now(), commandMs = COMMAND_MS, idleMs = IDLE_MS, disk = async () => {
      const fs = await statfs(ledger.root, { bigint: true });
      return fs.bavail * fs.bsize >= BigInt(1024 * MiB) && fs.ffree >= 16_384n;
    },
  } = {}) {
    this.config = config;
    this.ledger = ledger;
    this.engine = engine;
    this.now = now;
    this.idleMs = idleMs;
    this.commandMs = commandMs;
    this.disk = disk;
    this.tail = Promise.resolve();
    this.reconciled = false;
    this.lastUsed = new Map();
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
    requireThat(!this.ledger.failed, "INDETERMINATE");
    if (["input", "kill"].includes(op) && this.active.has(hash)) return;
    requireThat(this.reconciled && (this.ledger.meta.admission === "open" ||
      (this.ledger.meta.admission === "canaries" && this.ledger.meta.canaries.includes(hash))), "FENCED");
  }

  status() {
    return {
      epoch: this.ledger.meta.epoch,
      admission: this.reconciled && !this.ledger.failed ? this.ledger.meta.admission : "fenced",
      reconciled: this.reconciled && !this.ledger.failed,
      active: this.active.size,
    };
  }

  async quarantine() {
    this.reconciled = false;
    if (this.ledger.meta.admission !== "fenced") await this.ledger.admission("fenced").catch(() => {});
  }

  async admin(op, data) {
    if (op === "status") return this.status();
    if (op === "fence" || op === "drain" || op === "reconcile") await this.ledger.admission("fenced");
    if (op === "reconcile") {
      this.reconciled = false;
      requireThat(this.active.size === 0, "BUSY");
      await this.engine.pin(true);
      await this.engine.image(this.config.workerImageId);
      await this.engine.proxy(this.config.proxyIpc?.birth ?? null);
      for (const row of this.ledger.rows.values()) {
        requireThat(row.volume !== "intent" && row.worker?.stage !== "intent", "INDETERMINATE");
      }
      await this.engine.inventory(this.ledger.rows);
      for (const row of this.ledger.rows.values()) {
        if (row.phase === "ended") continue;
        const worker = await this.engine.worker(row);
        await this.engine.workspace(row, worker?.Id);
      }
      for (const row of this.ledger.rows.values()) {
        if (row.worker?.stage === "created") await this.stopWorker(row);
      }
      this.reconciled = true;
    }
    if (op === "drain") {
      await this.engine.pin();
      for (const row of this.ledger.rows.values()) {
        if (row.worker?.stage === "created") await this.stopWorker(row, interrupted());
      }
    }
    if (op === "canaries" || op === "admit") {
      requireThat(this.reconciled, "FENCED");
      await this.engine.pin();
      const previous = this.ledger.meta.canaries;
      const unfinished = previous.some((hash) => this.ledger.rows.get(hash)?.phase !== "ended");
      if (op === "canaries") {
        requireThat(fields(data, ["sessions"]) && Array.isArray(data.sessions) && [1, 2].includes(data.sessions.length) &&
          data.sessions.every(sessionId) && new Set(data.sessions).size === data.sessions.length);
        const canaries = data.sessions.map((session) => this.hash(session));
        if (unfinished) {
          requireThat(previous.length === canaries.length && previous.every((hash) => canaries.includes(hash)), "FENCED");
        } else {
          requireThat(canaries.every((hash) => !this.ledger.rows.has(hash)));
        }
        await this.ledger.admission("canaries", canaries);
      } else {
        requireThat(!unfinished, "FENCED");
        await this.ledger.admission("open");
      }
    }
    return this.status();
  }

  async checkSpace() {
    if (await this.disk()) return;
    for (const row of this.ledger.rows.values()) {
      if (row.worker?.stage === "created") await this.stopWorker(row, new SandboxError("DISK"));
    }
    throw new SandboxError("DISK");
  }

  async sweep() {
    if (!this.reconciled || this.ledger.failed) return;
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
    await this.reserveWorker();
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

  async reserveWorker() {
    const retained = [...this.ledger.rows.values()].filter((item) => item.worker && item.worker.stage !== "removed");
    let reserved = retained.length;
    if (reserved >= WORKER_LIMIT) {
      for (const item of retained) {
        if (item.worker.stage !== "created" || this.active.has(item.hash)) continue;
        const state = await this.engine.worker(item);
        if (state?.State.Running) continue;
        await this.stopWorker(item);
        reserved--;
      }
    }
    requireThat(reserved < WORKER_LIMIT, "LIMIT");
  }

  async start(hash, template) {
    const files = readTemplate(template, this.config.egress);
    const existing = this.ledger.rows.get(hash);
    if (existing) {
      requireThat(existing.phase !== "ended" && existing.phase !== "ending", "GONE");
      requireThat(existing.phase === "ready", "INDETERMINATE");
      await this.ensureWorker(existing);
      return { state: stateOf(existing.birth) };
    }
    const retained = [...this.ledger.rows.values()].filter((item) => item.phase !== "ended");
    const canary = this.ledger.meta.admission === "canaries";
    requireThat(retained.length < SESSION_LIMIT + (canary ? 2 : 0), "LIMIT");
    await this.reserveWorker();
    requireThat(!await this.engine.inspectContainer(this.engine.name("worker", hash)), "OWNERSHIP");
    let row = newRow(hash, nonce(), template.templateKey, "creating", "intent");
    await this.engine.workspace(row);
    await this.engine.pin();
    row = await this.ledger.write(row);
    await this.engine.createVolume(row);
    row = await this.ledger.write(row, { volume: "created" });
    row = await this.ensureWorker(row);
    if (files.length > 0) await this.files(row, { op: "writeFiles", files });
    await this.ledger.write(row, { phase: "ready" });
    return { state: stateOf(row.birth) };
  }

  async stopWorker(row, terminal) {
    requireThat(row.worker?.stage !== "intent", "INDETERMINATE");
    const command = this.active.get(row.hash);
    if (command && terminal !== undefined && command.outcome === undefined) {
      command.outcome = terminal;
      command.controller.abort();
    }
    try {
      const worker = await this.engine.worker(row);
      await this.engine.workspace(row, worker?.Id);
      if (row.worker?.stage === "created") {
        await this.engine.removeWorker(row);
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
    requireThat(row.volume !== "intent" && row.worker?.stage !== "intent", "INDETERMINATE");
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

  async execute(op, body) {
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
    if (op === "start") return this.start(hash, body.template);
    if (op === "resume" && !this.ledger.rows.has(hash)) {
      const missing = newRow(hash, null, null, "ended", null);
      await this.engine.worker(missing);
      await this.engine.workspace(missing);
    }
    let row = this.existing(hash, body.state);
    if (op !== "resume") requireThat(!this.active.has(hash), "BUSY");
    row = await this.ensureWorker(row);
    if (op === "resume") return { state: stateOf(row.birth) };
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
    requireThat(!command.inputBusy, "BUSY");
    command.inputBusy = true;
    command.eof = body.eof;
    try {
      await new Promise((resolve, reject) => {
        const abort = () => reject(interrupted());
        signal.throwIfAborted();
        signal.addEventListener("abort", abort, { once: true });
        const done = (error) => {
          signal.removeEventListener("abort", abort);
          if (error) reject(interrupted());
          else resolve();
        };
        if (body.eof) command.socket.end(done);
        else command.socket.write(body.data, done);
      });
    } finally {
      command.inputBusy = false;
    }
    return {};
  }

  async spawn(body, signal, send) {
    const hash = this.hash(body.session);
    const command = await this.serial(async () => {
      this.assertAdmitted("spawn", hash);
      requireThat(!signal.aborted, "IO");
      requireThat(!this.active.has(hash), "BUSY");
      await this.engine.pin();
      await this.checkSpace();
      const row = await this.ensureWorker(this.existing(hash, body.state));
      const value = { id: nonce(), stdin: body.stdin, row, controller: new AbortController() };
      this.active.set(hash, value);
      return value;
    });
    const deadline = AbortSignal.timeout(this.commandMs);
    const control = AbortSignal.any([command.controller.signal, signal, deadline]);
    let exec;
    let outcome;
    try {
      requireThat(!control.aborted, "IO");
      exec = await this.engine.exec(command.row.worker.id, [
        "command", body.cwd, body.command, body.stdin ? "stdin" : "closed",
      ], body.stdin, control, [`${CALL_ENV}=${JSON.stringify(body.env)}`]);
      command.socket = exec.socket;
      outcome = await commandEvents(exec, command.id, (event) => send(event, control), control);
    } catch (error) {
      outcome = deadline.aborted ? new SandboxError("TIMEOUT") : signal.aborted ? interrupted() : safeError(error);
    } finally {
      exec?.close();
    }
    return this.serial(async () => {
      try {
        if (command.outcome !== undefined) return command.outcome;
        if (outcome instanceof SandboxError) {
          await this.stopWorker(command.row, outcome);
          return command.outcome;
        }
        this.lastUsed.set(hash, this.now());
        return outcome;
      } finally {
        this.active.delete(hash);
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
