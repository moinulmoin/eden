import { createHash, randomBytes } from "node:crypto";
import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { createConnection, isIP } from "node:net";
import { join, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const COMPILE = ".output/.eve/compile";
const HELPER = `${COMPILE}/eden-docker-sandbox-canary.mjs`;
const BINDING = `${COMPILE}/eden-docker-sandbox-root.mjs`;
const METADATA = `${COMPILE}/eden-docker-sandbox-canary.json`;
const MANIFEST = `${COMPILE}/compiled-agent-manifest.json`;
const PREPARED = `${COMPILE}/sandbox-prepared-artifacts.json`;
const PROVIDER = "@moinulmoin/eden-sandbox-docker";
const HASH = /^[0-9a-f]{64}$/u;
const PROBE = "EVE_DOCKER_SANDBOX_PROBE";
const ISOLATION = "EVE_DOCKER_SANDBOX_ISOLATION";
const READY = "EVE_DOCKER_SANDBOX_CANARY_READY";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const keys = (value, expected) => object(value) && Object.keys(value).sort().join(",") === [...expected].sort().join(",");
const requireThat = (condition, code = PROBE) => { if (!condition) throw Object.assign(new Error(code), { code }); };
const sessionId = (id) => typeof id === "string" && id.length > 0 && Buffer.byteLength(id) <= 1024 &&
  Buffer.from(id).toString("utf8") === id && ![...id].some((char) => char.charCodeAt(0) < 32 || char === "\u007f");

async function bounded(promise, ms, code = PROBE) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(code), { code })), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function regular(root, path, max = 64 * 1024 * 1024) {
  const file = join(root, path);
  const before = await lstat(file);
  requireThat(before.isFile() && before.nlink === 1 && before.size <= max && await realpath(file) === file);
  const bytes = await readFile(file);
  const after = await lstat(file);
  requireThat(bytes.length <= max && before.ino === after.ino && before.dev === after.dev &&
    before.size === after.size && before.mtimeMs === after.mtimeMs && after.nlink === 1);
  return bytes;
}

async function installed(root, selection) {
  requireThat(keys(selection, ["egress", "providerVersion"]) && ["none", "registries", "public"].includes(selection.egress) &&
    typeof selection.providerVersion === "string" && /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(selection.providerVersion));
  let eveRoot;
  for (const [name, version] of [["eve", "1.7.0"], ["@workflow/world-postgres", "5.5.2"], [PROVIDER, selection.providerVersion]]) {
    const path = await realpath(join(root, "node_modules", name));
    requireThat(path.startsWith(`${root}/node_modules/`));
    const manifest = JSON.parse((await regular(path, "package.json", 1024 * 1024)).toString("utf8"));
    requireThat(manifest.name === name && manifest.version === version);
    if (name === "eve") eveRoot = path;
  }
  return eveRoot;
}

