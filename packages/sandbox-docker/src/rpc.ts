import { Buffer } from "node:buffer";
import type { SandboxConnection, SandboxSessionContext } from "eve/sandbox/provider";
import { Agent, fetch as undiciFetch, type Response as UndiciResponse } from "undici";
import { isGone, replyError, sandboxError } from "./errors.js";

export const MAX_FILES = 1024;
export const MAX_FILE_BYTES = 32 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_BODY_BYTES = 48 * 1024 * 1024;
const MAX_LINE_BYTES = 4 * Math.ceil(CHUNK_BYTES / 3) + 256;
const WORKSPACE = "/workspace";
const HANDLE = /^[0-9a-f]{32}$/u;
const spawnDispatcher = new Agent({ headersTimeout: 5 * 60_000, bodyTimeout: 0 });
const hasControl = (value: string) => [...value].some((char) => char.charCodeAt(0) < 32 || char === "\u007f");

type JsonObject = Record<string, unknown>;
type BrokerResponse = Response | UndiciResponse;
type State = { readonly version: 1; readonly handle: string };
type Operation = "start" | "resume" | "spawn" | "input" | "kill" | "readFile" | "writeFiles" |
  "removePath" | "stop" | "idle" | "end";

function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parse(text: string): JsonObject {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw sandboxError("INDETERMINATE");
  }
  if (object(value)) return value;
  throw sandboxError("INDETERMINATE");
}

export function state(value: unknown): State {
  if (!object(value) || Object.keys(value).length !== 2 || value.version !== 1 ||
    typeof value.handle !== "string" || !HANDLE.test(value.handle)) {
    throw sandboxError("INDETERMINATE");
  }
  return value as State;
}

export function sessionId(ctx: SandboxSessionContext): string {
  const id = ctx.session.id;
  if (ctx.kind !== "session" || !id.length || Buffer.byteLength(id) > 1024 ||
    hasControl(id) || Buffer.from(id).toString("utf8") !== id) throw sandboxError("POLICY");
  return id;
}

export function validPath(path: string): boolean {
  return path.startsWith(`${WORKSPACE}/`) && Buffer.byteLength(path) <= 1024 &&
    !hasControl(path) && !path.includes("\\") && Buffer.from(path).toString("utf8") === path &&
    path.slice(WORKSPACE.length + 1).split("/").every((part) =>
      part.length > 0 && part !== "." && part !== ".." && Buffer.byteLength(part) <= 255);
}

function pathInput(path: string): string {
  if (!validPath(path)) throw sandboxError("POLICY");
  return path;
}

function bytes(value: unknown, max: number): Buffer {
  if (typeof value !== "string" || value.length > 4 * Math.ceil(max / 3)) {
    throw sandboxError("INDETERMINATE");
  }
  const decoded = Buffer.from(value, "base64");
  if (decoded.byteLength > max || decoded.toString("base64") !== value) {
    throw sandboxError("INDETERMINATE");
  }
  return decoded;
}

async function* chunks(response: BrokerResponse, limit: number): AsyncGenerator<Uint8Array> {
  const reader = response.body?.getReader();
  if (reader === undefined) throw sandboxError("INDETERMINATE");
  let count = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      count += value.byteLength;
      if (count > limit) throw sandboxError("INDETERMINATE");
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function readObject(response: BrokerResponse, limit: number): Promise<JsonObject> {
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let value = "";
    for await (const chunk of chunks(response, limit)) value += decoder.decode(chunk, { stream: true });
    return parse(value + decoder.decode());
  } catch {
    throw sandboxError("INDETERMINATE");
  }
}

async function* events(response: BrokerResponse): AsyncGenerator<JsonObject> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  for await (const chunk of chunks(response, MAX_BODY_BYTES)) {
    const previous = pending.length;
    pending += decoder.decode(chunk, { stream: true });
    let start = 0;
    let end = pending.indexOf("\n", previous);
    while (end !== -1) {
      if (end - start > MAX_LINE_BYTES) throw sandboxError("INDETERMINATE");
      yield parse(pending.slice(start, end));
      start = end + 1;
      end = pending.indexOf("\n", start);
    }
    pending = pending.slice(start);
    if (pending.length > MAX_LINE_BYTES) throw sandboxError("INDETERMINATE");
  }
  if (pending + decoder.decode() !== "") throw sandboxError("INDETERMINATE");
}

async function post(operation: Operation, body: JsonObject, signal?: AbortSignal): Promise<BrokerResponse> {
  const url = URL.parse(process.env.EDEN_SANDBOX_BROKER_URL ?? "");
  const token = process.env.EDEN_SANDBOX_BROKER_TOKEN;
  if (url === null || url.protocol !== "http:" || url.href !== `${url.origin}/` ||
    token === undefined || !/^[0-9a-f]{64}$/u.test(token)) throw sandboxError("UNAUTHORIZED");
  const timeout = AbortSignal.timeout(operation === "spawn" ? 12 * 60_000 : 120_000);
  const endpoint = `${url.origin}/v1/${operation}`;
  const init = {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
    redirect: "error",
    signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
  } satisfies RequestInit;
  const request = operation === "spawn"
    ? undiciFetch(endpoint, { ...init, dispatcher: spawnDispatcher })
    : fetch(endpoint, init);
  const response = await request.catch(() => { throw sandboxError("INDETERMINATE"); });
  const contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (response.status !== 200 && contentType === "application/json") {
    const error = replyError((await readObject(response, 4096)).error, response.status);
    error.booting = response.headers.get("retry-after") !== null;
    throw error;
  }
  if (response.status !== 200 || contentType !== (operation === "spawn" ? "application/x-ndjson" : "application/json")) {
    await response.body?.cancel().catch(() => undefined);
    throw sandboxError("INDETERMINATE");
  }
  return response;
}

