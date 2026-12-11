import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { appendFile, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const runners = { amd64: "ubuntu-24.04", arm64: "ubuntu-24.04-arm" };
const archOf = { x64: "amd64", arm64: "arm64" };
// Captain's final cut of 2026-12-11: the intent before each picked engine key, pointer, lock and ledger writes,
// one engine key per verb and kind, and a few seeded samples.
const budgetJobHours = { amd64: 30, arm64: 16 };
const engineVerbs = { create: "create", build: "create", start: "start", stop: "stop", rename: "rename", rm: "remove", remove: "remove", connect: "connect" };
const enginePaths = ["service", "broker", "proxy"];
const sampledPerOperation = { amd64: 5, arm64: 10 };
const jobBudgetSeconds = 110 * 60;
// A proof job reaches its run step about 2 to 3 minutes after it starts (gate 48727923875 logs).
const jobSetupSeconds = 8 * 60;
// Gate 48746548467, one head: amd64 discovery took 376.6 s per deploy and 439.3 s per update. The arm64 lifecycle
// took 370 to 419 s per deploy and 483 to 567 s per update including its turn. The margin covers that spread.
export const arm64CostFactor = 1.3;
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const rank = (seed, ...parts) => sha256([seed, ...parts].join("\n"));

async function summaries(directory) {
  const found = [];
  for (const entry of await readdir(directory, { recursive: true })) {
    if (entry.endsWith("transaction-summary.json")) found.push(JSON.parse(await readFile(join(directory, entry), "utf8")));
  }
  return found;
}

function pointSeconds(plan, arch) {
  const amd64 = plan.command === "deploy" ? 2 * plan.deploySeconds + 60 : plan.deploySeconds + 2 * plan.operationSeconds + 60;
  return Math.round(arch === "arm64" ? amd64 * arm64CostFactor : amd64);
}

function enginePoint(key) {
  const tokens = key.slice("engine:".length).split(":");
  const scoped = ["container", "network", "volume", "image", "buildx"].includes(tokens[0]);
  const kind = scoped ? ["buildx", "image"].includes(tokens[0]) ? "image" : tokens[0] : tokens[0] === "build" ? "image" : "container";
  const verb = engineVerbs[scoped ? tokens[1] : tokens[0]];
  if (verb === undefined) return undefined;
  const role = tokens.at(-1);
  return { id: verb + "/" + kind, path: enginePaths.find((path) => role.includes(path)) ?? (role === "ledger" ? "broker" : undefined) };
}

export function familyOf(key, stepClass) {
  if (stepClass !== "record-write") return stepClass;
  if (key.startsWith("engine:exec:admin-")) return "ledger";
  const name = /^file:\w+:(.+)$/u.exec(key)?.[1] ?? key;
  if (/CURRENT|^lock$/u.test(name)) return "pointer";
  if (name.startsWith("preparations/")) return "preparation";
  if (/-intent\.json$/u.test(name)) return "intent";
  if (/-verified\.json$/u.test(name)) return "verified";
  return "generation";
}

const classStrength = ["read", "incidental", "record-write", "engine-mutation"];

export function crashKeys(points, stepClasses) {
  const keys = {}, intents = {};
  let lastIntent = null;
  for (const point of points) {
    const stepClass = stepClasses.includes(point.stepClass) ? point.stepClass : "unclassified";
    const entry = keys[point.key] ??= { stepClass, family: familyOf(point.key, stepClass), classes: [stepClass], count: 0 };
    entry.count++;
    // One key can have several call sites. The strongest class decides, and the report lists every class seen.
    if (!entry.classes.includes(stepClass)) entry.classes.push(stepClass);
    entry.stepClass = entry.classes.includes("unclassified") ? "unclassified"
      : [...entry.classes].sort((a, b) => classStrength.indexOf(b) - classStrength.indexOf(a))[0];
    entry.family = familyOf(point.key, entry.stepClass);
    if (stepClass === "engine-mutation" && !(point.key in intents)) intents[point.key] = lastIntent;
    if (/-intent\.json$/u.test(point.key)) lastIntent = point.key;
  }
  return { keys, intents };
}

const seeded = (seed, plan, pool, count) => [...pool].sort((a, b) => rank(seed, plan.command, a) < rank(seed, plan.command, b) ? -1 : 1).slice(0, count);

export function amd64Points(plan, seed, { recordSample = true } = {}) {
  const keys = Object.entries(plan.keys);
  const order = new Map(keys.map(([key], index) => [key, index]));
  const picked = new Map();
  const add = (key, point, when = "after") => {
    if (key === undefined || plan.keys[key] === undefined || picked.has(`${key}\n${when}`)) return;
    picked.set(`${key}\n${when}`, { key, ordinal: 1, when, point, stepClass: plan.keys[key].stepClass });
  };
  const writes = (family) => keys.filter(([, entry]) => entry.stepClass === "record-write" && entry.family === family).map(([key]) => key);
  add(plan.start, "start", "before");
  for (const key of [...writes("pointer"), ...writes("ledger")]) add(key, familyOf(key, "record-write"));
  const groups = new Map();
  for (const [key, entry] of keys) {
    if (entry.stepClass !== "engine-mutation") continue;
    const point = enginePoint(key);
    if (point === undefined) continue;
    const group = groups.get(point.id) ?? { first: key, byPath: {} };
    if (point.path !== undefined && group.byPath[point.path] === undefined) group.byPath[point.path] = key;
    groups.set(point.id, group);
  }
  for (const group of groups.values()) {
    const byPath = enginePaths.map((role) => group.byPath[role]).filter(Boolean);
    for (const key of byPath.length > 0 ? byPath : [group.first]) {
      add(key, "engine-mutation");
      add(plan.intents?.[key], "intent");
    }
  }
  if (recordSample) for (const key of seeded(seed, plan, keys.filter(([, entry]) => entry.stepClass === "record-write" && ["preparation", "generation"].includes(entry.family)).map(([key]) => key), 2)) add(key, "record-sample");
  for (const key of seeded(seed, plan, keys.filter(([key, entry]) => !["engine-mutation", "record-write"].includes(entry.stepClass) && key !== plan.start).map(([key]) => key), 5)) add(key, "sample");
  return [...picked.values()].sort((a, b) => order.get(a.key) - order.get(b.key));
}

export function crashPlan(discovery, seed, approvedJobHours = 16) {
  assert.equal(discovery.ok, true, "Crash discovery must pass before shards run.");
  assert.equal(archOf[discovery.platform.runner], "amd64", "Crash points are discovered on amd64.");
  const budget = { amd64: Math.max(budgetJobHours.amd64, approvedJobHours), arm64: Math.max(budgetJobHours.arm64, approvedJobHours) };
  const sizes = {};
  const size = (recordSample) => {
    const selections = [], estimate = { amd64: { jobHours: 0, commands: {} }, arm64: { jobHours: 0, commands: {} } };
    for (const plan of Object.values(discovery.plans)) {
      const amd64 = amd64Points(plan, seed, { recordSample });
      const arm64 = [...amd64].sort((a, b) => rank(seed, "arm64", plan.command, a.key, a.when) < rank(seed, "arm64", plan.command, b.key, b.when) ? -1 : 1)
        .slice(0, sampledPerOperation.arm64);
      for (const [arch, chosen] of [["amd64", amd64], ["arm64", arm64]]) {
        const perPoint = pointSeconds(plan, arch);
        const capacity = Math.max(1, Math.floor((jobBudgetSeconds - jobSetupSeconds) / perPoint));
        const shards = Math.ceil(chosen.length / capacity);
        chosen.forEach((selection, index) => selections.push({ arch, command: plan.command, ...selection, shard: index % shards, shards }));
        const jobHours = Array.from({ length: shards }, (_, shard) => chosen.filter((_, index) => index % shards === shard).length)
          .reduce((total, count) => total + (jobSetupSeconds + count * perPoint) / 3600, 0);
        const classes = {};
        for (const selection of chosen) classes[selection.point] = (classes[selection.point] ?? 0) + 1;
        estimate[arch].commands[plan.command] = { points: chosen.length, classes, pointSeconds: perPoint, shards, jobHours: Math.round(jobHours * 10) / 10 };
        estimate[arch].jobHours = Math.round((estimate[arch].jobHours + jobHours) * 10) / 10;
      }
    }
    return { selections, estimate };
  };
  sizes.withRecordSample = size(true);
  // The Captain's rule: a plan over the amd64 budget drops its seeded preparation and generation points first.
  const sized = sizes.withRecordSample.estimate.amd64.jobHours > budget.amd64 ? size(false) : sizes.withRecordSample;
  const { selections, estimate } = sized;
  const recordSampleDropped = sized !== sizes.withRecordSample;
  const approved = Object.entries(estimate).every(([arch, value]) => value.jobHours <= budget[arch]);
  const include = [...new Map(selections.map(({ arch, command, shard, shards }) => [`${arch}-${command}-${shard}`,
    { arch, runner: runners[arch], command, shard, shards }])).values()];
  return { seed, selections, estimate, budget, recordSampleDropped, approved, include };
}

export function crashCoverage(discovery, plan, shards) {
  const failures = [], keys = {};
  const done = new Set(shards.filter((item) => item.ok && item.coverage?.planSha256 === sha256(JSON.stringify(plan.selections)))
    .flatMap((item) => item.crashes.map((record) => [item.coverage.arch, item.coverage.command, record.key, record.ordinal, record.when].join("\n"))));
  for (const [command, discovered] of Object.entries(discovery.plans)) {
    keys[command] = Object.fromEntries(Object.entries(discovered.keys).map(([key, entry]) => [key, { family: familyOf(key, entry.stepClass), stepClass: entry.stepClass,
      classes: entry.classes ?? [entry.stepClass], count: entry.count, amd64: [], arm64: [] }]));
  }
  for (const selection of plan.selections) {
    const ran = done.has([selection.arch, selection.command, selection.key, selection.ordinal, selection.when].join("\n"));
    if (!ran) failures.push({ arch: selection.arch, command: selection.command, key: selection.key, ordinal: selection.ordinal, when: selection.when });
    else keys[selection.command][selection.key][selection.arch].push(selection.point);
  }
  return { failures, keys };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [mode, discoveryDirectory, output, shardDirectory] = process.argv.slice(2);
  assert.ok(["matrix", "coverage"].includes(mode) && discoveryDirectory && output, "Use: crash-plan.mjs matrix <discovery> <plan.json>, or coverage <discovery> <plan.json> <shards>.");
  const discoveries = (await summaries(discoveryDirectory)).filter((item) => item.suite === "crash-discover");
  assert.equal(discoveries.length, 1, "Expected one amd64 crash discovery.");
  if (mode === "matrix") {
    const { seed, selections, estimate, budget, recordSampleDropped, approved, include } = crashPlan(discoveries[0], randomBytes(4).readUInt32BE(0), Number(process.env.APPROVED_JOB_HOURS || "16"));
    await writeFile(output, JSON.stringify({ seed, estimate, budget, recordSampleDropped, approved, selections }) + "\n");
    process.stdout.write(JSON.stringify({ seed, estimate, budget, recordSampleDropped, approved }) + "\n");
    if (!approved) {
      process.stderr.write("The crash points exceed their job-hour budget on an architecture. Report the per-key counts from the discovery summary before any shard runs.\n");
      process.exit(1);
    }
    await appendFile(process.env.GITHUB_OUTPUT, `matrix=${JSON.stringify({ include })}\n`);
  } else {
    const plan = JSON.parse(await readFile(output, "utf8"));
    const report = crashCoverage(discoveries[0], plan, (await summaries(shardDirectory)).filter((item) => /^crash-(?:deploy|update|destroy)$/u.test(item.suite)));
    await writeFile(join(shardDirectory, "crash-coverage.json"), JSON.stringify(report) + "\n");
    process.stdout.write(JSON.stringify(report) + "\n");
    process.exitCode = report.failures.length === 0 ? 0 : 1;
  }
}
