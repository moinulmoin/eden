import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { dockerFailure, unproven, type DockerEngine } from "./eve-docker-engine.js";
import type { DockerIntent } from "./eve-docker-state.js";

/** The label every container and template image of a target's sandbox carries; its value is the target instance. */
const OWNER = "dev.eden.sandbox";
/**
 * Only session containers carry this. Docker passes a template's labels on to every container started from it,
 * plain Eve's included, so OWNER alone does not make a session container this target's.
 */
const SESSION = "dev.eden.sandbox.session";
/** One volume name per engine: whoever creates it owns the engine's only DockerSandbox target. */
const CLAIM = "eden-docker-sandbox";
export const DOCKER_SOCKET_MOUNT = "type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock";
export const DOCKER_SANDBOX_RESERVED = /^(?:EVE_DOCKER_PATH|EVE_SANDBOX_IMAGE_TAG|EDEN_SANDBOX_ID|EDEN_ENGINE_ID)$/iu;
const CLI_IMAGE = "docker:29-cli@sha256:cc8dfc3346c62e18fef4a763004e6a4a09edbe23c2796b5a531bc416fea27439";

/** Stands in for Docker during `eve build`, which has no daemon: the template is made later on the target engine. */
export const DOCKER_BUILD_STUB = `#!/bin/sh
case "$1 $2" in "version --format") echo 29.0.0 ;; "image inspect") echo stub ;; *) exit 1 ;; esac
`;

/** What Eve runs as `docker` in the serving image: limits and labels new containers, and leaves others' alone. */
const WRAPPER = `#!/bin/sh
if [ "$1" = run ]; then
  shift
  caps=
  session=
  case " $* " in *" eve.sandbox.role=template-build "*) caps="--cap-add CHOWN --cap-add DAC_OVERRIDE" ;; esac
  case " $* " in *" eve.sandbox.role=session "*) session="--label ${SESSION}=$EDEN_SANDBOX_ID" ;; esac
  exec docker run --label "${OWNER}=$EDEN_SANDBOX_ID" $session --memory 512m --memory-swap 512m --cpus 1 --pids-limit 256 \\
    --cap-drop ALL --security-opt no-new-privileges $caps "$@"
fi
case "$1" in start|stop|rm|container)
  for last; do :; done
  if owner=$(docker container inspect --format '{{index .Config.Labels "${SESSION}"}}|{{index .Config.Labels "eve.sandbox.role"}}|{{index .Config.Labels "${OWNER}"}}' "$last" 2>/dev/null); then
    case "$owner" in
      "$EDEN_SANDBOX_ID|session|"* | *"|template-build|$EDEN_SANDBOX_ID") ;;
      *) echo "Eden: container $last was not made by this target." >&2; exit 1 ;;
    esac
  fi ;;
esac
exec docker "$@"
`;

const writeScript = (path: string, script: string) =>
  `RUN echo ${Buffer.from(script).toString("base64")} | base64 -d > ${path} && chmod 755 ${path}`;

export const dockerBuildStubLine = writeScript("/usr/local/bin/eden-build-docker", DOCKER_BUILD_STUB);
export const dockerCliStage = `FROM --platform=linux/amd64 ${CLI_IMAGE} AS docker-cli`;
export const dockerCliLines = `COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
${writeScript("/usr/local/bin/eden-sandbox-docker", WRAPPER)}
ENV EVE_DOCKER_PATH=/usr/local/bin/eden-sandbox-docker
`;

/** Runs in a throwaway container of the built image: proves the socket, then runs Eve's own template preparation. */
const PREPARE = `
import { execFileSync } from "node:child_process";
import { readFileSync, symlinkSync } from "node:fs";
const engine = execFileSync("docker", ["info", "--format", "{{.ID}}"], { encoding: "utf8" }).trim();
if (engine !== process.env.EDEN_ENGINE_ID) throw new Error("/var/run/docker.sock is Docker engine " + engine + ", not the one Eden uses.");
const manifest = () => readFileSync(".output/.eve/compile/sandbox-prepared-artifacts.json", "utf8");
const built = manifest();
symlinkSync("../.output/.eve/compile", ".eve/compile");
const { prewarmAppSandboxes } = await import(process.cwd() + "/node_modules/eve/dist/src/sandbox/prewarm.js");
await prewarmAppSandboxes({ appRoot: process.cwd(), log: console.error });
if (manifest() !== built) throw new Error("Eve prepared a different sandbox template than its build recorded.");
process.exit(0);
`;

async function templateReferences(snapshotRoot: string): Promise<readonly string[]> {
  const manifest = JSON.parse(await readFile(
    join(snapshotRoot, ".output/.eve/compile/sandbox-prepared-artifacts.json"), "utf8",
  )) as { entries: { artifact: { imageReference: string } }[] };
  return [...new Set(manifest.entries.map((entry) => entry.artifact.imageReference))];
}

type Claim = [labels: Record<string, string> | null];

/** Refuses when another target holds this engine's one DockerSandbox place. Returns whether the claim exists. */
export async function inspectSandboxClaim(engine: DockerEngine, instance: string | undefined): Promise<boolean> {
  const found = await engine.inspect<Claim>("volume", CLAIM, ["Labels"]);
  if (found === undefined) return false;
  const [labels] = found;
  if (instance === undefined || labels?.[OWNER] !== instance) {
    throw dockerFailure("EVE_DOCKER_SANDBOX_IN_USE",
      `This Docker engine already has its one DockerSandbox target: ${labels?.[`${OWNER}.target`] ?? "unknown"} from project ${labels?.[`${OWNER}.project`] ?? "unknown"} (volume ${CLAIM}).`);
  }
  return true;
}

