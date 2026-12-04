import { request } from "node:http";

import {
  DOCKER_SOCKET, HASH, HOME, IMAGE, IPC, MiB, NODE, PROGRAM, RELAY_PORT, RELAY_START_MS, ROOT,
  SandboxError, hash, matches, parseJson, readBytes, requireThat,
} from "./protocol.mjs";

const API = "/v1.44";
const TIMEOUT = 15_000;
const MB = 1024 * MiB;
const encoded = encodeURIComponent;
const selector = (key, name) => encoded(JSON.stringify({ [key]: [name] }));
const empty = (value) => value == null || Object.keys(value).length === 0;
const sameList = (a, b) => Array.isArray(a) && a.length === b.length && a.every((item, i) => item === b[i]);
const environment = (items) => Object.fromEntries(items.map((item) => [item.slice(0, item.indexOf("=")), item]));
const sameEnvironment = (actual, expected) => Array.isArray(actual) &&
  sameList([...actual].sort(), Object.values(expected).sort());
const edenLabels = (actual) => Object.fromEntries(Object.entries(actual ?? {}).filter(([key]) => key.startsWith("dev.eden.")));
const sameLabels = (expected, actual) =>
  Object.keys(edenLabels(expected)).length === Object.keys(edenLabels(actual)).length &&
  Object.entries(edenLabels(expected)).every(([key, value]) => actual?.[key] === value);

export class Docker {
  constructor(config, { socket = DOCKER_SOCKET, prefix = "" } = {}) {
    this.config = config;
    this.socket = socket;
    this.prefix = prefix;
    this.key = hash(`${config.environment}\n${config.name}`).slice(0, 24);
    this.images = new Map();
  }

  async call(method, path, data, { absent = false, statuses = [200, 201, 204], signal } = {}) {
    requireThat(!signal?.aborted, "INDETERMINATE");
    const body = data === undefined ? undefined : JSON.stringify(data);
    const timeout = AbortSignal.timeout(TIMEOUT);
    const options = {
      method, path: API + path, socketPath: this.socket, agent: false, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: body === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    };
    try {
      const response = await new Promise((resolve, reject) => {
        const req = request(options, resolve);
        req.on("error", reject);
        req.end(body);
      });
      try {
        if (response.statusCode === 404 && absent) return undefined;
        requireThat(statuses.includes(response.statusCode), "INDETERMINATE");
        const bytes = await readBytes(response, 16 * MiB, "INDETERMINATE");
        return bytes.length > 0 ? parseJson(bytes, "INDETERMINATE") : {};
      } finally {
        response.destroy();
      }
    } catch {
      throw new SandboxError("INDETERMINATE");
    }
  }

  async pin(capabilities = false, signal) {
    const info = await this.call("GET", "/info", undefined, { signal });
    requireThat(info.ID === this.config.engineId && info.OSType === "linux", "OWNERSHIP",
      "The socket does not identify the recorded Linux Docker engine.");
    if (capabilities) {
      const version = /^(\d+)\.\d+\.\d+(?:[-+][\w.+-]+)?$/u.exec(info.ServerVersion);
      requireThat(version && Number(version[1]) >= 28 && !/(?:rc|beta|alpha|dev)/iu.test(info.ServerVersion) &&
        info.MemoryLimit === true && info.SwapLimit === true && info.PidsLimit === true && info.CpuCfsQuota === true &&
        info.SecurityOptions?.some((item) => /^name=seccomp,profile=(?:builtin|default)$/u.test(item)), "POLICY",
      "The engine lacks the supported version, default seccomp, or a required cgroup limit.");
    }
  }

  name(role, session) {
    const stem = `${this.prefix}eden-docker-${role}-${this.key}-${this.config.instance}`;
    return session === undefined ? stem : `${stem}-${session}`;
  }

  labels(role, birth, session) {
    const { projectId, environment, name, instance } = this.config;
    return {
      "dev.eden.manager": "eden", "dev.eden.schema": "1", "dev.eden.provider": "docker",
      "dev.eden.project": projectId, "dev.eden.environment": environment, "dev.eden.name": name,
      "dev.eden.instance": instance, "dev.eden.role": role, "dev.eden.birth": birth,
      ...(session === undefined ? {} : { "dev.eden.session": session }),
    };
  }