async function capture(root, selection) {
  const eveRoot = await installed(root, selection);
  const manifestBytes = await regular(root, MANIFEST);
  const preparedBytes = await regular(root, PREPARED);
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  const prepared = JSON.parse(preparedBytes.toString("utf8"));
  const sandbox = manifest.sandbox;
  const exportName = sandbox?.exportName ?? "default";
  requireThat(manifest.version === 57 && typeof manifest.appRoot === "string" && posix.isAbsolute(manifest.appRoot) &&
    object(sandbox) && sandbox.inheritsParent === undefined && sandbox.providerName === "eden-docker" &&
    typeof sandbox.sourceId === "string" && sandbox.sourceId.length > 0 &&
    typeof exportName === "string" && exportName.length > 0 && sandbox.environmentExportName === "environment");
  const backing = manifest.bindings?.[sandbox.sourceId]?.backing;
  requireThat(backing?.kind === "filesystem" && typeof backing.sourcePath === "string" && posix.isAbsolute(backing.sourcePath));
  const sourcePath = posix.relative(manifest.appRoot, backing.sourcePath);
  requireThat(sourcePath.startsWith("agent/") && sourcePath.split("/").every((part) => part !== ".." && part !== ""));
  const source = await regular(root, sourcePath, 1024 * 1024);
  const revisionHash = createHash("sha256").update("sandbox-source\0").update(source).digest("hex");
  requireThat(sandbox.revisionHash === revisionHash && keys(prepared, ["kind", "version", "entries"]) &&
    prepared.kind === "eve-sandbox-prepared-artifacts" && prepared.version === 2 && Array.isArray(prepared.entries));
  const entries = prepared.entries.filter((entry) => entry.nodeId === "__root__");
  requireThat(entries.length === 1 && keys(entries[0], ["nodeId", "providerName", "artifact"]) && entries[0].providerName === "eden-docker");
  const artifact = entries[0].artifact;
  requireThat(keys(artifact, ["provider", "version", "egress", "templateKey", "seeds"]) && artifact.provider === "eden-docker" &&
    artifact.version === 1 && artifact.egress === selection.egress && HASH.test(artifact.templateKey) &&
    Array.isArray(artifact.seeds) && artifact.seeds.length <= 1024);
  const descriptorBytes = await regular(root, `.eve/sandbox-cache/eden-docker/templates/${artifact.templateKey}/descriptor.json`);
  requireThat(isDeepStrictEqual(JSON.parse(descriptorBytes.toString("utf8")), artifact));
  return {
    eveRoot, manifest, artifact,
    metadata: {
      version: 1, nodeId: "__root__", provider: "eden-docker", protocol: 1,
      providerVersion: selection.providerVersion, egress: selection.egress,
      sourceId: sandbox.sourceId, sourcePath, exportName,
      environmentExportName: sandbox.environmentExportName, revisionHash,
      manifestSha256: sha256(manifestBytes), preparedSha256: sha256(preparedBytes),
      artifactSha256: sha256(JSON.stringify(artifact)), descriptorSha256: sha256(descriptorBytes),
      templateKey: artifact.templateKey,
    },
  };
}

async function privateModule(eveRoot, path) {
  return import(pathToFileURL(join(eveRoot, "dist/src", `${path}.js`)).href);
}

async function materialize(root, selection) {
  const captured = await capture(root, selection);
  const { bundleAuthoredModuleCode } = await privateModule(captured.eveRoot, "internal/authored-module-loader");
  const code = await bundleAuthoredModuleCode(join(root, captured.metadata.sourcePath), {
    appRoot: root, externalDependencies: captured.manifest.config?.build?.externalDependencies ?? [],
  });
  requireThat(typeof code === "string" && code.length > 0 && Buffer.byteLength(code) <= 8 * 1024 * 1024);
  await writeFile(join(root, BINDING), code, { flag: "wx", mode: 0o600 });
  const metadata = {
    ...captured.metadata,
    bindingSha256: sha256(await regular(root, BINDING, 8 * 1024 * 1024)),
    helperSha256: sha256(await regular(root, HELPER, 128 * 1024)),
  };
  await writeFile(join(root, METADATA), `${JSON.stringify(metadata)}\n`, { flag: "wx", mode: 0o600 });
  const after = await capture(root, selection);
  requireThat(isDeepStrictEqual(after.metadata, captured.metadata));
}

async function load(root, expected) {
  requireThat(process.env.EVE_DEV !== "1");
  requireThat(keys(expected, ["metadata", "metadataSha256"]) && object(expected.metadata) && HASH.test(expected.metadataSha256));
  const captured = await capture(root, { egress: expected.metadata.egress, providerVersion: expected.metadata.providerVersion });
  const metadataBytes = await regular(root, METADATA, 16 * 1024);
  const metadata = {
    ...captured.metadata,
    bindingSha256: sha256(await regular(root, BINDING, 8 * 1024 * 1024)),
    helperSha256: sha256(await regular(root, HELPER, 128 * 1024)),
  };
  requireThat(isDeepStrictEqual(metadata, expected.metadata) && sha256(metadataBytes) === expected.metadataSha256 &&
    isDeepStrictEqual(JSON.parse(metadataBytes.toString("utf8")), metadata));
  const namespace = await import(pathToFileURL(join(root, BINDING)).href);
  const { resolveSandboxDefinition } = await privateModule(captured.eveRoot, "runtime/resolve-sandbox");
  const { loadSandboxPreparedArtifact } = await privateModule(captured.eveRoot, "runtime/sandbox/prepared-artifacts");
  const { ensureSandboxAccess } = await privateModule(captured.eveRoot, "execution/sandbox/ensure");
  const { getSandboxEnvironmentRuntime } = await privateModule(captured.eveRoot, "shared/sandbox-environment");
  const definition = await resolveSandboxDefinition(captured.manifest.sandbox, {
    nodes: { __root__: { modules: { [metadata.sourceId]: namespace } } },
  }, "__root__");
  const compiledArtifactsSource = { kind: "disk", appRoot: join(root, ".output"), sandboxAppRoot: root };
  const artifact = await loadSandboxPreparedArtifact({ compiledArtifactsSource, nodeId: "__root__", providerName: "eden-docker" });
  const provider = getSandboxEnvironmentRuntime(definition.environment);
  requireThat(definition.kind === "independent" && provider.providerName === "eden-docker" && provider.stateProtocolVersion === 1 &&
    isDeepStrictEqual(artifact, captured.artifact));
  return {
    provider, artifact,
    access: (sessionId) => ensureSandboxAccess({
      compiledArtifactsSource, nodeId: "__root__", sessionId, ownsSandbox: true, shutdownTracking: "none", state: null,
      registry: { sandbox: { definition, workspaceResourceRoot: captured.manifest.workspaceResourceRoot } },
    }),
    context: (id) => ({
      kind: "session", session: { id, auth: { current: null, initiator: null }, turn: { id: "sandbox-canary", sequence: 0 } },
      resolveProjectPath: (path) => resolve(root, path), storagePath: join(root, ".eve/sandbox-cache"),
    }),
  };
}

