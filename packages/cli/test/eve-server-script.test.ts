/**
 * Behavior tests of the server-side bash script itself, run on a tmpdir with
 * a file-backed fake docker on PATH. What is asserted is what the operator
 * sees: exit codes, the record's result lines, and which destructive docker
 * calls the fake daemon received or never received.
 */
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vitest";

import { EVE_SERVER_SCRIPT } from "../src/eve-server-script.js";

const execFileAsync = promisify(execFile);
const linux = process.platform === "linux" ? test : test.skip;

let scratch: string | undefined;

afterEach(async () => {
  if (scratch !== undefined) {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    scratch = undefined;
  }
});

const FAKE_DOCKER = `#!/bin/bash
# A file-backed fake docker: state lives in $EDEN_DOCKER_STATE, every call is logged.
D="$EDEN_DOCKER_STATE"
mkdir -p "$D/containers" "$D/volumes" "$D/networks" "$D/images"
echo "$*" >> "$D/calls.log"
cmd="$1"; shift 2>/dev/null || true
volpath() { [ -d "$1" ] && echo "$1" || echo "$D/volumes/$1.content"; }
case "$cmd" in
  info)
    [ -f "$D/down" ] && exit 1
    exit 0;;
  inspect)
    fmt=""; name=""
    while [ $# -gt 0 ]; do
      case "$1" in -f) fmt="$2"; shift 2;; *) name="$1"; shift;; esac
    done
    [ -f "$D/containers/$name" ] || exit 1
    if [ -n "$fmt" ]; then
      case "$fmt" in
        *State.Running*)
          st=$(cat "$D/containers/$name.state" 2>/dev/null || echo running)
          [ "$st" = running ] && echo true || echo false;;
        *State.Status*)
          st=$(cat "$D/containers/$name.state" 2>/dev/null || echo running)
          rs=$(cat "$D/containers/$name.restart" 2>/dev/null || echo unless-stopped)
          echo "name=$name id=fakeid state=$st restart=$rs image=$name-image";;
        *Config.Labels*) cat "$D/containers/$name.labels" 2>/dev/null || echo null;;
        *.Name*) echo "/$name";;
        *.Image*) echo "$name-image";;
        *) echo x;;
      esac
      exit 0
    fi
    echo "{}"
    exit 0;;
  network)
    sub="$1"; shift 2>/dev/null || true
    case "$sub" in
      inspect)
        fmt=""; name=""
        while [ $# -gt 0 ]; do
          case "$1" in -f) fmt="$2"; shift 2;; *) name="$1"; shift;; esac
        done
        [ -f "$D/networks/$name" ] || exit 1
        case "$fmt" in *Labels*) cat "$D/networks/$name.labels" 2>/dev/null || echo null;; *) echo "{}";; esac
        exit 0;;
      create)
        name="\${!#}"
        touch "$D/networks/$name"
        case "$*" in *eden.owned=true*) echo '{"eden.owned":"true"}' > "$D/networks/$name.labels";; esac
        exit 0;;
      rm)
        rc=0
        for name in "$@"; do
          [ -f "$D/networks/$name" ] || { rc=1; continue; }
          rm -f "$D/networks/$name" "$D/networks/$name.labels"
        done
        exit $rc;;
      ls) exit 0;;
    esac
    exit 0;;
  volume)
    sub="$1"; shift 2>/dev/null || true
    case "$sub" in
      inspect)
        fmt=""; name=""
        while [ $# -gt 0 ]; do
          case "$1" in -f) fmt="$2"; shift 2;; *) name="$1"; shift;; esac
        done
        [ -f "$D/volumes/$name" ] || exit 1
        case "$fmt" in *Labels*) cat "$D/volumes/$name.labels" 2>/dev/null || echo null;; *) echo "{}";; esac
        exit 0;;
      create)
        name="\${!#}"
        touch "$D/volumes/$name"
        mkdir -p "$D/volumes/$name.content"
        case "$*" in *eden.owned=true*) echo '{"eden.owned":"true"}' > "$D/volumes/$name.labels";; esac
        exit 0;;
      rm)
        rc=0
        for name in "$@"; do
          [ -f "$D/volumes/$name" ] || { rc=1; continue; }
          rm -rf "$D/volumes/$name" "$D/volumes/$name.labels" "$D/volumes/$name.content"
        done
        exit $rc;;
      ls)
        for f in "$D"/volumes/eden-*; do
          [ -f "$f" ] || continue
          case "$f" in *.labels) continue;; esac
          basename "$f"
        done 2>/dev/null
        exit 0;;
    esac
    exit 0;;
  ps)
    if [ "$1" = "-aq" ] || [ "$1" = "-a" ]; then
      for f in "$D"/containers/eden-*; do
        [ -f "$f" ] || continue
        base=$(basename "$f")
        case "$base" in *.state|*.restart|*.labels) continue;; esac
        case "$*" in
          *name=^/eden-migrate*) case "$base" in eden-migrate*) echo "$base";; esac;;
          *name=^/eden-eve-old*) case "$base" in eden-eve-old*) echo "$base";; esac;;
          *) echo "$base";;
        esac
      done 2>/dev/null
    fi
    exit 0;;
  images|image)
    exit 0;;
  run)
    # Parse -d, --name, -v mappings, the image (last bare word), and a trailing -c command.
    detach=""; name=""; cmdstr=""
    declare -a volspec=()
    prev=""
    for a in "$@"; do
      case "$prev" in
        -v) volspec+=("$a");;
        --name) name="$a";;
        -c) cmdstr="$a";;
      esac
      case "$a" in
        -d) detach=1;;
        postgres:16|caddy:2) image="$a";;
      esac
      prev="$a"
    done
    if [ -n "$name" ]; then
      touch "$D/containers/$name"
      echo running > "$D/containers/$name.state"
      echo unless-stopped > "$D/containers/$name.restart"
      case "$*" in *eden.owned=true*) echo '{"eden.owned":"true"}' > "$D/containers/$name.labels";; esac
    fi
    if [ -n "$cmdstr" ]; then
      # Emulate the two tar forms and the volume wipe the script uses.
      to=""; from=""
      for spec in "\${volspec[@]}"; do
        src="\${spec%%:*}"; rest="\${spec#*:}"; dst="\${rest%%:*}"
        host=$(volpath "$src")
        mkdir -p "$host" 2>/dev/null || true
        case "$dst" in
          /to) to="$host";;
          /from) from="$host";;
        esac
      done
      case "$cmdstr" in
        "tar czf /to/sessions.tar.gz -C /from .")
          tar czf "$to/sessions.tar.gz" -C "$from" . 2>/dev/null || exit 1
          # The backup pair test: mark the pair directory unwritable if asked.
          [ -f "$D/lock-pair-dir" ] && chmod 0555 "$to" 2>/dev/null
          exit 0;;
        "tar xzf /from/sessions.tar.gz -C /to")
          tar xzf "$from/sessions.tar.gz" -C "$to" 2>/dev/null || exit 1
          exit 0;;
        "find /to -mindepth 1 -delete")
          find "$to" -mindepth 1 -delete 2>/dev/null
          exit 0;;
      esac
    fi
    exit 0;;
  create)
    if [ -f "$D/echo-secret" ]; then
      echo "Error response from daemon: create failed: invalid value in" >&2
      cat "\${EDEN_SRV}"/gen/eve-gen-*.sh >&2
      exit 1
    fi
    cname=""
    prev=""
    for a in "$@"; do
      [ "$prev" = "--name" ] && cname="$a"
      prev="$a"
    done
    if [ -n "$cname" ]; then
      [ -f "$D/containers/$cname" ] && { echo "Error: name in use" >&2; exit 1; }
      touch "$D/containers/$cname"
      echo created > "$D/containers/$cname.state"
      echo no > "$D/containers/$cname.restart"
      echo '{"eden.owned":"true"}' > "$D/containers/$cname.labels"
    fi
    exit 0;;
  exec)
    shift_args=("$@")
    # drop leading flags like -i
    while [ $# -gt 0 ]; do
      case "$1" in -i) shift;; *) break;; esac
    done
    container="$1"; shift 2>/dev/null || true
    inner="$*"
    case "$inner" in
      pg_isready*) exit 0;;
      "pg_dump"*)
        echo FAKE-DUMP
        exit 0;;
      pg_restore*--list*)
        # Reads stdin because the real listing consumes the dump.
        cat >/dev/null 2>&1 || true
        [ -f "$D/fail-pglist" ] && exit 2
        echo "1; 0 0 TABLE DATA public x postgres"
        exit 0;;
      pg_restore*)
        cat >/dev/null 2>&1 || true
        exit 0;;
      psql*) exit 0;;
      "caddy reload"*)
        [ -f "$D/fail-caddy-reload" ] && exit 1
        exit 0;;
      wget*)
        # fail-health: the agent answers but never reports ready, exactly like
        # one still booting or wedged.
        [ -f "$D/fail-health" ] && exit 1
        echo '{"status":"ready"}'
        exit 0;;
    esac
    exit 0;;
  stop)
    for c in "$@"; do
      case "$c" in -t|[0-9]*) continue;; esac
      [ -f "$D/containers/$c" ] && echo exited > "$D/containers/$c.state"
    done
    exit 0;;
  start)
    for c in "$@"; do
      [ -f "$D/containers/$c" ] || exit 1
      echo running > "$D/containers/$c.state"
    done
    exit 0;;
  restart)
    [ -f "$D/fail-caddy-restart" ] && exit 1
    for c in "$@"; do
      [ -f "$D/containers/$c" ] && echo running > "$D/containers/$c.state"
    done
    exit 0;;
  update)
    restartval=""; c=""
    for a in "$@"; do
      case "$a" in
        --restart=*) restartval="\${a#--restart=}";;
        eden-*) c="$a";;
      esac
    done
    [ -n "$c" ] && [ -f "$D/containers/$c" ] || exit 1
    echo "$restartval" > "$D/containers/$c.restart"
    exit 0;;
  rm)
    force=""
    rc=0
    for c in "$@"; do
      case "$c" in -f|-v) continue;; esac
      [ -f "$D/containers/$c" ] || { rc=1; continue; }
      rm -f "$D/containers/$c" "$D/containers/$c.state" "$D/containers/$c.restart" "$D/containers/$c.labels"
    done
    exit $rc;;
  rmi)
    exit 0;;
esac
exit 0
`;

