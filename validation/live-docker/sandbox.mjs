/* global process */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { marker, withRetry } from "./engine.mjs";

export const postgresImage = "postgres:16";
export const providerLabels = {
  "dev.eden.manager": "eden",
  "dev.eden.schema": "1",
  "dev.eden.provider": "docker",
  "dev.eden.environment": "preview",
};
export const scope = (name) => Object.entries({ ...providerLabels, "dev.eden.name": name })
  .map(([key, value]) => `label=${key}=${value}`);
export const conversationMount = "/workspace/.eve/sandbox-cache/just-bash/sessions";

export async function startSandbox(engine, name, password, env) {
  const { docker } = engine;
  const own = `${marker}=${name}`;
  const pgNetwork = await docker(["network", "create", "--label", own, `${name}-postgres`]);
  const peerNetwork = await docker(["network", "create", "--label", own, `${name}-peer`]);
  const foreignVolume = await docker(["volume", "create", "--label", own, `${name}-foreign-sessions`]);
  const foreign = await docker(["run", "--pull=never", "-d", "--name", `${name}-foreign`,
    "--label", own, "--network", peerNetwork, "--mount", `type=volume,src=${foreignVolume},dst=/var/lib/postgresql/data`,
    "--entrypoint", "sleep", postgresImage, "infinity"]);
  const sentinel = randomUUID();
  await docker(["exec", "--user", "0", foreign, "sh", "-c",
    'printf "%s" "$1" > /var/lib/postgresql/data/harness-foreign', "sh", sentinel]);

  const desktop = process.platform === "darwin";
  const bind = desktop ? "127.0.0.1" : (await engine.inspect("network", "bridge")).IPAM.Config
    .find((range) => /^\d+\.\d+\.\d+\.\d+$/u.test(range.Gateway ?? ""))?.Gateway;
  assert(bind, "Could not resolve the native Docker bridge gateway for Postgres.");
  const host = desktop ? "host.docker.internal" : bind;
  const postgres = await docker(["run", "--pull=never", "-d", "--name", `${name}-postgres`,
    "--label", own, "--network", pgNetwork, "--publish", `${bind}::5432`,
    "--tmpfs", "/var/lib/postgresql/data", "--env", "POSTGRES_PASSWORD", postgresImage],
  { env: { ...env, POSTGRES_PASSWORD: password } });
  const address = await docker(["port", postgres, "5432/tcp"]);
  const port = address.split(":").at(-1);
  assert(/^\d+$/u.test(port), "Docker did not publish a usable Postgres port.");
  await withRetry(async () => {
    await docker(["exec", foreign, "pg_isready", "-h", host, "-p", port, "-U", "postgres"], { timeout: 5_000 });
  });
  return { foreign, foreignVolume, sentinel, postgres, postgresUrl: `postgres://postgres:${password}@${host}:${port}/postgres` };
}

export async function assertForeignSurvives(engine, { foreign, foreignVolume, sentinel }, name) {
  const container = await engine.inspect("container", foreign);
  assert(container.Id === foreign && container.State.Running && container.Config.Labels[marker] === name,
    "The foreign container did not survive unchanged.");
  const volume = await engine.inspect("volume", foreignVolume);
  assert(volume.Name === foreignVolume && volume.Labels[marker] === name &&
    container.Mounts.some((mount) => mount.Type === "volume" && mount.Name === foreignVolume),
  "The foreign volume did not survive unchanged.");
  const actual = await engine.docker(["exec", foreign, "cat", "/var/lib/postgresql/data/harness-foreign"]);
  assert.equal(actual === sentinel, true, "The foreign volume lost its sentinel.");
}

export async function removeScoped(engine, filters) {
  const expected = filters.map((filter) => filter.slice("label=".length).split("="));
  let clean = true;
  for (const kind of ["container", "network", "volume"]) {
    try {
      for (const id of await engine.list(kind, filters)) {
        try {
          const item = await engine.inspect(kind, id);
          const labels = item.Config?.Labels ?? item.Labels;
          if (!expected.every(([key, value]) => labels?.[key] === value)) {
            clean = false;
            continue;
          }
          await engine.docker([kind, "rm", ...(kind === "container" ? ["--force", "--volumes"] : []), id]);
        } catch {
          clean = false;
        }
      }
      if ((await engine.list(kind, filters)).size !== 0) clean = false;
    } catch {
      clean = false;
    }
  }
  assert(clean, "Could not verify removal of the harness-scoped Docker objects.");
}