async function bytes(stream, max = 4096) {
  const reader = stream.getReader();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return Buffer.concat(chunks);
      length += chunk.value.length;
      requireThat(length <= max);
      chunks.push(Buffer.from(chunk.value));
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function command(sandbox, script, input, commands) {
  const running = await bounded(sandbox.spawn({
    command: script, workingDirectory: "/workspace", env: {}, stdin: input !== undefined, signal: AbortSignal.timeout(15_000),
  }), 20_000);
  const record = { running, waited: false };
  commands.push(record);
  const wait = running.wait().then((result) => { record.waited = true; return result; });
  const output = bytes(running.stdout);
  const error = bytes(running.stderr);
  const write = input === undefined ? Promise.resolve() : (async () => {
    requireThat(running.stdin !== undefined);
    const writer = running.stdin.getWriter();
    try {
      await writer.write(Buffer.from(JSON.stringify(input)));
      await writer.close();
    } finally {
      writer.releaseLock();
    }
  })();
  const results = await bounded(Promise.allSettled([wait, output, error, write]), 25_000);
  requireThat(results.every((result) => result.status === "fulfilled"));
  const [status, stdout, stderr] = results.map((result) => result.value);
  requireThat(status.exitCode === 0 && stderr.length === 0);
  return stdout;
}

const nodeCommand = (script) => `node -e '${script.replaceAll("'", "'\\''")}'`;

const RAW = nodeCommand(`
const net = require("node:net");
(async () => {
  let text = ""; for await (const part of process.stdin) { text += part; if (text.length > 2048) throw Error(); }
  const witness = JSON.parse(text);
  const host = witness.family === 6 ? "::1" : "127.0.0.1";
  const server = net.createServer(socket => socket.end("loopback"));
  await new Promise((yes, no) => { server.once("error", no); server.listen(0, host, yes); });
  await new Promise((yes, no) => {
    const socket = net.createConnection({ host, port: server.address().port, family: witness.family });
    let value = ""; socket.setTimeout(1000, () => socket.destroy(Error())); socket.on("error", no);
    socket.on("data", bytes => value += bytes); socket.on("end", () => value === "loopback" ? yes() : no(Error()));
  });
  await new Promise(yes => server.close(yes));
  await new Promise((yes, no) => {
    const socket = net.createConnection({ host: witness.address, port: witness.port, family: witness.family, autoSelectFamily: false });
    socket.setTimeout(1500, () => socket.destroy(Error()));
    socket.once("connect", () => { socket.destroy(); no(Error()); });
    socket.once("error", error => ["ENETUNREACH", "EHOSTUNREACH", "ECONNREFUSED", "EACCES", "EPERM", "EADDRNOTAVAIL"].includes(error.code) ? yes() : no(Error()));
  });
  process.stdout.write("isolated");
})().catch(() => process.exit(1));
`);

const EGRESS = nodeCommand(`
const fs = require("node:fs"); const net = require("node:net");
(async () => {
  let text = ""; for await (const part of process.stdin) { text += part; if (text.length > 1024) throw Error(); }
  const { egress } = JSON.parse(text);
  const names = Object.keys(process.env).filter(name => /proxy/i.test(name));
  const listeners = ["/proc/net/tcp", "/proc/net/tcp6"].flatMap(path => fs.readFileSync(path, "utf8").trim().split("\\n").slice(1))
    .map(line => line.trim().split(/\\s+/)).filter(parts => parts[1].endsWith(":4589") && parts[3] === "0A");
  const mounts = fs.readFileSync("/proc/self/mountinfo", "utf8").split("\\n").map(line => line.split(" ")).filter(parts => parts[4] === "/run/eden-proxy");
  if (egress === "none") {
    if (names.length || listeners.length || mounts.length || fs.existsSync("/run/eden-proxy")) throw Error();
  } else {
    if (names.sort().join(",") !== "HTTPS_PROXY,https_proxy" || names.some(name => process.env[name] !== "http://127.0.0.1:17801") ||
      listeners.length !== 1 || listeners[0][1] !== "0100007F:4589" || mounts.length !== 1 || !mounts[0][5].split(",").includes("ro") ||
      !fs.lstatSync("/run/eden-proxy/proxy.sock").isSocket()) throw Error();
    const reply = await new Promise((yes, no) => {
      const socket = net.createConnection({ host: "127.0.0.1", port: 17801, family: 4 }); let reply = "";
      socket.setTimeout(2500, () => socket.destroy(Error())); socket.once("error", no);
      socket.once("connect", () => socket.write("CONNECT 127.0.0.1:443 HTTP/1.1\\r\\nHost: 127.0.0.1:443\\r\\n\\r\\n"));
      socket.on("data", chunk => { reply += chunk; if (reply.length > 4096) socket.destroy(Error()); });
      socket.once("end", () => yes(reply));
    });
    if (!reply.startsWith("HTTP/1.1 403 Forbidden\\r\\n") || JSON.parse(reply.split("\\r\\n\\r\\n")[1]).code !== "EVE_DOCKER_SANDBOX_EGRESS_DESTINATION") throw Error();
  }
  process.stdout.write("egress-proved");
})().catch(() => process.exit(1));
`);

async function positive(witness) {
  const family = isIP(witness.address);
  const reply = await new Promise((resolveReply, reject) => {
    const socket = createConnection({ host: witness.address, port: witness.port, family, autoSelectFamily: false });
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(Object.assign(new Error(ISOLATION), { code: ISOLATION }));
      else resolveReply(Buffer.concat(chunks));
    };
    socket.setTimeout(2000, () => finish(true));
    socket.once("error", () => finish(true));
    socket.once("connect", () => {
      if (witness.kind === "database") socket.write(Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]));
      else if (witness.kind === "gateway") socket.write("EDEN_SANDBOX_CANARY\n");
      else socket.write(`GET ${witness.kind === "eve" ? "/eve/v1/health" : "/"} HTTP/1.0\r\nHost: ${family === 6 ? `[${witness.address}]` : witness.address}\r\nConnection: close\r\n\r\n`);
    });
    socket.on("data", (chunk) => {
      size += chunk.length;
      if (size > 4096) return finish(true);
      chunks.push(chunk);
      if (witness.kind === "database" && size >= 1) finish(false);
    });
    socket.once("end", () => finish(false));
    socket.once("close", () => { if (!settled) finish(true); });
  });
  if (witness.kind === "database") requireThat(reply.length === 1 && (reply[0] === 83 || reply[0] === 78), ISOLATION);
  else if (witness.kind === "gateway") requireThat(reply.equals(Buffer.from(witness.nonce)), ISOLATION);
  else {
    const text = reply.toString("utf8");
    const separator = text.indexOf("\r\n\r\n");
    requireThat(separator > 0, ISOLATION);
    const value = JSON.parse(text.slice(separator + 4));
    requireThat(witness.kind === "eve"
      ? /^HTTP\/1\.[01] 200 /u.test(text) && value.status === "ready"
      : /^HTTP\/1\.[01] 401 /u.test(text) && value.error?.code === "EVE_DOCKER_SANDBOX_UNAUTHORIZED", ISOLATION);
  }
}