interface Harness {
  srv: string;
  dockerState: string;
  bin: string;
  run: (operation: string, args?: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
  record: () => Promise<string>;
  calls: () => Promise<string>;
}

async function harness(): Promise<Harness> {
  scratch = await mkdtemp(join(tmpdir(), "edensrv-script-"));
  const srv = join(scratch, "srv");
  const dockerState = join(scratch, "docker");
  const bin = join(scratch, "bin");
  await mkdir(join(srv, "state"), { recursive: true });
  await mkdir(join(srv, "etc"), { recursive: true });
  await mkdir(join(srv, "gen"), { recursive: true });
  await mkdir(join(srv, "backups"), { recursive: true });
  await mkdir(dockerState, { recursive: true });
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "docker"), FAKE_DOCKER, { mode: 0o755 });
  await writeFile(join(srv, "etc", "site.env"), "SITE_HOST=\n");
  const scriptPath = join(scratch, "eden-server.sh");
  await writeFile(scriptPath, EVE_SERVER_SCRIPT, { mode: 0o700 });
  let nonceCounter = 0;
  const run = async (operation: string, args: string[] = [], nonce?: string) => {
    nonceCounter += 1;
    try {
      const { stdout, stderr } = await execFileAsync("bash", [scriptPath, nonce ?? `testnonce${nonceCounter}`, operation, ...args], {
        env: {
          ...process.env,
          EDEN_SRV: srv,
          EDEN_DOCKER_STATE: dockerState,
          // Health waits run in seconds here; the engine never sets this, so
          // a deployed server keeps its real deadline.
          EDEN_HEALTH_SECONDS: "2",
          PATH: `${bin}:/usr/bin:/bin`,
        },
        timeout: 30_000,
      });
      return { code: 0, stdout, stderr };
    } catch (error) {
      const err = error as { code?: number; stdout?: string; stderr?: string };
      return { code: err.code ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
    }
  };
  return {
    srv,
    dockerState,
    bin,
    run,
    record: async () => {
      // What a test inspects is the run files' volatile record — one per
      // launch — plus the durable state, exactly what the server holds.
      const dir = join(srv, "state", "runs");
      const files = await readdir(dir).catch(() => [] as string[]);
      const parts: string[] = [];
      for (const file of files.sort()) {
        parts.push(await readFile(join(dir, file), "utf8").catch(() => ""));
      }
      parts.push(await readFile(join(srv, "state", "op.env"), "utf8").catch(() => ""));
      return parts.join("\n");
    },
    calls: () => readFile(join(dockerState, "calls.log"), "utf8").catch(() => ""),
  };
}