  inspectContainer(name, signal) {
    return this.call("GET", `/containers/${encoded(name)}/json`, undefined, { absent: true, signal });
  }

  inspectVolume(name, signal) {
    return this.call("GET", `/volumes/${encoded(name)}`, undefined, { absent: true, signal });
  }

  listContainers(key, value, signal) {
    return this.call("GET", `/containers/json?all=1&filters=${selector(key, value)}`, undefined, { signal });
  }

  async consumers(name, signal) {
    const listed = await this.listContainers("volume", name, signal);
    requireThat(Array.isArray(listed) && listed.every((item) => matches(item.Id, HASH) && Array.isArray(item.Mounts)), "INDETERMINATE");
    return listed.filter((item) => item.Mounts.some((mount) => mount.Type === "volume" && mount.Name === name))
      .map((item) => item.Id);
  }

  async inventory(rows, signal, disputed) {
    const workerPrefix = `${this.name("worker")}-`;
    const volumePrefix = `${this.name("workspace")}-`;
    const label = `dev.eden.instance=${this.config.instance}`;
    const labeled = (labels, role) => labels?.["dev.eden.instance"] === this.config.instance && labels["dev.eden.role"] === role;
    const [workerNames, workerLabels, volumeNames, volumeLabels] = await Promise.all([
      this.listContainers("name", workerPrefix, signal), this.listContainers("label", label, signal),
      this.call("GET", `/volumes?filters=${selector("name", volumePrefix)}`, undefined, { signal }),
      this.call("GET", `/volumes?filters=${selector("label", label)}`, undefined, { signal }),
    ]);
    for (const containers of [workerNames, workerLabels]) {
      requireThat(Array.isArray(containers), "INDETERMINATE");
      for (const item of containers) {
        requireThat(matches(item?.Id, HASH) && Array.isArray(item.Names) && item.Names.every((name) => typeof name === "string"),
          "INDETERMINATE");
        const names = item.Names.filter((name) => name.startsWith(`/${workerPrefix}`));
        if (names.length === 0 && !labeled(item.Labels, "worker")) continue;
        requireThat(names.length === 1, "OWNERSHIP");
        const hash = names[0].slice(workerPrefix.length + 1);
        if (disputed?.has(hash)) continue;
        const row = rows.get(hash);
        requireThat(row?.worker?.stage === "created" && row.worker.id === item.Id &&
          Object.entries(this.labels("worker", row.worker.birth, hash)).every(([key, value]) => item.Labels?.[key] === value),
        "OWNERSHIP");
      }
    }
    for (const volumes of [volumeNames, volumeLabels]) {
      requireThat(volumes?.Warnings == null || (Array.isArray(volumes.Warnings) && volumes.Warnings.length === 0), "INDETERMINATE");
      requireThat(volumes?.Volumes === null || Array.isArray(volumes?.Volumes), "INDETERMINATE");
      for (const item of volumes.Volumes ?? []) {
        requireThat(typeof item?.Name === "string", "INDETERMINATE");
        if (!item.Name.startsWith(volumePrefix) && !labeled(item.Labels, "workspace")) continue;
        requireThat(item.Name.startsWith(volumePrefix), "OWNERSHIP");
        const hash = item.Name.slice(volumePrefix.length);
        if (disputed?.has(hash)) continue;
        const row = rows.get(hash);
        requireThat(row?.volume === "created", "OWNERSHIP");
        this.verifyVolume(item, "workspace", row.birth, row.hash);
      }
    }
  }

  verifyVolume(volume, role, birth, session) {
    requireThat(volume?.Name === this.name(role, session) && volume.Driver === "local" && volume.Scope === "local" &&
      empty(volume.Options) && sameLabels(this.labels(role, birth, session), volume.Labels), "OWNERSHIP");
  }

  async proxy(birth) {
    if (birth !== null) this.verifyVolume(await this.inspectVolume(this.name("proxy-ipc")), "proxy-ipc", birth);
  }

