import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const runners = { amd64: "ubuntu-24.04", arm64: "ubuntu-24.04-arm" };
const archOf = { x64: "amd64", arm64: "arm64" };
const jobBudgetSeconds = 110 * 60;
const jobSetupSeconds = 20 * 60;
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

async function summaries(directory) {
  const found = [];
  for (const entry of await readdir(directory, { recursive: true })) {
    if (entry.endsWith("transaction-summary.json")) found.push(JSON.parse(await readFile(join(directory, entry), "utf8")));
  }
  return found;
}

function pointSeconds(plan) {
  return plan.command === "deploy" ? 2 * plan.deploySeconds + 60 : plan.deploySeconds + 2 * plan.operationSeconds + 60;
}

function shardCounts(plan, shards) {
  const counts = Array.from({ length: shards }, () => 0);
  for (const selection of plan.selections) counts[selection.group % shards]++;
  return counts;
}

export function crashMatrix(discoveries, approvedJobHours) {
  const include = [], estimate = {};
  for (const discovery of discoveries) {
    assert.equal(discovery.ok, true, "Crash discovery must pass before shards run.");
    const arch = archOf[discovery.platform.runner];
    assert.ok(arch, "Crash discovery ran on an unknown architecture.");
    estimate[arch] = { jobHours: 0, commands: {} };
    for (const plan of Object.values(discovery.plans)) {
      const perPoint = pointSeconds(plan);
      const capacity = Math.max(1, Math.floor((jobBudgetSeconds - jobSetupSeconds) / perPoint));
      let shards = Math.ceil(plan.selections.length / capacity);
      while (Math.max(...shardCounts(plan, shards)) > capacity) shards++;
      const counts = shardCounts(plan, shards);
      const jobHours = counts.reduce((total, count) => total + (jobSetupSeconds + count * perPoint) / 3600, 0);
      estimate[arch].commands[plan.command] = { steps: plan.steps, mutations: plan.mutations, reads: plan.reads, selected: plan.selections.length,
        pointSeconds: perPoint, deploySeconds: plan.deploySeconds, operationSeconds: plan.operationSeconds, shards, jobHours: Math.round(jobHours * 10) / 10 };
      estimate[arch].jobHours += jobHours;
      for (let shard = 0; shard < shards; shard++) include.push({ arch, runner: runners[arch], command: plan.command, shard, shards });
    }
    estimate[arch].jobHours = Math.round(estimate[arch].jobHours * 10) / 10;
  }
  const over = Object.values(estimate).filter((value) => value.jobHours > Math.max(16, approvedJobHours));
  return { include, estimate, approved: over.length === 0 };
}

export function crashCoverage(discoveries, shards) {
  const failures = [];
  for (const discovery of discoveries) {
    const arch = archOf[discovery.platform.runner];
    for (const plan of Object.values(discovery.plans)) {
      const ran = shards.filter((item) => archOf[item.platform.runner] === arch && item.suite === "crash-" + plan.command);
      const expected = ran[0]?.coverage?.shards;
      if (!expected || ran.length !== expected) { failures.push({ arch, command: plan.command, reason: "missing-shards", ran: ran.length, expected: expected ?? null }); continue; }
      const crashed = new Set(ran.flatMap((item) => item.crashes.map((record) => `${record.key}\n${record.ordinal}\n${record.when}`)));
      const selected = new Set(plan.selections.map((selection) => `${selection.key}\n${selection.ordinal}\n${selection.when}`));
      const hash = sha256(JSON.stringify(plan.selections));
      if (ran.some((item) => !item.ok || item.coverage.planSha256 !== hash)) failures.push({ arch, command: plan.command, reason: "shard-failed-or-other-plan" });
      else if ([...selected].some((key) => !crashed.has(key)) || crashed.size !== selected.size) failures.push({ arch, command: plan.command, reason: "selection-not-covered" });
    }
  }
  return failures;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [mode, discoveryDirectory, shardDirectory] = process.argv.slice(2);
  assert.ok(["matrix", "coverage"].includes(mode) && discoveryDirectory, "Use: crash-plan.mjs matrix <discoveries>, or coverage <discoveries> <shards>.");
  const discoveries = (await summaries(discoveryDirectory)).filter((item) => item.suite === "crash-discover");
  assert.equal(discoveries.length, 2, "Expected one crash discovery per architecture.");
  if (mode === "matrix") {
    const approvedJobHours = Number(process.env.APPROVED_JOB_HOURS || "16");
    const { include, estimate, approved } = crashMatrix(discoveries, approvedJobHours);
    process.stdout.write(JSON.stringify({ estimate, approvedJobHours, approved }) + "\n");
    if (!approved) {
      process.stderr.write("The crash shards exceed the approved job-hours on an architecture. Report the estimate and rerun with an approved_job_hours input that covers it.\n");
      process.exit(1);
    }
    await appendFile(process.env.GITHUB_OUTPUT, `matrix=${JSON.stringify({ include })}\n`);
  } else {
    const failures = crashCoverage(discoveries, (await summaries(shardDirectory)).filter((item) => /^crash-(?:deploy|update|destroy)$/u.test(item.suite)));
    process.stdout.write(JSON.stringify({ ok: failures.length === 0, failures }) + "\n");
    process.exitCode = failures.length === 0 ? 0 : 1;
  }
}