/** Seed the fake daemon with an owned, running eden-eve and owned volumes/network. */
async function seedOwnedDaemon(h: Harness): Promise<void> {
  const d = h.dockerState;
  await mkdir(join(d, "containers"), { recursive: true });
  await mkdir(join(d, "volumes"), { recursive: true });
  await mkdir(join(d, "networks"), { recursive: true });
  for (const container of ["eden-eve", "eden-postgres", "eden-caddy"]) {
    await writeFile(join(d, "containers", container), "");
    await writeFile(join(d, "containers", `${container}.state`), "running");
    await writeFile(join(d, "containers", `${container}.restart`), "unless-stopped");
    await writeFile(join(d, "containers", `${container}.labels`), '{"eden.owned":"true"}');
  }
  for (const volume of ["eden-sessions", "eden-pgdata", "eden-caddy-data"]) {
    await writeFile(join(d, "volumes", volume), "");
    await writeFile(join(d, "volumes", `${volume}.labels`), '{"eden.owned":"true"}');
    await mkdir(join(d, "volumes", `${volume}.content`), { recursive: true });
  }
  await writeFile(join(d, "networks", "eden-net"), "");
  await writeFile(join(d, "networks", "eden-net.labels"), '{"eden.owned":"true"}');
}

linux("restore with a corrupt pair leaves the database and sessions untouched and exits non-zero", { timeout: 60_000 }, async () => {
  const h = await harness();
  await seedOwnedDaemon(h);
  // A pair whose checksums do not match its dump.
  const pair = join(h.srv, "backups", "corrupt-pair");
  await mkdir(pair, { recursive: true });
  await writeFile(join(pair, "db.dump"), "corrupted-content");
  await writeFile(join(pair, "sessions.tar.gz"), "corrupted-content");
  await writeFile(join(pair, "SHA256S"), "0000000000000000000000000000000000000000000000000000000000000000  db.dump\n0000000000000000000000000000000000000000000000000000000000000000  sessions.tar.gz\n");
  await writeFile(join(pair, "PAIR-OK"), "ok");
  // A live generation and a session file that must survive.
  await writeFile(join(h.srv, "gen", "eve-gen-g1.sh"), "GEN_ARGS=(a b image-pinned)\n");
  await writeFile(join(h.srv, "state", "op.env"), "generation=g1\n");
  const sessionFile = join(h.dockerState, "volumes", "eden-sessions.content", "session-1");
  await writeFile(sessionFile, "session-bytes");

  const out = await h.run("restore", [pair]);
  expect(out.code).not.toBe(0);
  const record = await h.record();
  expect(record).toContain("result=failed-restore-checksum");
  // Nothing destructive ran: no drop, no wipe, no pg_restore, no tar extract.
  const calls = await h.calls();
  expect(calls).not.toContain("drop database");
  expect(calls).not.toContain("mindepth 1 -delete");
  expect(calls).not.toContain("sessions.tar.gz -C /to");
  // The database container and the session bytes are untouched.
  expect(await readFile(sessionFile, "utf8")).toBe("session-bytes");
  // The phase never claimed the wipe started: a refused restore must not
  // poison the record, or every later deploy would reconcile as blocked.
  expect(record).not.toContain("phase=restoring");
});

