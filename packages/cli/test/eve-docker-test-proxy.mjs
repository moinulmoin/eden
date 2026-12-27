import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";

const [configPath, ...argv] = process.argv.slice(2);
const { executable, socket, journal, planPath, envBefore, envAfter, racedEnv, proxyConfig } = JSON.parse(readFileSync(configPath, "utf8"));
const { name, fault, envFile } = JSON.parse(readFileSync(planPath, "utf8"));
const first = readFileSync(envBefore, "utf8");
const second = readFileSync(envAfter, "utf8");
const values = [...first.split("\n"), ...second.split("\n"),
  process.env.POSTGRES_PASSWORD === undefined ? "" : "POSTGRES_PASSWORD=" + process.env.POSTGRES_PASSWORD]
  .filter((line) => line.includes("=")).flatMap((line) => {
    const value = line.slice(line.indexOf("=") + 1);
    const password = /^postgres:\/\/[^:]+:([^@]+)@/u.exec(value)?.[1];
    return password === undefined ? [value] : [value, password];
  });
if (values.some((value) => argv.some((arg) => arg.includes(value)))) {
  appendFileSync(journal, '{"event":"secret-in-argv"}\n');
}

const record = (event) => appendFileSync(journal, JSON.stringify(event) + "\n");
if (argv[0] !== "--host" || argv[1] !== socket) {
  process.stderr.write("Docker test refused a command without the pinned local socket.\n");
  process.exit(1);
}
const args = argv.slice(2);
const [command, verb] = args;
const argument = (flag) => args[args.indexOf(flag) + 1];
const label = (key) => args.find((value, index) => args[index - 1] === "--label" && value.startsWith(key + "="))
  ?.slice(key.length + 1);
const run = (args) => spawnSync(executable, [
  ...(fault?.kind === "isolated-boot" && args[0] === "create" ? ["--config", proxyConfig] : []),
  "--host", socket, ...args,
], {
  encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
});
const created = command === "create" ? "container" : verb === "create" && ["volume", "network"].includes(command) ? command : undefined;
const role = label("dev.eden.role");
const packagingNonce = label("eden.eve.packaging-container-nonce");
const packagingCreate = created === "container" && /^[a-f0-9-]{36}$/u.test(packagingNonce);
const sameTarget = label("dev.eden.name") === name;
const serviceCreate = created === "container" && sameTarget && role === "service";
const subject = args.at(-1);
const matches = (what, ref = subject) => fault?.kind === what && fault.ref === ref;
const testService = () => {
  if (!/^[a-f0-9]{64}$/u.test(subject)) return false;
  const inspected = run(["container", "inspect", "--format",
    '{{index .Config.Labels "dev.eden.role"}} {{index .Config.Labels "dev.eden.name"}}', subject]);
  return inspected.stdout?.trim() === "service " + name;
};
const migrationStart = () => command === "start" && verb === "--attach" && /^[a-f0-9]{64}$/u.test(subject) &&
  run(["container", "inspect", "--format", '{{index .Config.Labels "dev.eden.probe-job"}}', subject]).stdout?.trim() === "migration";
const probeJob = (ref) => /^[a-f0-9]{64}$/u.test(ref)
  ? run(["container", "inspect", "--format", '{{index .Config.Labels "dev.eden.probe-job"}}', ref]).stdout?.trim()
  : undefined;
const portProbe = (ref) => /^eden-eve-probe-[a-f0-9]{32}-port-allocation$/u.test(ref) || probeJob(ref) === "port-allocation";

if (fault?.kind === "packaging-receipt") {
  if (packagingCreate) {
    const preparations = join(dirname(dirname(process.cwd())), "preparations");
    const hasIntent = readdirSync(preparations).some((entry) => {
      const expected = JSON.parse(readFileSync(join(preparations, entry, "packaging-container-intent.json"), "utf8"));
      return expected.status === "intent" && expected.name === argument("--name") && expected.imageId === subject &&
        expected.labels["eden.eve.packaging-container-nonce"] === packagingNonce &&
        expected.labels["eden.eve.packaging-generation"] === label("eden.eve.packaging-generation");
    });
    if (!hasIntent) process.exit(1);
    record({ event: "packaging-intent-before-create", name });
  }
  if (command === "cp" || command === "rm" || (command === "container" && verb === "rm")) {
    record({ event: "packaging-command", verb: command === "cp" ? "cp" : "rm", ref: subject, name });
  }
}
if (fault?.kind === "volume-birth" && command === "start" && args.length === 2 && testService()) {
  record({ event: "service-start", name, ref: subject });
}

if (fault?.kind === "interrupt-update" && migrationStart()) {
  if (run(["start", subject]).status !== 0) process.exit(1);
  record({ event: "fault", kind: fault.kind });
  await delay(15_000);
  process.exit(1);
}