export async function claimSandboxEngine(engine: DockerEngine, intent: DockerIntent, projectRoot: string): Promise<void> {
  if (await inspectSandboxClaim(engine, intent.instance)) return;
  await engine.mutate([
    "volume", "create", "--label", `${OWNER}=${intent.instance}`,
    "--label", `${OWNER}.target=${intent.environment}/${intent.name}`,
    "--label", `${OWNER}.project=${projectRoot}`, CLAIM,
  ]);
  if (!(await inspectSandboxClaim(engine, intent.instance))) unproven("The DockerSandbox claim volume did not exist after create.");
}

const templateFailure = (message: string) => dockerFailure("EVE_DOCKER_SANDBOX_TEMPLATE", message);

/**
 * Makes Eve's sandbox template on the target engine, before anything about the serving version changes. A template
 * is named from its content, so Eve reuses one that is already there, whoever made it.
 */
export async function prepareSandboxTemplate(
  engine: DockerEngine,
  intent: DockerIntent,
  snapshotRoot: string,
  values: Readonly<Record<string, string>>,
): Promise<void> {
  const references = await templateReferences(snapshotRoot);
  const name = `eden-docker-template-${intent.instance}`;
  await removeSandboxContainers(engine, intent.instance, name);
  let failure: string | undefined;
  try {
    failure = await engine.script([
      "run", "--rm", "--name", name, "--label", `${OWNER}=${intent.instance}`, "--network", "none",
      "--memory", "512m", "--memory-swap", "512m", "--mount", DOCKER_SOCKET_MOUNT,
      "--env", `EDEN_SANDBOX_ID=${intent.instance}`, "--env", `EDEN_ENGINE_ID=${engine.id}`,
      ...Object.keys(values).sort().flatMap((key) => ["--env", key]),
      "--entrypoint", "node", intent.imageId, "--input-type=module", "--eval", PREPARE,
    ], values);
  } finally {
    await removeSandboxContainers(engine, intent.instance, name);
  }
  if (failure !== undefined) throw templateFailure(`Eve could not make the sandbox template: ${failure}`);
  for (const reference of references) {
    if ((await engine.inspect("image", reference, ["Id"])) === undefined) {
      throw templateFailure(`Eve reported success, but the sandbox template ${reference} is not on this engine.`);
    }
  }
}

const lines = (text: string) => text === "" ? [] : text.split("\n");

async function removeSandboxContainers(engine: DockerEngine, instance: string, only?: string): Promise<string[]> {
  const removed: string[] = [];
  const ids = await engine.read(["ps", "--all", "--no-trunc", "--quiet", "--filter", `label=${OWNER}=${instance}`]);
  for (const id of lines(ids)) {
    const found = await engine.inspect<[string, Record<string, string> | null]>("container", id, ["Name", "Config.Labels"]);
    if (found === undefined) continue;
    const [name, labels] = [found[0].slice(1), found[1]];
    const role = labels?.["eve.sandbox.role"];
    const ours = (role === "session" && labels?.[SESSION] === instance) || (labels?.[OWNER] === instance &&
      (name === `eden-docker-template-${instance}` || (role === "template-build" && /-build-[a-f0-9]{8}$/u.test(name))));
    if (!ours || (only !== undefined && name !== only)) continue;
    await engine.mutate(["rm", "--force", id]);
    removed.push(name);
  }
  return removed;
}

export interface DockerSandboxRemoval {
  readonly containers: readonly string[];
  readonly templates: readonly string[];
  /** This target's templates that a container Eden did not make still uses. */
  readonly keptTemplates: readonly string[];
}

/** Removes this target's sandbox containers, templates and engine claim, and nothing it cannot prove is its own. */
export async function removeSandbox(engine: DockerEngine, instance: string): Promise<DockerSandboxRemoval> {
  const containers = await removeSandboxContainers(engine, instance);
  const templates: string[] = [];
  const keptTemplates: string[] = [];
  const images = await engine.read(["image", "ls", "--quiet", "--no-trunc", "--filter", `label=${OWNER}=${instance}`]);
  for (const id of new Set(lines(images))) {
    const found = await engine.inspect<[Record<string, string> | null, string[] | null]>("image", id, ["Config.Labels", "RepoTags"]);
    const tags = (found?.[1] ?? []).filter((tag) => tag.startsWith("eve-sandbox-template:"));
    if (found?.[0]?.[OWNER] !== instance || tags.length === 0) continue;
    // This target's own containers are gone, so whatever still uses the image belongs to someone else.
    if (await engine.read(["ps", "--all", "--quiet", "--filter", `ancestor=${id}`]) !== "") {
      keptTemplates.push(...tags);
      continue;
    }
    const failure = await engine.script(["image", "rm", "--no-prune", ...tags]);
    if (failure !== undefined) {
      throw dockerFailure("EVE_DESTROY_ABSENCE_UNPROVEN", `The sandbox template ${tags.join(", ")} could not be removed: ${failure}\nSandbox containers already removed: ${containers.join(", ") || "none"}.`);
    }
    templates.push(...tags);
  }
  if ((await engine.inspect<Claim>("volume", CLAIM, ["Labels"]))?.[0]?.[OWNER] === instance) {
    await engine.mutate(["volume", "rm", CLAIM]);
  }
  return { containers, templates, keptTemplates };
}
