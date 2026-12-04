import { once } from "node:events";
import { createServer } from "node:http";

const idOf = (n) => n.toString(16).padStart(64, "0");
const api = "/v1.44";
export const workerImage = "sha256:" + "a".repeat(64);
export const engineId = "sandbox-fake-engine";
const imageEnv = ["PATH=/usr/local/bin:/usr/bin:/bin", "NODE_VERSION=24"];

function marshal(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(data === undefined ? undefined : JSON.stringify(data));
}

function frame(socket, value) {
  if (socket.destroyed) return;
  const data = Buffer.from(`${JSON.stringify(value)}\n`);
  const header = Buffer.alloc(8);
  header[0] = 1;
  header.writeUInt32BE(data.length, 4);
  socket.write(Buffer.concat([header, data]));
}

export async function fakeEngine(socketPath) {
  const volumes = new Map();
  const containers = new Map();
  const execs = new Map();
  const faults = {
    createVolume: false, createWorker: false, deleteVolume: false, blockedDelete: false, blockedKill: false, pauseVolume: null,
    pauseList: null, workerRemoved: null, startWorker: false, relayReady: true, volumeWarnings: null, writeFiles: false,
  };
  let pinned = engineId;
  let n = 0;
  const container = (name) => containers.get(name) ?? [...containers.values()].find((c) => c.Name === `/${name}`);
  const stop = (worker) => {
    worker.State.Running = false;
    for (const exec of execs.values()) {
      if (exec.ContainerID === worker.Id && exec.Running) {
        exec.Running = false;
        exec.ExitCode = 137;
        exec.socket?.end();
      }
    }
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://engine.invalid");
    const path = decodeURIComponent(url.pathname.slice(api.length));
    const filters = JSON.parse(url.searchParams.get("filters") ?? "{}");
    const label = filters.label?.[0]?.split("=");
    const hasLabel = (labels) => !label || labels?.[label[0]] === label[1];
    const collect = async () => {
      const parts = [];
      for await (const part of req) parts.push(part);
      return JSON.parse(Buffer.concat(parts));
    };
    try {
      if (!url.pathname.startsWith(api)) return marshal(res, 404);
      if (req.method === "GET" && path === "/info") return marshal(res, 200, {
        ID: pinned, OSType: "linux", ServerVersion: "28.5.2", MemoryLimit: true, SwapLimit: true, PidsLimit: true,
        CpuCfsQuota: true, SecurityOptions: ["name=seccomp,profile=builtin"],
      });
      if (req.method === "GET" && path === `/images/${workerImage}/json`) {
        return marshal(res, 200, { Id: workerImage, Os: "linux", Config: { Env: imageEnv, Labels: {} } });
      }
      if (req.method === "GET" && path === "/volumes") return marshal(res, 200, {
        Volumes: [...volumes.values()].filter((v) => v.Name.includes(filters.name?.[0] ?? "") && hasLabel(v.Labels)),
        Warnings: faults.volumeWarnings,
      });
      if (req.method === "GET" && path === "/containers/json") {
        if (faults.pauseList) await faults.pauseList(filters);
        return marshal(res, 200, [...containers.values()].filter((c) => hasLabel(c.Config.Labels) &&
          (!filters.name || c.Name.includes(filters.name[0])) &&
          (!filters.volume || c.Mounts.some((m) => m.Type === "volume" && m.Name === filters.volume[0])))
          .map(({ Id, Name, Mounts, Config }) => ({ Id, Names: [Name], Mounts, Labels: Config.Labels })));
      }
      if (req.method === "POST" && path === "/volumes/create") {
        const body = await collect();
        if (faults.createVolume === "absent") return marshal(res, 500);
        const { Name, Driver, DriverOpts, Labels } = body;
        const value = { Name, Driver, Scope: "local", Labels, Options: DriverOpts, files: new Map() };
        if (!volumes.has(Name)) volumes.set(Name, value);
        if (faults.pauseVolume) await faults.pauseVolume();
        if (faults.createVolume) return req.socket.destroy();
        return marshal(res, 201, volumes.get(Name));
      }
      if (req.method === "POST" && path === "/containers/create") {
        const body = await collect();
        if (faults.createWorker === "absent") return marshal(res, 500);
        const Id = idOf(++n);
        const { image, Image, HostConfig, ...options } = body;
        if (image || !Image) return marshal(res, 400);
        const env = new Map([...imageEnv, ...options.Env].map((item) => [item.split("=")[0], item]));
        const Name = "/" + url.searchParams.get("name");
        if (container(Name.slice(1))) return marshal(res, 409);
        const Mounts = HostConfig.Mounts.map(({ Type, Source, Target, ReadOnly }) => ({
          Type, Name: Source, Driver: "local", Destination: Target, RW: !ReadOnly,
        }));
        containers.set(Id, {
          Id, Name, Image, HostConfig, Mounts,
          Config: { ...options, Env: [...env.values()] },
          State: { Running: false }, NetworkSettings: { Networks: { none: {} } },
        });
        if (faults.createWorker) return req.socket.destroy();
        return marshal(res, 201, { Id });
      }
      const volumeMatch = /^\/volumes\/([^/]+)$/u.exec(path);
      if (volumeMatch) {
        const [, name] = volumeMatch;
        if (!volumes.has(name)) return marshal(res, 404);
        if (req.method === "GET") return marshal(res, 200, volumes.get(name));
        if (req.method === "DELETE") {
          if (faults.blockedDelete || [...containers.values()].some((c) => c.Mounts.some((m) => m.Name === name))) return marshal(res, 409);
          volumes.delete(name);
          if (faults.deleteVolume) return req.socket.destroy();
          return marshal(res, 204);
        }
      }
      const containerMatch = /^\/containers\/([^/]+)(?:\/(json|start|kill|exec))?$/u.exec(path);
      if (containerMatch) {
        const [, name, op] = containerMatch;
        const target = container(name);
        if (!target) return marshal(res, 404);
        if (req.method === "GET" && op === "json") return marshal(res, 200, target);
        if (req.method === "POST" && op === "start") {
          if (faults.startWorker) return marshal(res, 500);
          target.State.Running = true;
          return marshal(res, 204);
        }
        if (req.method === "POST" && op === "kill") {
          if (faults.blockedKill) return marshal(res, 500);
          stop(target);
          return marshal(res, 204);
        }
        if (req.method === "POST" && op === "exec" && target.State.Running) {
          const Id = idOf(++n);
          execs.set(Id, { ID: Id, ContainerID: target.Id, config: await collect(), Running: false, ExitCode: 0 });
          return marshal(res, 201, { Id });
        }
        if (req.method === "DELETE" && !target.State.Running) {
          containers.delete(target.Id);
          faults.workerRemoved?.(target);
          return marshal(res, 204);
        }
      }
      const execMatch = /^\/exec\/([^/]+)\/json$/u.exec(path);
      if (req.method === "GET" && execMatch && execs.has(execMatch[1])) {
        const { ID, ContainerID, Running, ExitCode } = execs.get(execMatch[1]);
        return marshal(res, 200, { ID, ContainerID, Running, ExitCode });
      }
      marshal(res, 404);
    } catch {
      marshal(res, 500);
    }
  });

  server.on("upgrade", (req, socket, head) => {
    const exec = execs.get(req.url?.split("/")[3]);
    if (!exec) return socket.destroy();
    const worker = containers.get(exec.ContainerID);
    const workspace = volumes.get(worker.Mounts[0].Name).files;
    const [,, mode,, command] = exec.config.Cmd;
    socket.allowHalfOpen = true;
    exec.socket = socket;
    exec.Running = true;
    let skip = Number(req.headers["content-length"]);
    const input = [];
    const consume = (chunk) => {
      const offset = Math.min(skip, chunk.length);
      skip -= offset;
      if (offset < chunk.length) input.push(chunk.subarray(offset));
    };
    consume(head);
    socket.on("data", consume);
    socket.on("error", () => {});
    const end = (value) => {
      if (value) frame(socket, value);
      exec.Running = false;
      socket.end();
    };
    const output = (type, value) => frame(socket, { type, data: Buffer.from(value).toString("base64") });
    socket.write("HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\n\r\n");
    if (mode === "files") {
      socket.on("end", () => {
        const body = JSON.parse(Buffer.concat(input));
        if (body.op === "writeFiles") {
          for (const file of body.files) {
            workspace.set(file.path, file.data);
            if (faults.writeFiles) return end({ error: "IO" });
          }
        }
        if (body.op === "readFile") return end({ data: workspace.get(body.path) ?? null });
        if (body.op === "removePath" && !workspace.delete(body.path) && !body.force) return end({ error: "IO" });
        end({});
      });
    } else if (mode === "relay-ready") {
      void Promise.resolve(typeof faults.relayReady === "function" ? faults.relayReady(worker) : faults.relayReady)
        .then((ready) => end({ ready }));
    } else {
      frame(socket, { type: "started" });
      if (command === "hold") return;
      if (command === "raw") {
        output("stdout", Buffer.from([0, 255]));
        output("stderr", "err");
        socket.on("end", () => {
          output("stdout", Buffer.concat(input));
          end({ type: "exit", exitCode: 7 });
        });
      } else if (command === "overflow") {
        for (let i = 0; i < 17; i++) output("stdout", Buffer.alloc(64 * 1024));
      } else if (command === "unobserved") {
        end();
      } else {
        output("stdout", "done");
        end({ type: "exit", exitCode: 0 });
      }
    }
  });
  server.listen(socketPath);
  await once(server, "listening");
  return {
    volumes, containers, faults, stop,
    changeId: (id) => { pinned = id; },
    foreign(name, mount) {
      const Id = idOf(++n);
      const foreign = {
        Id, Name: `/${name}`, State: { Running: true }, Config: { Labels: {} },
        Mounts: mount ? [{ Type: "volume", Name: mount, Destination: "/stolen" }] : [],
      };
      containers.set(Id, foreign);
      return foreign;
    },
    close: async () => {
      for (const exec of execs.values()) exec.socket?.destroy();
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
    },
  };
}
