import { request } from "node:http";

import {
  DOCKER_SOCKET, HASH, HOME, IMAGE, IPC, MiB, NODE, PROGRAM, RELAY_PORT, ROOT,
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

  async call(method, path, data, { absent = false, statuses = [200, 201, 204] } = {}) {
    const body = data === undefined ? undefined : JSON.stringify(data);
    const options = {
      method, path: API + path, socketPath: this.socket, agent: false, signal: AbortSignal.timeout(TIMEOUT),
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

  async pin(capabilities = false) {
    const info = await this.call("GET", "/info");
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

  inspectContainer(name) {
    return this.call("GET", `/containers/${encoded(name)}/json`, undefined, { absent: true });
  }

  inspectVolume(name) {
    return this.call("GET", `/volumes/${encoded(name)}`, undefined, { absent: true });
  }

  listContainers(key, value) {
    return this.call("GET", `/containers/json?all=1&filters=${selector(key, value)}`);
  }

  async consumers(name) {
    const listed = await this.listContainers("volume", name);
    requireThat(Array.isArray(listed) && listed.every((item) => matches(item.Id, HASH) && Array.isArray(item.Mounts)), "INDETERMINATE");
    return listed.filter((item) => item.Mounts.some((mount) => mount.Type === "volume" && mount.Name === name))
      .map((item) => item.Id);
  }

  async inventory(rows) {
    const workerPrefix = `${this.name("worker")}-`;
    const volumePrefix = `${this.name("workspace")}-`;
    const containers = await this.listContainers("name", workerPrefix);
    const volumes = await this.call("GET", `/volumes?filters=${selector("name", volumePrefix)}`);
    requireThat(Array.isArray(containers) && (volumes.Volumes === null || Array.isArray(volumes.Volumes)), "INDETERMINATE");
    for (const item of containers) {
      for (const name of item.Names ?? []) {
        if (!name.startsWith(`/${workerPrefix}`)) continue;
        const row = rows.get(name.slice(workerPrefix.length + 1));
        requireThat(row?.worker?.stage === "created" && row.worker.id === item.Id, "OWNERSHIP");
      }
    }
    for (const item of volumes.Volumes ?? []) {
      if (!item.Name.startsWith(volumePrefix)) continue;
      const row = rows.get(item.Name.slice(volumePrefix.length));
      requireThat(row?.volume === "created", "OWNERSHIP");
    }
  }

  verifyVolume(volume, role, birth, session) {
    requireThat(volume?.Name === this.name(role, session) && volume.Driver === "local" && volume.Scope === "local" &&
      empty(volume.Options) && sameLabels(this.labels(role, birth, session), volume.Labels), "OWNERSHIP");
  }

  async proxy(birth) {
    if (birth !== null) this.verifyVolume(await this.inspectVolume(this.name("proxy-ipc")), "proxy-ipc", birth);
  }

  async workspace(row, workerId) {
    const name = this.name("workspace", row.hash);
    const volume = await this.inspectVolume(name);
    const consumers = await this.consumers(name);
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

  async image(id) {
    if (!this.images.has(id)) {
      const image = await this.call("GET", `/images/${encoded(id)}/json`);
      requireThat(matches(id, IMAGE) && image.Id === id && image.Os === "linux" &&
        Array.isArray(image.Config?.Env) && empty(image.Config.Volumes), "OWNERSHIP",
      "The exact worker image configuration could not be proved.");
      this.images.set(id, image.Config);
    }
    return this.images.get(id);
  }

  async verifyWorker(row, actual) {
    const spec = this.workerSpec(row);
    const image = await this.image(spec.Image);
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

  async worker(row) {
    const named = await this.inspectContainer(this.name("worker", row.hash));
    const id = row.worker?.stage === "created" ? row.worker.id : undefined;
    const found = id === undefined ? undefined : await this.inspectContainer(id);
    if (!named && !found) return undefined;
    requireThat(found && named?.Id === id, "OWNERSHIP");
    return this.verifyWorker(row, found);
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

  async removeWorker(row) {
    await this.pin();
    const worker = await this.worker(row);
    if (!worker) return;
    if (worker.State.Running) {
      await this.call("POST", `/containers/${worker.Id}/kill?signal=SIGKILL`).catch(() => {});
      const after = await this.worker(row);
      if (!after) return;
      requireThat(!after.State.Running, "INDETERMINATE");
    }
    await this.call("DELETE", `/containers/${worker.Id}?v=false&force=false`, undefined, { absent: true }).catch(() => {});
    requireThat(!(await this.worker(row)), "INDETERMINATE");
  }

  async exec(worker, args, stdin, signal, env = []) {
    const id = (await this.call("POST", `/containers/${worker}/exec`, {
      Cmd: [NODE, `${PROGRAM}/worker-exec.mjs`, ...args],
      User: "1000:1000", WorkingDir: ROOT, Privileged: false, Tty: false,
      AttachStdin: stdin, AttachStdout: true, AttachStderr: true, Env: env,
    })).Id;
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
        const status = await this.call("GET", `/exec/${id}/json`);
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