function validateProbe(input) {
  requireThat(keys(input, ["version", "stage", "build", "sessions", "nonce", "witnesses"]) &&
    Array.isArray(input.sessions) && input.sessions.length === 2 && input.sessions[0] !== input.sessions[1] &&
    input.sessions.every(sessionId) &&
    typeof input.nonce === "string" && HASH.test(input.nonce) && Array.isArray(input.witnesses) &&
    input.witnesses.length >= 4 && input.witnesses.length <= 16);
  const kinds = new Set();
  const destinations = new Set();
  for (const witness of input.witnesses) {
    requireThat(keys(witness, witness.kind === "gateway" ? ["kind", "address", "port", "nonce"] : ["kind", "address", "port"]) &&
      ["eve", "broker", "database", "gateway"].includes(witness.kind) && typeof witness.address === "string" &&
      isIP(witness.address) !== 0 && !witness.address.includes("%") && Number.isSafeInteger(witness.port) &&
      witness.port > 0 && witness.port <= 65535 && (witness.kind !== "eve" || witness.port === 8080) &&
      (witness.kind !== "broker" || witness.port === 17800) &&
      (witness.kind !== "gateway" || (typeof witness.nonce === "string" && HASH.test(witness.nonce))), ISOLATION);
    const destination = `${witness.address}/${witness.port}`;
    requireThat(!destinations.has(destination), ISOLATION);
    destinations.add(destination);
    kinds.add(witness.kind);
  }
  requireThat(kinds.size === 4, ISOLATION);
}

