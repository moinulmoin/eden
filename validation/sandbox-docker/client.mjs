import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

export const digest = (value) => createHash("sha256").update(value).digest("hex");
export const b64 = (value) => Buffer.from(value).toString("base64");
export const template = (value = "first", egress = "none") => ({
  provider: "eden-docker", version: 1, templateKey: digest(value), egress,
  seeds: [
    { root: "workspace", path: "born.txt", size: Buffer.byteLength(value), sha256: digest(value), data: b64(value) },
    { root: "skills", path: "demo/SKILL.md", size: 4, sha256: digest("demo"), data: b64("demo") },
  ],
});
export const command = (session, state, script, options = {}) => ({
  session, state, command: script, cwd: "/workspace", env: {}, stdin: false, ...options,
});

export function rpcAt(origin, token) {
  return (op, body, signal) => fetch(`${origin}/v1/${op}`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body), signal,
  });
}

export async function* events(response) {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of response.body) {
    pending += decoder.decode(chunk, { stream: true });
    let cut;
    while ((cut = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, cut);
      pending = pending.slice(cut + 1);
      yield JSON.parse(line);
    }
  }
  if (pending) throw new Error("Truncated NDJSON");
}

export async function collect(stream) {
  const result = [];
  for await (const item of stream) result.push(item);
  return result;
}

export async function eventually(check, limit = 2500, interval = 15) {
  const end = Date.now() + limit;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() >= end) throw new Error("Condition was not observed before deadline");
    await delay(interval);
  }
}