  async workspace(row, workerId, signal) {
    const name = this.name("workspace", row.hash);
    const volume = await this.inspectVolume(name, signal);
    const consumers = await this.consumers(name, signal);
    requireThat(consumers.every((id) => workerId !== undefined && id === workerId) &&
      (workerId === undefined || consumers.length === 1), "OWNERSHIP");
    if (!volume) {
      requireThat(consumers.length === 0, "OWNERSHIP");
      return undefined;
    }
    requireThat(row.volume === "created", "OWNERSHIP");
    this.verifyVolume(volume, "workspace", row.birth, row.hash);
    return volume;
  }

  async createVolume(row) {
    const name = this.name("workspace", row.hash);
    const volume = await this.call("POST", "/volumes/create", {
      Name: name, Driver: "local", DriverOpts: {}, Labels: this.labels("workspace", row.birth, row.hash),
    });
    this.verifyVolume(volume, "workspace", row.birth, row.hash);
  }

  async deleteVolume(row) {
    await this.pin();
    if (await this.workspace(row)) {
      await this.call("DELETE", `/volumes/${encoded(this.name("workspace", row.hash))}`, undefined, { absent: true }).catch(() => {});
      requireThat(!(await this.workspace(row)), "INDETERMINATE");
    }
  }

  workerSpec(row) {
    const egress = row.worker.proxyBirth === null ? "none" : this.config.egress;
    const proxy = `http://127.0.0.1:${RELAY_PORT}`;
    return {
      Image: row.worker.imageId,
      Entrypoint: [`${PROGRAM}/worker-init`], Cmd: [egress], WorkingDir: ROOT, User: "1000:1000",
      Env: [`HOME=${HOME}`, "TMPDIR=/tmp", "LANG=C.UTF-8", "TERM=dumb",
        ...(egress === "none" ? [] : [`HTTPS_PROXY=${proxy}`, `https_proxy=${proxy}`])],
      Labels: this.labels("worker", row.worker.birth, row.hash),
      HostConfig: {
        NetworkMode: "none", ReadonlyRootfs: true, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges:true"],
        Tmpfs: { "/tmp": "rw,nosuid,nodev,mode=1777,size=128m" }, IpcMode: "private", ShmSize: 64 * MiB,
        CgroupnsMode: "private", NanoCpus: 1_000_000_000, Memory: MB, MemorySwap: MB, PidsLimit: 256,
        RestartPolicy: { Name: "no" }, LogConfig: { Type: "none" }, Init: false,
        Mounts: [
          { Type: "volume", Source: this.name("workspace", row.hash), Target: ROOT, ReadOnly: false },
          ...(egress === "none" ? [] : [{
            Type: "volume", Source: this.name("proxy-ipc"), Target: IPC, ReadOnly: true, VolumeOptions: { NoCopy: true },
          }]),
        ],
      },
    };
  }

  async image(id, signal) {
    if (!this.images.has(id)) {
      const image = await this.call("GET", `/images/${encoded(id)}/json`, undefined, { signal });
      requireThat(matches(id, IMAGE) && image.Id === id && image.Os === "linux" &&
        Array.isArray(image.Config?.Env) && empty(image.Config.Volumes), "OWNERSHIP",
      "The exact worker image configuration could not be proved.");
      this.images.set(id, image.Config);
    }
    return this.images.get(id);
  }