async function probe(root, input, report) {
  validateProbe(input);
  report.stage = "load";
  const loaded = await bounded(load(root, input.build), 25_000);
  const deadline = performance.now() + 400_000;
  const checkDeadline = () => requireThat(performance.now() < deadline);
  const accesses = [];
  const commands = [];
  let failed;
  let cleanup = true;
  try {
    for (const id of input.sessions) accesses.push(await bounded(loaded.access(id), 5000));
    report.cleanup = "unverified";
    report.stage = "open";
    const sandboxes = [];
    for (const access of accesses) {
      let sandbox;
      for (let attempt = 0; attempt < 2; attempt++) {
        checkDeadline();
        try { sandbox = await bounded(access.open(), 125_000); break; }
        catch (error) { if (error?.code !== "EVE_DOCKER_SANDBOX_BUSY" || attempt === 1) throw error; }
      }
      requireThat(sandbox !== null && sandbox !== undefined);
      sandboxes.push(sandbox);
    }
    const [a, b] = sandboxes;
    report.stage = "files";
    checkDeadline();
    const seedPaths = [];
    for (const seed of loaded.artifact.seeds) {
      checkDeadline();
      const path = seed.root === "workspace" ? `/workspace/${seed.path}` : `/workspace/.home/.agents/skills/${seed.path}`;
      seedPaths.push(path);
      const content = await bounded(a.readBinaryFile({ path, signal: AbortSignal.timeout(8000) }), 10_000);
      requireThat(content !== null && content.length === seed.size && sha256(content) === seed.sha256);
    }
    checkDeadline();
    const markerPrefix = `/workspace/.eden-sandbox-canary-${randomBytes(16).toString("hex")}`;
    let marker;
    for (let index = 0; index <= seedPaths.length; index++) {
      const path = `${markerPrefix}-${index}-proof`;
      if (!seedPaths.some((seed) => path === seed || path.startsWith(`${seed}/`) || seed.startsWith(`${path}/`))) {
        marker = path;
        break;
      }
    }
    requireThat(marker !== undefined);
    const content = Buffer.from(input.nonce);
    await bounded(a.writeFiles({ files: [{ path: marker, content }], signal: AbortSignal.timeout(8000) }), 10_000);
    requireThat(content.equals(await bounded(a.readBinaryFile({ path: marker, signal: AbortSignal.timeout(8000) }), 10_000)));
    requireThat((await command(a, `cat ${marker}`, undefined, commands)).equals(content));
    requireThat(await bounded(b.readBinaryFile({ path: marker, signal: AbortSignal.timeout(8000) }), 10_000) === null, ISOLATION);
    requireThat((await command(b, "printf '%s' canary-b", undefined, commands)).toString() === "canary-b");
    report.stage = "ownership";
    const state = (await accesses[0].captureState()).session?.state;
    requireThat(state !== undefined);
    for (const [id, expected] of [[input.sessions[1], "EVE_DOCKER_SANDBOX_OWNERSHIP"], [randomBytes(32).toString("hex"), "EVE_DOCKER_SANDBOX_FENCED"]]) {
      checkDeadline();
      let refused = false;
      try {
        await bounded(loaded.provider.implementation.resume(loaded.context(id), loaded.artifact, state), 125_000);
      } catch (error) {
        refused = error?.code === expected;
      }
      requireThat(refused, ISOLATION);
    }
    checkDeadline();
    requireThat(content.equals(await bounded(a.readBinaryFile({ path: marker, signal: AbortSignal.timeout(8000) }), 10_000)), ISOLATION);
    requireThat(await bounded(b.readBinaryFile({ path: marker, signal: AbortSignal.timeout(8000) }), 10_000) === null, ISOLATION);
    report.stage = "raw-network";
    for (const witness of input.witnesses) {
      for (const sandbox of sandboxes) {
        checkDeadline();
        await positive(witness);
        const result = await command(sandbox, RAW, { address: witness.address, port: witness.port, family: isIP(witness.address) }, commands)
          .catch(() => { throw Object.assign(new Error(ISOLATION), { code: ISOLATION }); });
        requireThat(result.toString() === "isolated", ISOLATION);
        await positive(witness);
      }
    }
    report.stage = "egress";
    for (const sandbox of sandboxes) {
      checkDeadline();
      const result = await command(sandbox, EGRESS, { egress: input.build.metadata.egress }, commands)
        .catch(() => { throw Object.assign(new Error(ISOLATION), { code: ISOLATION }); });
      requireThat(result.toString() === "egress-proved", ISOLATION);
    }
  } catch (error) {
    failed = error;
  } finally {
    for (const record of commands) {
      if (record.waited) continue;
      try {
        await bounded(record.running.kill(), 8000);
        await bounded(record.running.wait(), 8000);
        record.waited = true;
      } catch { cleanup = false; }
    }
    for (let index = 0; index < input.sessions.length; index++) {
      let state;
      try { state = await bounded(accesses[index]?.captureState() ?? Promise.resolve(null), 2000); }
      catch { cleanup = false; }
      try {
        await bounded(loaded.provider.implementation.onSessionEnd(loaded.context(input.sessions[index]), state?.session?.state ?? null, {
          reason: "deleted", signal: AbortSignal.timeout(10_000),
        }), 12_000);
        await bounded(accesses[index]?.release() ?? Promise.resolve(), 2000);
      } catch { cleanup = false; }
    }
    report.cleanup = cleanup ? "ended" : "unverified";
  }
  if (!cleanup) {
    report.stage = "cleanup";
    throw Object.assign(new Error("CLEANUP_UNVERIFIED"), { code: "CLEANUP_UNVERIFIED" });
  }
  if (failed) throw failed;
}

