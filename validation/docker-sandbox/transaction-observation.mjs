import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { failureSummary } from "./transaction-fixture.mjs";

export async function proveServingPredecessor(before, { inspect, health, docker }) {
  assert.equal((await inspect("container", before.service.Id)).State.Running, true,
    "A refusal before quiescence must leave the predecessor running.");
  await health(before.d.origin);
  if (before.d.sandbox !== undefined) {
    assert.ok(before.broker, "A sandbox predecessor must have its proved broker.");
    assert.equal((await inspect("container", before.broker.Id)).State.Running, true,
      "A refusal before quiescence must leave the predecessor broker running.");
    assert.equal(JSON.parse(await docker(["exec", before.broker.Id, "node", "/opt/eden-sandbox/admin.mjs", "status"])).admission, "open",
      "A refusal before quiescence must leave the predecessor broker admitting sessions.");
  }
}

export async function readEvents(path) {
  let text;
  try { text = await readFile(path, "utf8"); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
  return text.split("\n").filter(Boolean).map((line) => {
    const event = JSON.parse(line);
    assert.ok(event && !Array.isArray(event) && typeof event === "object" && typeof event.event === "string", "The private trace contains an invalid event.");
    return event;
  });
}

export async function auditTraces(paths) {
  const results = await Promise.allSettled(paths.map(readEvents));
  return { events: results.flatMap((result) => result.status === "fulfilled" ? result.value : []),
    failures: results.filter((result) => result.status === "rejected").map((result) => ({ operation: "trace", ...failureSummary(result.reason) })) };
}

function eligible(writer) {
  return writer.running || writer.restarting || writer.restart !== "no";
}

function assertWriters(writers) {
  assert.ok(Array.isArray(writers), "A complete writer observation is required.");
  for (const writer of writers) {
    assert.ok(/^[a-f0-9]{64}$/u.test(writer.id) && ["service", "broker"].includes(writer.role) &&
      typeof writer.running === "boolean" && typeof writer.restarting === "boolean" &&
      ["no", "always", "unless-stopped", "on-failure"].includes(writer.restart), "The writer observation is incomplete.");
  }
  assert.ok(new Set(writers.map((writer) => writer.id)).size === writers.length, "The writer observation contains duplicate identities.");
  for (const role of ["service", "broker"]) {
    assert.ok(writers.filter((writer) => writer.role === role && eligible(writer)).length <= 1, "Overlapping eligible target writers were observed.");
  }
}

export async function observeWriters(docker, name, record, details) {
  const writers = [];
  for (const role of ["service", "broker"]) {
    const ids = (await docker(["container", "ls", "--all", "--quiet", "--no-trunc",
      "--filter", "label=dev.eden.name=" + name, "--filter", "label=dev.eden.role=" + role])).trim().split("\n").filter(Boolean);
    for (const ref of ids) {
      assert.ok(/^[a-f0-9]{64}$/u.test(ref), "The writer inventory did not return a full identity.");
      const [id, running, restarting, restart] = JSON.parse(await docker(["container", "inspect", "--format",
        "[{{json .ID}},{{json .State.Running}},{{json .State.Restarting}},{{json .HostConfig.RestartPolicy.Name}}]", ref]));
      assert.ok(id === ref, "The writer inspection changed identity.");
      writers.push({ id, role, running, restarting, restart });
    }
  }
  const observation = { event: "writers", ...details, writers };
  await record(observation);
  assertWriters(writers);
  return observation;
}

export function assertWriterTransition(before, after, action, role, ref, exit) {
  assertWriters(before.writers); assertWriters(after.writers);
  if (["start", "restart", "run"].includes(action)) {
    const overlap = before.writers.some((writer) => writer.role === role && writer.id !== ref && eligible(writer));
    if (exit === 0) {
      assert.ok(/^[a-f0-9]{64}$/u.test(ref), "A successful writer start requires its full identity.");
      assert.ok(!overlap, "A successful start overlapped another eligible target writer, even if either writer exited before inspection.");
    } else assert.ok(!overlap, "A dispatched writer start that ended nonzero or by signal overlapped another eligible target writer; the after sample cannot prove the overlap never happened.");
  }
  for (const writer of after.writers.filter((writer) => eligible(writer) && !before.writers.some((prior) => prior.id === writer.id && eligible(prior)))) {
    assert.ok(!before.writers.some((prior) => prior.role === writer.role && prior.id !== writer.id && eligible(prior)),
      "A writer became eligible while another target writer was eligible before the mutation.");
  }
}

export function proveSingleWriter(events) {
  const observations = events.filter((event) => event.event === "writers");
  for (const event of observations) assertWriters(event.writers);
  assert.ok(!events.some((event) => event.event === "inspect-inconclusive"), "An inconclusive pinned inspection cannot support the single-writer proof.");
  const calls = new Set(events.map((event) => event.call));
  assert.ok(calls.size > 0, "A single-writer proof needs an observed invocation.");
  let transitions = 0;
  for (const call of calls) {
    for (const when of ["invoke-before", "invoke-after"]) {
      assert.ok(observations.filter((event) => event.call === call && event.when === when).length === 1,
        "The full invocation and rerun must be bounded by writer observations.");
    }
  }
  for (const point of events.filter((event) => event.event === "checkpoint" && event.when === "before" && event.writerAction)) {
    const matching = (event, when) => event.call === point.call && event.key === point.key && event.ordinal === point.ordinal && event.when === when;
    const before = observations.filter((event) => matching(event, "before"));
    assert.ok(before.length === 1, "A writer mutation lacks its before observation.");
    const completed = events.find((event) => event.event === "checkpoint" && matching(event, "after"));
    const withheld = events.filter((event) => event.event === "not-dispatched" && matching(event, "before"));
    if (!completed) {
      assert.equal(withheld.length, 1, "A writer mutation has neither a completion observation nor an explicit not-dispatched record.");
      continue;
    }
    assert.equal(withheld.length, 0, "A completed writer mutation also records a withheld dispatch.");
    const after = observations.filter((event) => matching(event, "after"));
    assert.ok(after.length === 1, "A writer mutation lacks its after observation.");
    assertWriterTransition(before[0], after[0], point.writerAction, point.role, completed.writerRef ?? point.ref, completed.exit);
    transitions++;
  }
  return { singleWriter: true, samples: observations.length, transitions };
}

export async function provedCurrentClear({ events, call, pointer, readEvidence }) {
  const order = ["current-clear-intent", "current-clear-verified"];
  const bound = events.filter((event) => event.call === call);
  let last = -1;
  for (const name of order) {
    const key = "file:writeFile:destroys/" + name + ".json";
    const before = bound.findIndex((event, index) => index > last && event.event === "checkpoint" && event.when === "before" && event.key === key);
    const after = bound.findIndex((event, index) => index > before && event.event === "checkpoint" && event.when === "after" && event.key === key && event.exit === 0);
    if (before < 0 || after < 0) return false;
    last = after;
  }
  const intent = await readEvidence("current-clear-intent"), verified = await readEvidence("current-clear-verified");
  return intent?.status === "intent" && intent.subject?.pointer === pointer && verified?.status === "verified" &&
    verified.value?.absent === true && verified.intentDigest === createHash("sha256").update(JSON.stringify(intent)).digest("hex");
}

export async function proveDestroyed({ readCurrent, inventory }) {
  assert.ok(await readCurrent() === null, "A successful destroy must independently prove CURRENT absent before cleanup.");
  const remaining = await inventory();
  for (const kind of ["containers", "volumes", "networks"]) {
    assert.ok(Array.isArray(remaining[kind]) && remaining[kind].length === 0, "A successful destroy left target resources before cleanup.");
  }
  return { currentAbsent: true, emptyInventory: true };
}
