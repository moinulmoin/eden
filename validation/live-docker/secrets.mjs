/* global Buffer */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, createReadStream, existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, URL } from "node:url";

export function assertNoSecrets(text, values, surface) {
  assert(!values.some((value) => text.includes(value)), `A runtime secret appeared in ${surface}.`);
}

export async function assertCleanRecords(root, values) {
  const overlap = Math.max(...values.map((value) => Buffer.byteLength(value))) - 1;
  for (const entry of readdirSync(root)) {
    assertNoSecrets(entry, values, "Docker deployment record paths");
    const path = join(root, entry);
    const stat = lstatSync(path);
    if (stat.isDirectory()) await assertCleanRecords(path, values);
    else if (stat.isSymbolicLink()) assertNoSecrets(readlinkSync(path), values, "Docker deployment record links");
    else if (stat.isFile()) {
      let tail = Buffer.alloc(0);
      for await (const chunk of createReadStream(path)) {
        const block = Buffer.concat([tail, chunk]);
        assertNoSecrets(block, values, "Docker deployment records");
        tail = overlap > 0 ? block.subarray(-overlap) : Buffer.alloc(0);
      }
    }
  }
}

export function watchDockerArgv(directory, executable, values, dockerConfig) {
  const needles = join(directory, "needles");
  const leak = join(directory, "docker-argv-leak");
  const seen = join(directory, "docker-argv-seen");
  const images = join(directory, "image-ids");
  const containers = join(directory, "container-ids");
  const networks = join(directory, "network-ids");
  writeFileSync(needles, values.join("\n") + "\n", { mode: 0o600 });
  const quote = (path) => "'" + path.replaceAll("'", "'\\''") + "'";
  const shim = join(directory, "docker");
  writeFileSync(shim, `#!/bin/sh
${dockerConfig === undefined ? "" : `if [ -z "$DOCKER_CONFIG" ]; then export DOCKER_CONFIG=${quote(dockerConfig)}; fi`}
: > ${quote(seen)}
while IFS= read -r needle; do
  for arg in "$@"; do
    case "$arg" in
      *"$needle"*) : > ${quote(leak)} ;;
    esac
  done
done < ${quote(needles)}
if [ "$1" = build ]; then
  iid=
  prev=
  for arg in "$@"; do
    if [ "$prev" = "--iidfile" ]; then iid=$arg; fi
    prev=$arg
  done
  ${quote(executable)} "$@"
  status=$?
  case "$iid" in
    ${quote(dirname(directory) + "/")}*)
      if [ -f "$iid" ]; then
        id=$(cat "$iid")
        case "${"$"}{id#sha256:}" in
          *[!0-9a-f]*|"") ;;
          *) if [ "${"$"}{#id}" = 71 ]; then printf '%s\\n' "$id" >> ${quote(images)}; fi ;;
        esac
      fi
      ;;
  esac
  exit "$status"
fi
case "$1 $2" in
  "create "*|"container create") receipt=${quote(containers)} ;;
  "network create") receipt=${quote(networks)} ;;
  *) exec ${quote(executable)} "$@" ;;
esac
id=$(${quote(executable)} "$@") || exit $?
case "$id" in
  *[!0-9a-f]*|"") ;;
  *) if [ "${"$"}{#id}" = 64 ]; then printf '%s\\n' "$id" >> "$receipt"; fi ;;
esac
printf '%s\\n' "$id"
`);
  chmodSync(shim, 0o700);
  return { needles, leak, seen, images, containers, networks };
}

export function readReceipts(path, pattern) {
  return existsSync(path) ? readFileSync(path, "utf8").split(/\s+/u).filter((id) => pattern.test(id)) : [];
}

export async function assertCleanImage(engine, image, needles, env) {
  const scanner = fileURLToPath(new URL("./scan-image.py", import.meta.url));
  const options = { env, timeout: 300_000, killSignal: "SIGKILL" };
  const saver = spawn(engine.executable, ["image", "save", image], { ...options, stdio: ["ignore", "pipe", "ignore"] });
  const scan = spawn("python3", [scanner, needles], { ...options, stdio: ["pipe", "ignore", "ignore"] });
  const status = (child) => new Promise((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  });
  scan.stdin.on("error", () => {});
  scan.once("error", () => saver.kill("SIGKILL"));
  scan.once("exit", (code) => { if (code !== 0 && code !== 3) saver.kill("SIGKILL"); });
  saver.stdout.pipe(scan.stdin);
  const [saved, scanned] = await Promise.all([status(saver), status(scan)]);
  assert(scanned !== 3, "A runtime secret appeared in an image layer or metadata.");
  assert(saved === 0 && scanned === 0, "Could not scan the full Docker image archive.");
}