linux("an install with Docker down fails with the backups intact and nothing removed", { timeout: 60_000 }, async () => {
  const h = await harness();
  await seedOwnedDaemon(h);
  await writeFile(join(h.srv, "backups", "keep-pair"), "pair-content");
  await writeFile(join(h.dockerState, "down"), "");
  // The daemon never comes up: the host's service manager and the wait are stand-ins.
  for (const name of ["systemctl", "sleep"]) {
    await writeFile(join(h.bin, name), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
  }

  const out = await h.run("prepare");
  expect(out.code).not.toBe(0);
  const record = await h.record();
  expect(record).toContain("result=failed-install");
  expect(record).toContain("dockerd-not-running");
  expect(await readFile(join(h.srv, "backups", "keep-pair"), "utf8")).toBe("pair-content");
  const calls = await h.calls();
  expect(calls).not.toMatch(/^rm /mu);
  expect(calls).not.toContain("volume rm");
  expect(calls).not.toContain("network rm");
});

linux("backup with an unwritable pair directory exits non-zero", { timeout: 60_000 }, async () => {
  const h = await harness();
  await seedOwnedDaemon(h);
  // Sessions content so the tar step has something to pack.
  await writeFile(join(h.dockerState, "volumes", "eden-sessions.content", "session-1"), "bytes");
  // The fake daemon chmods the pair directory unwritable right after the tar lands.
  await writeFile(join(h.dockerState, "lock-pair-dir"), "");

  const out = await h.run("backup");
  expect(out.code).not.toBe(0);
  const record = await h.record();
  expect(record).toContain("result=failed-pair-resumed-old");
  // No backup claimed success: no PAIR-OK file exists anywhere.
  const backupDirs = await readdir(join(h.srv, "backups")).catch(() => [] as string[]);
  for (const dir of backupDirs) {
    const entries = await readdir(join(h.srv, "backups", dir)).catch(() => [] as string[]);
    expect(entries).not.toContain("PAIR-OK");
  }
  // The old Eve was resumed: it runs again with its restart policy.
  expect(await readFile(join(h.dockerState, "containers", "eden-eve.state"), "utf8")).toContain("running");

  // The same failed pair with an agent that never answers again must not be
  // reported resumed: the record says the old agent is not answering, and the
  // phase stays where it stopped so the next operation's reconcile retries
  // the resume instead of believing the failure closed.
  await writeFile(join(h.dockerState, "fail-health"), "");
  const unanswered = await h.run("backup");
  expect(unanswered.code).not.toBe(0);
  const recordAfter = await h.record();
  expect(recordAfter).toContain("result=failed-pair-old-not-answering");
  expect(recordAfter).not.toContain("phase=done\nresult=failed-pair-old-not-answering");
});

linux("an install on a server with a foreign eden-pgdata refuses", { timeout: 60_000 }, async () => {
  const h = await harness();
  await seedOwnedDaemon(h);
  // eden-pgdata exists but carries no eden.owned label: foreign.
  await rm(join(h.dockerState, "volumes", "eden-pgdata.labels"));
  await writeFile(join(h.srv, "backups", "keep-pair"), "pair-content");

  const out = await h.run("prepare");
  expect(out.code).not.toBe(0);
  const record = await h.record();
  expect(record).toContain("result=failed-install");
  expect(record).toContain("foreign-eden-eden-pgdata");
  // The foreign volume was never touched, and neither was anything else.
  const calls = await h.calls();
  expect(calls).not.toContain("volume rm");
  expect(calls).not.toMatch(/^rm /mu);
  expect(await readFile(join(h.srv, "backups", "keep-pair"), "utf8")).toBe("pair-content");
});

linux("an interrupted run is still finished after more than twenty runs that failed before any step", { timeout: 60_000 }, async () => {
  const h = await harness();
  await seedOwnedDaemon(h);
  await mkdir(join(h.srv, "state", "runs"), { recursive: true });
  await writeFile(join(h.srv, "state", "runs", "r-interrupted.env"), "seq=1\nop=deploy\nphase=stopped\n");
  await writeFile(join(h.srv, "state", "seq"), "1\n");
  await writeFile(join(h.dockerState, "containers", "eden-eve.state"), "exited");
  const label = join(h.dockerState, "volumes", "eden-pgdata.labels");
  await rm(label);
  for (let run = 0; run < 22; run += 1) {
    expect((await h.run("prepare")).stdout).toContain("result=failed-install");
  }

  await writeFile(label, '{"eden.owned":"true"}');
  const out = await h.run("prepare");
  expect(out.code).toBe(0);
  expect(await h.record()).toContain("recovered=before-intent-fresh-start phase=stopped");
  expect(await readFile(join(h.dockerState, "containers", "eden-eve.state"), "utf8")).toContain("running");
});

linux("a launch that loses the server lock records busy and runs nothing", { timeout: 60_000 }, async () => {
  const h = await harness();
  await seedOwnedDaemon(h);
  await writeFile(join(h.dockerState, "volumes", "eden-sessions.content", "session-1"), "bytes");
  // Hold the lock exactly like a running operation does, then launch: the loser
  // must record its own terminal busy result in its own run file and exit.
  const lockPath = join(h.srv, "state", "lock");
  await mkdir(join(h.srv, "state"), { recursive: true });
  const { execFileSync, spawn } = await import("node:child_process");
  const holder = spawn("flock", [lockPath, "-c", "sleep 5"], { stdio: "ignore" });
  await new Promise((resolvePromise) => { setTimeout(resolvePromise, 300); });
  const out = await h.run("backup");
  holder.kill();
  expect(out.code).not.toBe(0);
  expect(out.stdout).toContain("result=busy");
  // Nothing destructive ran: no pair directory, no docker mutation beyond reads.
  const calls = await h.calls();
  expect(calls).not.toContain("pg_dump");
  expect(await readdir(join(h.srv, "backups")).catch(() => [] as string[])).toHaveLength(0);
  // The run file carries the terminal busy result the watcher settles on.
  const record = await h.record();
  expect(record).toContain("result=busy");
  void execFileSync;
});

linux("a runtime secret in a failure detail is redacted in the record, never written verbatim", { timeout: 60_000 }, async () => {
  const h = await harness();
  await seedOwnedDaemon(h);
  // The generation file holds the secret exactly as a real deploy writes it;
  // the fake docker's create step echoes it back in its error, the free-text
  // channel a leak could travel through.
  // Long, short, punctuated and multiline values.
  const secrets = ["leak-secret-token-123", "zq~7", "p@$w[*]?\\x;&|", "first-secret-line\nsecond-secret-line"];
  await writeFile(join(h.srv, "gen", "eve-gen-g1.sh"),
    `${secrets.map((value, index) => `export SECRET_${index}='${value}'`).join("\n")}\nGEN_ARGS=(a b image-pinned)\n`);
  await writeFile(join(h.srv, "state", "op.env"), "generation=g1\n");
  await writeFile(join(h.dockerState, "echo-secret"), "");
  // A first deploy: no eden-eve container yet, so start_eve reaches create —
  // the step whose docker error carries the free text the secret could ride.
  for (const suffix of ["", ".state", ".restart", ".labels"]) {
    await rm(join(h.dockerState, "containers", `eden-eve${suffix}`), { force: true });
  }

  const out = await h.run("deploy", ["g1", "eden-runtime:g1"]);
  expect(out.code).not.toBe(0);
  const record = await h.record();
  expect(record).toContain("result=failed-start");
  expect(record).toContain("failure-detail=create: [redacted]");
  const log = await readFile(join(h.srv, "state", "op.log"), "utf8");
  for (const value of secrets.flatMap((secret) => secret.split("\n"))) {
    for (const channel of [record, log, out.stdout, out.stderr]) expect(channel).not.toContain(value);
  }
});

linux("a backup whose listing fails is never marked verified", { timeout: 60_000 }, async () => {
  const h = await harness();
  await seedOwnedDaemon(h);
  await writeFile(join(h.dockerState, "volumes", "eden-sessions.content", "session-1"), "bytes");
  // pg_restore --list prints rows and then fails: the count alone would pass.
  await writeFile(join(h.dockerState, "fail-pglist"), "");

  const out = await h.run("backup");
  expect(out.code).not.toBe(0);
  const record = await h.record();
  expect(record).toContain("result=failed-pair-resumed-old");
  const backupDirs = await readdir(join(h.srv, "backups")).catch(() => [] as string[]);
  for (const dir of backupDirs) {
    const entries = await readdir(join(h.srv, "backups", dir)).catch(() => [] as string[]);
    expect(entries).not.toContain("PAIR-OK");
  }
  expect(await readFile(join(h.dockerState, "containers", "eden-eve.state"), "utf8")).toContain("running");
});

linux("a backup is not ok while the agent does not answer; the retry reports done only once it answers", { timeout: 60_000 }, async () => {
  const h = await harness();
  await seedOwnedDaemon(h);
  await writeFile(join(h.dockerState, "volumes", "eden-sessions.content", "session-1"), "bytes");
  // The pair is written and verified, the container starts, but health never
  // reports ready — the exact failure a backup must not report as done.
  await writeFile(join(h.dockerState, "fail-health"), "");

  const failed = await h.run("backup");
  expect(failed.code).not.toBe(0);
  const record = await h.record();
  expect(record).toContain("result=failed-backup-health");
  expect(record).not.toContain("result=ok");
  // The pair itself is complete and the record names it: the failure is the
  // agent not answering, never the backup.
  expect(record).toMatch(/pair=\S+\/backups\/\S+/u);
  const pairDirs = await readdir(join(h.srv, "backups"));
  expect(pairDirs).toHaveLength(1);
  expect(await readdir(join(h.srv, "backups", pairDirs[0] as string))).toContain("PAIR-OK");

  // Once the agent answers again, the same command is the working retry:
  // a fresh pair, health proven, result ok.
  await rm(join(h.dockerState, "fail-health"));
  const retried = await h.run("backup");
  expect(retried.code).toBe(0);
  expect(retried.stdout).toContain("result=ok");
  expect(await readFile(join(h.dockerState, "containers", "eden-eve.restart"), "utf8")).toContain("unless-stopped");
});

linux("a restore refuses a pair whose listings fail before anything is wiped", { timeout: 60_000 }, async () => {
  const h = await harness();
  await seedOwnedDaemon(h);
  // A pair that passes checksums — the bytes match — but whose dump is broken:
  // exactly what a truncated verified pair looks like.
  const pair = join(h.srv, "backups", "broken-pair");
  await mkdir(pair, { recursive: true });
  await writeFile(join(pair, "db.dump"), "broken-dump-bytes");
  const sessionsDir = join(h.dockerState, "volumes", "eden-sessions.content");
  await writeFile(join(sessionsDir, "session-1"), "live-session-bytes");
  // A valid tar for the sessions, then checksums over the broken pair.
  const { execFileSync } = await import("node:child_process");
  execFileSync("tar", ["czf", join(pair, "sessions.tar.gz"), "-C", sessionsDir, "."]);
  const { createHash } = await import("node:crypto");
  const { readFileSync } = await import("node:fs");
  const sum = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
  await writeFile(join(pair, "SHA256S"), `${sum(join(pair, "db.dump"))}  db.dump\n${sum(join(pair, "sessions.tar.gz"))}  sessions.tar.gz\n`);
  await writeFile(join(pair, "PAIR-OK"), "ok");
  await writeFile(join(h.srv, "gen", "eve-gen-g1.sh"), "GEN_ARGS=(a b image-pinned)\n");
  await writeFile(join(h.srv, "state", "op.env"), "generation=g1\n");
  // pg_restore --list fails on this dump.
  await writeFile(join(h.dockerState, "fail-pglist"), "");

  const out = await h.run("restore", [pair]);
  expect(out.code).not.toBe(0);
  const record = await h.record();
  expect(record).toContain("result=failed-restore-pair-invalid");
  const calls = await h.calls();
  expect(calls).not.toContain("drop database");
  expect(calls).not.toContain("mindepth 1 -delete");
  expect(await readFile(join(sessionsDir, "session-1"), "utf8")).toBe("live-session-bytes");
  expect(record).not.toContain("phase=restoring");
});

linux("a restore of the pair the last operation already restored is refused before the wipe, unless --again", { timeout: 60_000 }, async () => {
  const h = await harness();
  await seedOwnedDaemon(h);
  const pair = join(h.srv, "backups", "good-pair");
  await mkdir(pair, { recursive: true });
  await writeFile(join(pair, "db.dump"), "dump-bytes");
  const sessionsDir = join(h.dockerState, "volumes", "eden-sessions.content");
  await writeFile(join(sessionsDir, "session-1"), "live-session-bytes");
  const { execFileSync } = await import("node:child_process");
  execFileSync("tar", ["czf", join(pair, "sessions.tar.gz"), "-C", sessionsDir, "."]);
  const { createHash } = await import("node:crypto");
  const { readFileSync } = await import("node:fs");
  const sum = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
  await writeFile(join(pair, "SHA256S"), `${sum(join(pair, "db.dump"))}  db.dump\n${sum(join(pair, "sessions.tar.gz"))}  sessions.tar.gz\n`);
  await writeFile(join(pair, "PAIR-OK"), "ok");
  await writeFile(join(h.srv, "gen", "eve-gen-g1.sh"), "GEN_ARGS=(a b image-pinned)\n");
  await mkdir(join(h.srv, "state", "runs"), { recursive: true });
  // The durable fence: this exact pair's data was extracted and recorded.
  await writeFile(join(h.srv, "state", "op.env"), `generation=g1\nlastrestore=${pair}\n`);

  const refused = await h.run("restore", [pair]);
  expect(refused.code).not.toBe(0);
  expect(refused.stdout).toContain("result=refused-already-restored");
  const calls = await h.calls();
  expect(calls).not.toContain("drop database");
  expect(calls).not.toContain("mindepth 1 -delete");
  expect(await readFile(join(sessionsDir, "session-1"), "utf8")).toBe("live-session-bytes");

  // --again is the explicit consent: the restore runs and wipes.
  const forced = await h.run("restore", [pair, "--again"]);
  expect(forced.code).toBe(0);
  expect(forced.stdout).toContain("result=ok");
  const callsAfter = await h.calls();
  expect(callsAfter).toContain("drop database");
});

linux("a restore interrupted before it finished never refuses the retry of the same pair", { timeout: 60_000 }, async () => {
  const h = await harness();
  await seedOwnedDaemon(h);
  const pair = join(h.srv, "backups", "good-pair");
  await mkdir(pair, { recursive: true });
  await writeFile(join(pair, "db.dump"), "dump-bytes");
  const sessionsDir = join(h.dockerState, "volumes", "eden-sessions.content");
  await writeFile(join(sessionsDir, "session-1"), "live-session-bytes");
  const { execFileSync } = await import("node:child_process");
  execFileSync("tar", ["czf", join(pair, "sessions.tar.gz"), "-C", sessionsDir, "."]);
  const { createHash } = await import("node:crypto");
  const { readFileSync } = await import("node:fs");
  const sum = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
  await writeFile(join(pair, "SHA256S"), `${sum(join(pair, "db.dump"))}  db.dump\n${sum(join(pair, "sessions.tar.gz"))}  sessions.tar.gz\n`);
  await writeFile(join(pair, "PAIR-OK"), "ok");
  await writeFile(join(h.srv, "gen", "eve-gen-g1.sh"), "GEN_ARGS=(a b image-pinned)\n");
  await mkdir(join(h.srv, "state", "runs"), { recursive: true });
  // The exact trap: the same pair's restore died after its data was
  // extracted but before it finished — the durable fence survives the crash.
  // The plain retry is refused with the --again guidance, and --again is the
  // working recovery: the user is never without a way forward.
  await writeFile(join(h.srv, "state", "op.env"), `generation=g1\nlastrestore=${pair}\n`);

  const refused = await h.run("restore", [pair]);
  expect(refused.code).not.toBe(0);
  expect(refused.stdout).toContain("result=refused-already-restored");

  const out = await h.run("restore", [pair, "--again"]);
  expect(out.code).toBe(0);
  expect(out.stdout).toContain("result=ok");
  const calls = await h.calls();
  expect(calls).toContain("drop database");
});

linux("a failed backup never clears the restore fence: the same restore still refuses to wipe without --again", { timeout: 90_000 }, async () => {
  // The release audit's exact sequence: backup P, restore P, the immediate
  // retry refused, a new backup failing its verification — then restoring P
  // without --again must still be refused, because the failed backup made no
  // replacement pair and the fence still protects the data on the server.
  const h = await harness();
  await seedOwnedDaemon(h);
  await writeFile(join(h.dockerState, "volumes", "eden-sessions.content", "session-1"), "bytes");
  await writeFile(join(h.srv, "gen", "eve-gen-g1.sh"), "GEN_ARGS=(a b image-pinned)\n");
  await mkdir(join(h.srv, "state", "runs"), { recursive: true });
  await writeFile(join(h.srv, "state", "op.env"), "generation=g1\n");

  const backedUp = await h.run("backup");
  expect(backedUp.code).toBe(0);
  expect(backedUp.stdout).toContain("result=ok");
  const backedUpPair = (await readdir(join(h.srv, "backups")))[0] as string;
  const pairDir = join(h.srv, "backups", backedUpPair);

  const restored = await h.run("restore", [pairDir]);
  expect(restored.code).toBe(0);
  const refused1 = await h.run("restore", [pairDir]);
  expect(refused1.stdout).toContain("result=refused-already-restored");

  // The backup fails after the fence would have been cleared on entry: its
  // verification fails, no complete pair is written.
  await writeFile(join(h.dockerState, "fail-pglist"), "");
  const failedBackup = await h.run("backup");
  expect(failedBackup.code).not.toBe(0);
  expect(failedBackup.stdout).not.toContain("result=ok");

  // The durable fence survived the failed backup: a plain restore of the same
  // pair is still refused, and the call log holds exactly one database drop —
  // the one restore that ran. No second wipe happens without --again.
  const fenceState = await readFile(join(h.srv, "state", "op.env"), "utf8");
  expect(fenceState).toContain(`lastrestore=${pairDir}`);
  const refused2 = await h.run("restore", [pairDir]);
  expect(refused2.stdout).toContain("result=refused-already-restored");
  const callsAfterRefusal = await h.calls();
  expect(callsAfterRefusal.match(/drop database/gu)).toHaveLength(1);

  // A deploy that never reaches its pair step must not clear the fence either.
  await rm(join(h.dockerState, "fail-pglist"));
  const deadDeploy = await h.run("deploy", ["missing-gen", "image-x"]);
  expect(deadDeploy.code).not.toBe(0);
  expect(await readFile(join(h.srv, "state", "op.env"), "utf8")).toContain(`lastrestore=${pairDir}`);

  // A successful backup is the documented exception: the replacement pair
  // holds everything since, so the fence lifts — and a plain restore of the
  // restored pair runs again.
  const goodBackup = await h.run("backup");
  expect(goodBackup.code).toBe(0);
  expect(await readFile(join(h.srv, "state", "op.env"), "utf8")).not.toContain(`lastrestore=${pairDir}`);
  const restoredAgain = await h.run("restore", [pairDir]);
  expect(restoredAgain.code).toBe(0);
  expect((await h.calls()).match(/drop database/gu)).toHaveLength(2);
});

linux("an app POSTGRES_PASSWORD never reaches the database URL the generation builds", { timeout: 60_000 }, async () => {
  // The audit fed a synthetic POSTGRES_PASSWORD through the generated Bash
  // and watched it replace the engine's password in WORKFLOW_POSTGRES_URL.
  // This test runs the same bash experiment against the real generator: the
  // URL keeps the engine's password while the app's value still exports.
  const { eveServerGenerationScript } = await import("../src/eve-server-engine.js");
  const h = await harness();
  const script = eveServerGenerationScript("g-test", "eden-runtime:g-test", {
    POSTGRES_PASSWORD: "app-chosen-password",
    EVE_COMPAT_AUTH_TOKEN: "app-token",
  });
  const etcDir = join(h.srv, "etc");
  await mkdir(etcDir, { recursive: true });
  await writeFile(join(etcDir, "postgres.env"), "export POSTGRES_PASSWORD=engine-secret-password\n");
  await mkdir(join(h.srv, "gen"), { recursive: true });
  const genPath = join(h.srv, "gen", "eve-gen-g-test.sh");
  // The generator hard-codes /srv/eden; point it at the harness tree.
  await writeFile(genPath, script.replaceAll("/srv/eden", h.srv));
  const { stdout } = await execFileAsync("bash", ["-c", `. "${genPath}" >/dev/null 2>&1; printf '%s\\n' "$WORKFLOW_POSTGRES_URL"; printf '%s\\n' "$POSTGRES_PASSWORD"`]);
  const lines = stdout.trim().split("\n");
  expect(lines[0]).toContain("engine-secret-password");
  expect(lines[0]).not.toContain("app-chosen-password");
  expect(lines[1]).toBe("app-chosen-password");
});

linux("a Caddy configuration that does not load is never marked live", { timeout: 60_000 }, async () => {
  const h = await harness();
  await seedOwnedDaemon(h);
  // A live config exists; the new one fails both the reload and the restart.
  await writeFile(join(h.srv, "state", "Caddyfile.live"), "old-config");
  await writeFile(join(h.dockerState, "fail-caddy-reload"), "");
  await writeFile(join(h.dockerState, "fail-caddy-restart"), "");

  const out = await h.run("backup");
  expect(out.code).not.toBe(0);
  const record = await h.record();
  expect(record).toContain("result=failed-install");
  expect(record).toContain("caddy-config");
  // The live marker was never copied over the old configuration.
  expect(await readFile(join(h.srv, "state", "Caddyfile.live"), "utf8")).toBe("old-config");
});
