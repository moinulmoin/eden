import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { request } from "node:https";
import { performance } from "node:perf_hooks";
import { URL } from "node:url";
import { assertNoSecrets } from "../live-docker/secrets.mjs";
import { pages, until } from "./aws.mjs";

// The longest boot a healthy start may have, from the image pull's end to the first admitted request. Live runs measured
// 150 to 227 seconds at 512 MiB and 1 GiB alike (run 11), so the gate sits above that range, not inside it.
export const bootGateMs = 300_000;

const live = "/eve/v1/aws-live";

async function open(d, path, { method = "GET", auth, body, timeout = 10_000 } = {}) {
  const hostname = new URL(d.origin).hostname;
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: d.dns.record.value, servername: hostname, path, method, agent: false,
      rejectUnauthorized: true, signal: globalThis.AbortSignal.timeout(timeout),
      headers: {
        host: hostname, ...(auth === undefined ? {} : { authorization: "Bearer " + auth }),
        ...(body === undefined ? {} : { "content-length": Buffer.byteLength(body) }),
      },
    }, resolve);
    req.once("error", reject);
    req.end(body);
  });
}

async function text(d, path, needles, options) {
  const response = await open(d, path, options);
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > 1_048_576) response.destroy();
    chunks.push(chunk);
  }
  assert(response.complete && size <= 1_048_576);
  const body = Buffer.concat(chunks).toString("utf8");
  assertNoSecrets(body, needles, "Eve HTTP output");
  return { status: response.statusCode, body };
}

export async function health(d, needles) {
  const response = await text(d, "/eve/v1/health", needles);
  assert(response.status === 200);
  const json = JSON.parse(response.body);
  assert(json.ok === true && json.status === "ready" && typeof json.workflowId === "string" && json.workflowId.length > 0);
  return Date.now();
}

export async function admit(d, auth, values) {
  const path = "/eve/v1/session";
  assert((await text(d, path, values, { method: "POST" })).status === 401);
  const admitted = await text(d, path, values, { method: "POST", auth });
  assert(admitted.status === 202);
  const { sessionId } = JSON.parse(admitted.body);
  assert(typeof sessionId === "string" && /^wrun_[a-zA-Z0-9]{1,100}$/u.test(sessionId));
  return sessionId;
}

export async function assertPersisted(d, session, auth, needles) {
  await until(async () => {
    const result = await text(d, live + "/run/" + session, needles, { auth });
    if (result.status === 503) return false;
    assert(result.status === 200);
    const body = JSON.parse(result.body);
    assert(body.tls === true);
    return body.persisted === true;
  }, { timeout: 30_000, interval: 500 });
}

export async function pacedStream(d, auth, needles) {
  const start = performance.now();
  const response = await open(d, live + "/stream", { auth, timeout: 49_000 });
  try {
    assert(response.statusCode === 200 && /^text\/event-stream(?:;|$)/iu.test(response.headers["content-type"] ?? ""));
    const at = [];
    let pending = "";
    for await (const chunk of response) {
      pending += chunk.toString("utf8");
      assert(pending.length <= 4096);
      assertNoSecrets(pending, needles, "Eve SSE output");
      let end;
      while ((end = pending.indexOf("\n\n")) >= 0) {
        assert(pending.slice(0, end) === "data: " + at.length);
        const now = performance.now();
        const time = now - (at.at(-1) ?? start);
        assert(at.length === 0 ? time < 8000 : time >= 1000 && time < 12_000);
        at.push(now);
        pending = pending.slice(end + 2);
      }
    }
    assert(response.complete && !pending && at.length === 7 && at.at(-1) - at[0] > 30_000);
    return { frames: at.length, firstMs: Math.round(at[0] - start), spanMs: Math.round(at.at(-1) - at[0]) };
  } finally {
    response.destroy();
  }
}

export async function writeSentinel(d, auth, value, needles) {
  assert((await text(d, live + "/sentinel", needles, { method: "POST", body: value, auth })).status === 204);
}

export async function checkSentinel(d, auth, value, revision, needles) {
  const result = await text(d, live + "/sentinel", needles, { auth });
  assert(result.status === 200);
  const json = JSON.parse(result.body);
  assert(json.value === value && json.revision === revision);
}

export async function scanLogs(aws, log, needles) {
  const events = await pages(aws, "logs", "filterLogEvents", { logGroupIdentifier: log.id }, "events", "nextToken");
  for (const event of events) {
    assert(typeof event.message === "string" && typeof event.logStreamName === "string");
    assertNoSecrets(event.message + event.logStreamName, needles, "ECS application logs");
  }
  return events;
}

function memorySamples(events, taskArn) {
  const marker = "EDEN_AWS_LIVE_SAMPLE ";
  const taskId = taskArn.split("/").at(-1);
  return events.filter(({ message, logStreamName }) => message.startsWith(marker) && logStreamName.endsWith("/" + taskId))
    .map(({ message }) => {
      const sample = JSON.parse(message.slice(marker.length));
      assert(Array.isArray(sample) && sample.length === 4 && sample[0] === taskArn &&
        sample.slice(1).every((number) => Number.isSafeInteger(number) && number > 0));
      const [, at, eve, efs] = sample;
      return { at, usage: eve + efs };
    }).sort((a, b) => a.at - b.at);
}

export async function measure(aws, context, readyAt, memoryMiB, needles) {
  const task = context.active;
  const pull = task.pullStoppedAt?.getTime();
  const started = task.startedAt?.getTime();
  assert(Number.isFinite(pull) && Number.isFinite(started));
  const bootMs = readyAt - pull;
  const limitBytes = memoryMiB * 1024 * 1024;
  let samples = [];
  let received = false;
  const end = Date.now() + 100_000;
  do {
    samples = memorySamples(await scanLogs(aws, context.log, needles), task.taskArn);
    received = samples.at(-1)?.at >= readyAt + 30_000;
    if (received || Date.now() >= end) break;
    await new Promise((resolve) => globalThis.setTimeout(resolve, 1500));
  } while (Date.now() <= end);
  const coverage = !!received && samples[0].at >= pull - 1000 &&
    samples[0].at <= Math.min(readyAt, started + 35_000) && samples.length >= 30 &&
    samples.every((sample, i) => i === 0 || sample.at - samples[i - 1].at > 0 && sample.at - samples[i - 1].at <= 2500);
  const peakBytes = samples.reduce((peak, { usage }) => Math.max(peak, usage), 0);
  return {
    taskArn: task.taskArn, limitBytes, peakBytes: samples.length ? peakBytes : null, count: samples.length, bootMs, coverage,
    ok: coverage && peakBytes <= 0.8 * limitBytes && bootMs >= 0 && bootMs <= bootGateMs,
  };
}