  async verifyWorker(row, actual, signal) {
    const spec = this.workerSpec(row);
    const image = await this.image(spec.Image, signal);
    const { Config: config, State: state, HostConfig: host, Mounts: mounts, NetworkSettings: net } = actual;
    requireThat(config && state && host && net && actual.Image === spec.Image && actual.Id === row.worker.id &&
      actual.Name === `/${this.name("worker", row.hash)}` &&
      sameLabels({ ...image.Labels, ...spec.Labels }, config.Labels) &&
      config.User === spec.User && config.WorkingDir === ROOT && !config.OpenStdin && !config.Tty &&
      empty(config.ExposedPorts) && sameList(config.Entrypoint, spec.Entrypoint) && sameList(config.Cmd, spec.Cmd) &&
      sameEnvironment(config.Env, { ...environment(image.Env), ...environment(spec.Env) }), "OWNERSHIP");
    const expected = spec.HostConfig;
    requireThat(host.NetworkMode === "none" && Object.keys(net.Networks ?? {}).every((key) => key === "none") &&
      empty(net.Ports) && !host.PublishAllPorts && empty(host.PortBindings) && !host.Privileged && !host.AutoRemove &&
      !host.PidMode && !host.UsernsMode && !host.UTSMode && empty(host.CapAdd) && empty(host.Binds) &&
      empty(host.VolumesFrom) && empty(host.Devices) && empty(host.DeviceRequests) && empty(host.DeviceCgroupRules) &&
      empty(host.GroupAdd) && empty(host.Sysctls) && host.Init === false &&
      host.ReadonlyRootfs === true && host.CgroupnsMode === expected.CgroupnsMode && host.IpcMode === expected.IpcMode &&
      host.ShmSize === expected.ShmSize && host.NanoCpus === expected.NanoCpus && host.Memory === expected.Memory &&
      host.MemorySwap === expected.MemorySwap && host.PidsLimit === expected.PidsLimit &&
      host.RestartPolicy?.Name === "no" && host.LogConfig?.Type === "none" &&
      sameList(host.CapDrop, expected.CapDrop) && sameList(host.SecurityOpt, expected.SecurityOpt) &&
      Object.keys(host.Tmpfs ?? {}).length === 1 && host.Tmpfs["/tmp"] === expected.Tmpfs["/tmp"], "OWNERSHIP");
    requireThat(Array.isArray(mounts) &&
      mounts.length === expected.Mounts.length &&
      expected.Mounts.every((want) => mounts.some((mount) => mount.Type === "volume" && mount.Driver === "local" &&
        mount.Name === want.Source && mount.Destination === want.Target && mount.RW === !want.ReadOnly)) &&
      typeof state.Running === "boolean" && !state.Paused && !state.Restarting, "OWNERSHIP");
    return actual;
  }

  async worker(row, signal) {
    const named = await this.inspectContainer(this.name("worker", row.hash), signal);
    const id = row.worker?.stage === "created" ? row.worker.id : undefined;
    const found = id === undefined ? undefined : await this.inspectContainer(id, signal);
    if (!named && !found) return undefined;
    requireThat(found && named?.Id === id, "OWNERSHIP");
    return this.verifyWorker(row, found, signal);
  }

  async recoverCreate(row) {
    const named = await this.inspectContainer(this.name("worker", row.hash));
    if (row.volume === "intent") {
      requireThat(!named, "OWNERSHIP");
      const volume = await this.workspace({ ...row, volume: "created" });
      return { volume: volume ? "created" : "not-created" };
    }
    requireThat(row.worker?.stage === "intent", "INDETERMINATE");
    if (!named) {
      await this.workspace(row);
      return { worker: { ...row.worker, stage: "not-created" } };
    }
    requireThat(matches(named.Id, HASH), "INDETERMINATE");
    const worker = { ...row.worker, stage: "created", id: named.Id };
    const recovered = { ...row, worker };
    requireThat(await this.worker(recovered), "INDETERMINATE");
    requireThat(await this.workspace(recovered, worker.id), "OWNERSHIP");
    await this.proxy(worker.proxyBirth);
    return { worker };
  }

  async createWorker(row) {
    const spec = this.workerSpec(row);
    await this.image(spec.Image);
    const created = await this.call("POST", `/containers/create?name=${encoded(this.name("worker", row.hash))}`, spec);
    requireThat(matches(created.Id, HASH), "INDETERMINATE");
    return created.Id;
  }

  async startWorker(row) {
    await this.pin();
    const worker = await this.worker(row);
    requireThat(worker && !worker.State.Running, "OWNERSHIP");
    await this.call("POST", `/containers/${worker.Id}/start`);
    requireThat((await this.worker(row))?.State.Running, "INDETERMINATE");
  }