if (matches("cleanup") && (command === "rm" || (command === "container" && verb === "rm"))) {
  record({ event: "fault", kind: fault.kind });
  process.stderr.write("Docker test withheld removal of the exact stopped predecessor.\n");
  process.exit(1);
}

if (fault?.kind === "health" && command === "stop" && testService() &&
    run(["container", "inspect", "--format", "{{.State.Paused}}", subject]).stdout?.trim() === "true") {
  if (run(["unpause", subject]).status !== 0) process.exit(1);
}
const volumeAbsent = created !== "volume" || /no such volume/iu.test(run(["volume", "inspect", subject]).stderr);
const build = (command === "build" || (command === "buildx" && verb === "build")) && args.includes("--iidfile");
if (build) record({ event: "build", phase: "started", timestamp: Date.now() });
let blocker;
if (fault?.kind === "final-bind" && command === "start" && args.length === 2 && testService()) {
  const readback = run(["container", "inspect", "--format", '{{.Image}} {{(index (index .HostConfig.PortBindings "8080/tcp") 0).HostPort}}', subject]);
  const [image, rawPort] = readback.stdout?.trim().split(" ") ?? [];
  const port = Number(rawPort);
  if (!/^sha256:[a-f0-9]{64}$/u.test(image) || !Number.isInteger(port) || port < 1 || port > 65_535) process.exit(1);
  blocker = run(["create", "--name", `eden-test-bind-${name}`, "--label", `dev.eden.test-bind=${name}`,
    "--network", "bridge", "--publish", `127.0.0.1:${port}:8080`, "--entrypoint", "/bin/sleep", image, "120"]).stdout?.trim();
  if (!/^[a-f0-9]{64}$/u.test(blocker)) process.exit(1);
  record({ event: "created", resource: { kind: "container", ref: blocker, label: "dev.eden.test-bind", value: name }, name });
  if (run(["start", blocker]).status !== 0) process.exit(1);
  record({ event: "fault", kind: fault.kind });
}
const migrationCreate = fault?.kind === "interrupt-update" && created === "container" &&
  label("dev.eden.probe-job") === "migration";