export async function rpc(operation: Exclude<Operation, "spawn">, body: JsonObject, signal?: AbortSignal) {
  const response = await post(operation, body, signal);
  const result = await readObject(response, operation === "readFile" ? MAX_BODY_BYTES : 4096);
  const field = operation === "readFile" ? "data" : operation === "start" || operation === "resume" ? "state" : undefined;
  if (Object.keys(result).length !== (field === undefined ? 0 : 1) ||
    (field !== undefined && !Object.hasOwn(result, field))) throw sandboxError("INDETERMINATE");
  return result;
}

function output() {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(next) { controller = next; },
    cancel() { controller = undefined; },
  });
  return {
    stream,
    write(chunk: Uint8Array) { controller?.enqueue(chunk); },
    close() { controller?.close(); },
    error(error: unknown) { controller?.error(error); },
  };
}

export function connection(session: string, recorded: State): SandboxConnection {
  const binding = { session, state: recorded };
  return {
    workspaceRoot: WORKSPACE,
    async spawn({ command, workingDirectory, env, stdin = false, signal }) {
      const entries = Object.entries(env);
      if (!command.length || command.includes("\0") || Buffer.byteLength(command) > CHUNK_BYTES ||
        Buffer.from(command).toString("utf8") !== command || entries.length > 128 ||
        entries.some(([name, value]) => !/^[a-zA-Z_][a-zA-Z_0-9]*$/u.test(name) ||
          typeof value !== "string" || value.includes("\0") || Buffer.from(value).toString("utf8") !== value) ||
        entries.reduce((sum, [name, value]) => sum + Buffer.byteLength(name) + Buffer.byteLength(value), 0) > 32 * 1024) {
        throw sandboxError("POLICY");
      }
      const cwd = workingDirectory === WORKSPACE ? WORKSPACE : pathInput(workingDirectory);
      const response = await post("spawn", { ...binding, command, cwd, env, stdin }, signal);
      const stream = events(response);
      const first = await stream.next().catch(() => { throw sandboxError("INDETERMINATE"); });
      if (first.done || first.value.type !== "started" || typeof first.value.process !== "string" ||
        !HANDLE.test(first.value.process)) {
        await stream.return(undefined).catch(() => undefined);
        throw sandboxError("INDETERMINATE");
      }
      const processBinding = { ...binding, process: first.value.process };
      const stdout = output();
      const stderr = output();
      const result = (async () => {
        let count = 0;
        let exitCode: number | undefined;
        for await (const event of stream) {
          if (exitCode !== undefined) throw sandboxError("INDETERMINATE");
          if (event.type === "stdout" || event.type === "stderr") {
            const chunk = bytes(event.data, CHUNK_BYTES);
            count += chunk.byteLength;
            if (count > MAX_OUTPUT_BYTES) throw sandboxError("LIMIT");
            if (chunk.byteLength > 0) (event.type === "stdout" ? stdout : stderr).write(chunk);
          } else if (event.type === "exit" && typeof event.exitCode === "number" &&
            Number.isSafeInteger(event.exitCode)) {
            exitCode = event.exitCode;
          } else if (event.type === "error") {
            throw replyError(event.error);
          } else {
            throw sandboxError("INDETERMINATE");
          }
        }
        if (exitCode === undefined) throw sandboxError("INDETERMINATE");
        stdout.close();
        stderr.close();
        return { exitCode };
      })().catch((failure: unknown) => {
        const error = failure instanceof Error && "code" in failure &&
          typeof failure.code === "string" && failure.code.startsWith("EVE_DOCKER_SANDBOX_")
          ? failure : sandboxError("INDETERMINATE");
        stdout.error(error);
        stderr.error(error);
        throw error;
      });
      void result.catch(() => undefined);
      return {
        stdout: stdout.stream,
        stderr: stderr.stream,
        wait: () => result,
        async kill() {
          try { await rpc("kill", processBinding); }
          catch (error: unknown) { if (!isGone(error)) throw error; }
        },
        ...(stdin ? { stdin: new WritableStream<Uint8Array>({
          async write(chunk) {
            for (let offset = 0; offset < chunk.byteLength; offset += CHUNK_BYTES) {
              const data = Buffer.from(chunk.subarray(offset, offset + CHUNK_BYTES)).toString("base64");
              await rpc("input", { ...processBinding, data, eof: false }, signal);
            }
          },
          async close() { await rpc("input", { ...processBinding, data: "", eof: true }, signal); },
        }) } : {}),
      };
    },
    async readFile({ path, signal }) {
      const { data } = await rpc("readFile", { ...binding, path: pathInput(path) }, signal);
      return data === null ? null : bytes(data, MAX_FILE_BYTES);
    },
    async writeFiles({ files, signal }) {
      if (files.length > MAX_FILES || files.reduce((sum, { content }) => sum + content.byteLength, 0) > MAX_FILE_BYTES) {
        throw sandboxError("LIMIT");
      }
      await rpc("writeFiles", {
        ...binding, files: files.map(({ path, content }) => ({
          path: pathInput(path), data: Buffer.from(content).toString("base64"),
        })),
      }, signal);
    },
    async removePath({ path, force = false, recursive = false, signal }) {
      await rpc("removePath", { ...binding, path: pathInput(path), force, recursive }, signal);
    },
    async stop() { await rpc("stop", binding); },
  };
}