  async relayReady(row, signal) {
    const exec = await this.exec(row.worker.id, ["relay-ready"], false,
      AbortSignal.any([signal, AbortSignal.timeout(RELAY_START_MS + 5000)]));
    try {
      let output = "";
      for await (const frame of exec.frames) {
        requireThat(frame.stdout && output.length + frame.data.length <= 32, "INDETERMINATE");
        output += frame.data.toString("utf8");
      }
      await exec.finished();
      requireThat(output === '{"ready":true}\n' || output === '{"ready":false}\n', "INDETERMINATE");
      return output === '{"ready":true}\n';
    } finally {
      exec.close();
    }
  }

  async removeWorker(row, signal) {
    await this.pin(false, signal);
    const worker = await this.worker(row, signal);
    if (!worker) return;
    if (worker.State.Running) {
      await this.call("POST", `/containers/${worker.Id}/kill?signal=SIGKILL`, undefined, { signal }).catch(() => {});
      const after = await this.worker(row, signal);
      if (!after) return;
      requireThat(!after.State.Running, "INDETERMINATE");
    }
    await this.call("DELETE", `/containers/${worker.Id}?v=false&force=false`, undefined, { absent: true, signal }).catch(() => {});
    requireThat(!(await this.worker(row, signal)), "INDETERMINATE");
  }

  async exec(worker, args, stdin, signal, env = []) {
    const id = (await this.call("POST", `/containers/${worker}/exec`, {
      Cmd: [NODE, `${PROGRAM}/worker-exec.mjs`, ...args],
      User: "1000:1000", WorkingDir: ROOT, Privileged: false, Tty: false,
      AttachStdin: stdin, AttachStdout: true, AttachStderr: true, Env: env,
    }, { signal })).Id;
    requireThat(matches(id, HASH) && !signal.aborted, "INDETERMINATE");
    const body = JSON.stringify({ Detach: false, Tty: false });
    const socket = await new Promise((resolve, reject) => {
      const req = request({
        method: "POST", path: `${API}/exec/${id}/start`, socketPath: this.socket, agent: false,
        signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT)]),
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), Connection: "Upgrade", Upgrade: "tcp" },
      });
      req.on("error", reject);
      req.on("response", (res) => {
        res.destroy();
        reject(new SandboxError("INDETERMINATE"));
      });
      req.on("upgrade", (res, socket, head) => {
        if (res.statusCode !== 101 || res.headers["content-type"] !== "application/vnd.docker.multiplexed-stream") {
          socket.destroy();
          reject(new SandboxError("INDETERMINATE"));
          return;
        }
        socket.on("error", () => {});
        socket.allowHalfOpen = true;
        if (head.length) socket.unshift(head);
        resolve(socket);
      });
      req.end(body);
    });
    const interrupt = () => socket.destroy(new SandboxError("INDETERMINATE"));
    if (signal.aborted) interrupt();
    else signal.addEventListener("abort", interrupt, { once: true });
    return {
      socket,
      frames: dockerFrames(socket),
      finished: async () => {
        const status = await this.call("GET", `/exec/${id}/json`, undefined, { signal });
        requireThat(status.ID === id && status.ContainerID === worker && status.Running === false &&
          status.ExitCode === 0, "INDETERMINATE");
      },
      close: () => {
        signal.removeEventListener("abort", interrupt);
        socket.destroy();
      },
    };
  }
}

async function* dockerFrames(socket) {
  let waiting = Buffer.alloc(0);
  for await (const chunk of socket) {
    waiting = waiting.length === 0 ? chunk : Buffer.concat([waiting, chunk]);
    while (waiting.length >= 8) {
      const stream = waiting.readUInt32BE(0);
      const length = waiting.readUInt32BE(4);
      requireThat((stream === 0x01000000 || stream === 0x02000000) && length <= MiB, "INDETERMINATE");
      if (waiting.length < 8 + length) break;
      yield { stdout: stream === 0x01000000, data: waiting.subarray(8, 8 + length) };
      waiting = waiting.subarray(8 + length);
    }
  }
  requireThat(waiting.length === 0, "INDETERMINATE");
}