const result = run(migrationCreate ? [...args.slice(0, -1), "exec sleep 120"] : args);
if (blocker !== undefined) {
  const identity = run(["container", "inspect", "--format", '{{.Id}} {{index .Config.Labels "dev.eden.test-bind"}}', blocker]);
  if (identity.stdout?.trim() !== `${blocker} ${name}` || run(["stop", "--time", "1", blocker]).status !== 0 ||
      run(["container", "rm", blocker]).status !== 0) process.exit(1);
}
if (build) record({ event: "build", phase: "finished", timestamp: Date.now(), exitCode: result.status });
const inspectFormat = command === "container" && verb === "inspect" ? argument("--format") : "";
if ((fault?.kind === "interrupt-port-before-container" && inspectFormat === "{{.Id}}" &&
      /^eden-eve-probe-[a-f0-9]{32}-port-allocation$/u.test(subject)) ||
    (fault?.kind === "interrupt-port-after-create" && inspectFormat?.startsWith("[{{json .Id}},{{json .Name}}") && portProbe(subject)) ||
    (fault?.kind === "interrupt-port-after-start" &&
      inspectFormat === '[{{json .Id}},{{json .State.Running}},{{json .NetworkSettings.Ports}}]' && portProbe(subject))) {
  record({ event: "fault", kind: fault.kind });
  await delay(15_000);
  process.exit(1);
}
if (result.status === 1 && command === "container" && verb === "inspect" &&
    (matches("wrong-absence-kind") || matches("wrong-absence-ref"))) {
  record({ event: "fault", kind: fault.kind });
  process.stderr.write(fault.kind === "wrong-absence-kind"
    ? `Error: No such image: ${subject}\n`
    : "Error: No such container: unrelated-resource\n");
  process.exit(1);
}
let output = result.stdout ?? "";
if (result.status === 0) {
  if (fault?.kind === "changed-engine" && command === "info" && args.includes("{{.OSType}} {{.ID}} {{.ServerVersion}}")) {
    const checkpoint = JSON.stringify({ event: "engine-selected", name });
    if (readFileSync(journal, "utf8").includes(checkpoint)) {
      output = output.replace(/^(linux) \S+/u, "$1 changed_engine_id");
      record({ event: "fault", kind: fault.kind });
    } else {
      record({ event: "engine-selected", name });
    }
  }
  if (fault?.kind === "isolated-boot" && command === "exec" && /^[a-f0-9]{64}$/u.test(verb) &&
      run(["container", "inspect", "--format", '{{index .Config.Labels "dev.eden.probe-job"}}', verb]).stdout?.trim() === "runtime-boot" &&
      run(["exec", verb, "cat", "/tmp/eden-test-real-db-unreachable"]).stdout?.trim() === "blocked") {
    record({ event: "fault", kind: fault.kind });
  }
  if (fault?.kind === "old-engine" && command === "info" && args.includes("{{.OSType}} {{.ID}} {{.ServerVersion}}")) {
    output = output.replace(/[^\s]+\s*$/u, "27.5.1\n");
    record({ event: "fault", kind: fault.kind });
  }
  const ref = output.trim();
  if (packagingCreate && /^[a-f0-9]{64}$/u.test(ref)) {
    record({ event: "created", resource: {
      kind: "container", ref, label: "eden.eve.packaging-container-nonce", value: packagingNonce,
    }, role: "packaging", name });
    if (fault?.kind === "packaging-receipt") {
      output = (fault.ref ?? ref.slice(0, 12)) + "\n";
      record({ event: "fault", kind: fault.kind });
    }
  }
  if (fault?.kind === "packaging-receipt" && fault.unproved === true &&
      command === "container" && verb === "inspect" && subject.startsWith("eden-eve-packaging-")) {
    const fields = JSON.parse(output);
    fields[3]["eden.eve.packaging-container-nonce"] = "unproved";
    output = JSON.stringify(fields) + "\n";
  }
  if (created && volumeAbsent && (role === "probe" || sameTarget)) {
    const key = role === "probe" ? "dev.eden.probe" : "dev.eden.instance";
    const value = label(key);
    if (/^[a-f0-9-]{32,36}$/u.test(value) && /^[a-z0-9][a-z0-9_.-]{10,180}$/u.test(ref)) {
      record({ event: "created", resource: { kind: created, ref, label: key, value }, role, name });
    }
  }
  if (build) {
    const key = label("eden.eve.generation") === undefined ? "eden.eve.packaging-generation" : "eden.eve.generation";
    const value = label(key);
    const iid = argument("--iidfile");
    if (/^[a-z0-9][a-z0-9._-]{1,127}$/u.test(value) && isAbsolute(iid)) {
      const ref = readFileSync(iid, "utf8").trim();
      if (/^sha256:[a-f0-9]{64}$/u.test(ref)) {
        record({ event: "created", resource: { kind: "image", ref, label: key, value }, name });
      }
    }
  }
  if (fault?.kind === "volume-birth") {
    if (serviceCreate) {
      const mount = argument("--mount")?.split(",").find((part) => part.startsWith("src="));
      if (mount === undefined) process.exit(1);
      record({ event: "volume-checkpoint", name, volume: mount.slice(4) });
    }
    if (command === "volume" && verb === "inspect" && args.includes("--format")) {
      const log = readFileSync(journal, "utf8");
      if (log.includes(JSON.stringify({ event: "volume-checkpoint", name, volume: subject })) &&
          !log.includes(JSON.stringify({ event: "fault", kind: "volume-birth" }))) {
        const fields = JSON.parse(output);
        fields[3]["dev.eden.birth"] = "wrong-birth";
        output = JSON.stringify(fields) + "\n";
        record({ event: "fault", kind: fault.kind });
      }
    }
  }
  if (matches("wrong-id") && command === "container" && verb === "inspect" && args.includes("--format")) {
    const fields = JSON.parse(output);
    fields[0] = fields[0].startsWith("0") ? "1".repeat(64) : "0".repeat(64);
    output = JSON.stringify(fields) + "\n";
    record({ event: "fault", kind: fault.kind });
  }
  if (fault?.kind === "env-race" && envFile === racedEnv && command === "start" && args.length === 2) {
    const role = run(["container", "inspect", "--format",
      '{{index .Config.Labels "dev.eden.role"}} {{index .Config.Labels "eden.eve.generation"}}', subject]);
    if (/^probe preflight-[a-f0-9-]+$/u.test(role.stdout?.trim()) && readFileSync(envFile, "utf8") !== second) {
      writeFileSync(envFile, second, { mode: 0o600 });
      record({ event: "fault", kind: fault.kind });
    }
  }
  if (fault?.kind === "health" && command === "start" && args.length === 2 && testService()) {
    const paused = run(["pause", subject]);
    if (paused.status !== 0) process.exit(1);
    record({ event: "fault", kind: fault.kind });
  }
  if ((fault?.kind === "interrupt-create" && serviceCreate) ||
      (fault?.kind === "interrupt-preflight" && created === "container" && label("dev.eden.probe-job") === "postgres-sidecar")) {
    record({ event: "fault", kind: fault.kind });
    await delay(15_000);
    process.exit(1);
  }
}

process.stdout.write(output);
process.stderr.write(result.stderr ?? "");
process.exitCode = result.status ?? 1;