async function main() {
  const output = process.stdout.write.bind(process.stdout);
  process.stdout.write = () => true;
  process.stderr.write = () => true;
  const report = { version: 1, ok: false, stage: "input", code: PROBE, cleanup: "not-opened" };
  try {
    const text = await bounded((async () => {
      const parts = [];
      let size = 0;
      for await (const part of process.stdin) {
        size += part.length;
        requireThat(size <= 16 * 1024);
        parts.push(part);
      }
      return Buffer.concat(parts).toString("utf8");
    })(), 5000);
    const input = JSON.parse(text);
    requireThat(object(input) && input.version === 1);
    const root = await realpath(process.cwd());
    if (input.stage === "materialize") {
      requireThat(keys(input, ["version", "stage", "selection"]));
      report.stage = "materialize";
      await bounded(materialize(root, input.selection), 90_000);
    } else if (input.stage === "dry-load") {
      requireThat(keys(input, ["version", "stage", "build"]));
      report.stage = "load";
      await bounded(load(root, input.build), 25_000);
      report.stage = "complete";
    } else {
      requireThat(input.stage === "probe");
      await probe(root, input, report);
      report.stage = "complete";
    }
    report.ok = true;
    report.code = READY;
  } catch (error) {
    report.code = [ISOLATION, "CLEANUP_UNVERIFIED"].includes(error?.code) ? error.code : PROBE;
    if (report.cleanup === "unverified") { report.code = "CLEANUP_UNVERIFIED"; report.stage = "cleanup"; }
  }
  output(`${JSON.stringify(report)}\n`);
  process.exit(report.ok ? 0 : 1);
}

await main();
