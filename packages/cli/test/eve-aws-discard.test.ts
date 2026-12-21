import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";

import { discardAwsRuntimeImage, parsePushedImageDigest } from "../src/eve-aws-build.js";
import type { DockerEngine } from "../src/eve-docker-engine.js";

const generationId = "11111111-1111-4111-8111-111111111111";
const imageId = `sha256:${"c".repeat(64)}`;
const pushedDigest = `sha256:${"d".repeat(64)}` as const;
const repository = "000000000000.dkr.ecr.us-east-1.amazonaws.com/eden-fixture";
const reference = `${repository}:aws-${generationId}`;
const roots: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

interface FixtureState {
  present: boolean;
  tags: string[];
  digests: string[];
  consumers: number;
  refuseRemoval: boolean;
  // The OrbStack store deletes an image when its last tag goes even with digest references left; the classic store
  // keeps it until every reference is gone. The discard has to be right against both.
  deleteWithLastTag: boolean;
}

const baseState = (): FixtureState => ({
  present: true, tags: [reference], digests: [`${repository}@${pushedDigest}`],
  consumers: 0, refuseRemoval: false, deleteWithLastTag: false,
});

// A fake Docker CLI on PATH modeling the daemon's reference semantics over a state file the test controls: tagging
// and pushing add references, `image rm` of the last tag deletes the image only under the deleteWithLastTag model,
// removal by image id removes the image outright, and the removal can be told to fail the way the daemon answers a
// container that still uses the image. Inspect never goes through the CLI — the discard reads through the engine.
async function fakeDocker(state: Partial<FixtureState> = {}) {
  const root = await mkdtemp(join(tmpdir(), "eden-aws-discard-"));
  roots.push(root);
  const bin = join(root, "bin");
  await mkdir(bin);
  const log = join(root, "docker-log.jsonl");
  const statePath = join(root, "state.json");
  await writeFile(statePath, JSON.stringify({ ...baseState(), ...state }));
  await writeFile(join(bin, "docker"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] !== "--host" || !args[1].startsWith("unix:///")) {
  process.stderr.write("the discard did not pin the engine host\\n");
  process.exit(1);
}
const command = args.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(command) + "\\n");
const statePath = ${JSON.stringify(statePath)};
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
const save = () => fs.writeFileSync(statePath, JSON.stringify(state));
if (command[0] === "image" && command[1] === "rm") {
  const target = command[command.length - 1];
  if (state.refuseRemoval) {
    process.stderr.write("Error response from daemon: conflict: unable to remove repository reference: the image is being used by a running container\\n");
    process.exit(1);
  }
  if (!state.present) {
    process.stderr.write("Error: No such image: " + target + "\\n");
    process.exit(1);
  }
  if (state.tags.includes(target)) {
    state.tags = state.tags.filter((tag) => tag !== target);
    if (state.tags.length === 0 && (state.deleteWithLastTag || state.digests.length === 0)) state.present = false;
  } else if (target === ${JSON.stringify(imageId)}) {
    if (state.tags.length !== 0 || state.consumers !== 0) {
      process.stderr.write("Error response from daemon: conflict: unable to delete " + target + ": the image has references or consumers\\n");
      process.exit(1);
    }
    state.present = false;
  } else {
    process.stderr.write("Error: No such image: " + target + "\\n");
    process.exit(1);
  }
  save();
  process.exit(0);
}
if (command[0] === "container" && command[1] === "ls") {
  process.stdout.write("abcdef0123456789\\n".repeat(state.consumers));
  process.exit(0);
}
process.stderr.write("unexpected docker invocation: " + command.join(" ") + "\\n");
process.exit(1);
`, { mode: 0o700 });
  await chmod(join(bin, "docker"), 0o700);
  vi.stubEnv("PATH", `${bin}:/usr/bin:/bin`);
  return { root, log, statePath };
}

const invocations = async (log: string) =>
  (await readFile(log, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);

// The engine half of the fixture reads the same state file the fake CLI mutates, answers absence the way the real
// engine does, and can be told to fail the way an engine that cannot prove either presence or absence does.
function engine(statePath: string, options: { indeterminate?: boolean } = {}): DockerEngine {
  return {
    id: "fixture-engine", socket: "unix:///fixture.sock",
    assertPinned: async () => {},
    read: async () => { throw new Error("unexpected read"); },
    mutate: async () => { throw new Error("unexpected mutate"); },
    inspect: async (kind: unknown, identifier: unknown) => {
      if (options.indeterminate) throw new Error("daemon did not answer");
      if (kind !== "image" || identifier !== imageId) throw new Error("unexpected inspect");
      const state = JSON.parse(await readFile(statePath, "utf8")) as FixtureState;
      if (!state.present) return undefined;
      return [imageId, { "eden.eve.generation": generationId }, state.tags, state.digests] as never;
    },
  } as unknown as DockerEngine;
}

const discard = (root: string, statePath: string, digest: `sha256:${string}` | undefined | null = pushedDigest, ref: string | undefined = reference) =>
  discardAwsRuntimeImage(
    engine(statePath), root, imageId, generationId, ref, digest === null ? undefined : digest,
    async () => { throw new Error("the scoped discard is not for a pushed image"); },
  );

test("an image whose only references are Eden's goes away: the release reference first, the digest remnant with the image", async () => {
  const fake = await fakeDocker();
  await discard(fake.root, fake.statePath);
  expect(await invocations(fake.log)).toEqual([
    ["image", "rm", "--no-prune", reference],
    ["container", "ls", "--all", "--no-trunc", "--filter", `ancestor=${imageId}`, "--format", "{{.ID}}"],
    ["image", "rm", "--no-prune", imageId],
  ]);
  const state = JSON.parse(await readFile(fake.statePath, "utf8")) as FixtureState;
  expect(state.present).toBe(false);
});

test("an engine that deletes the image with its last tag answers success from the reference removal alone", async () => {
  const fake = await fakeDocker({ deleteWithLastTag: true, digests: [] });
  await discard(fake.root, fake.statePath);
  expect(await invocations(fake.log)).toEqual([["image", "rm", "--no-prune", reference]]);
});

test("an image already absent is a successful discard that touches nothing", async () => {
  const fake = await fakeDocker({ present: false });
  await discard(fake.root, fake.statePath);
  await expect(readFile(fake.log, "utf8")).rejects.toThrow();
});

test("a foreign tag keeps the image alive: the discard refuses and names the image, and the foreign reference is never touched", async () => {
  const foreign = "docker.io/library/ubuntu:latest";
  const fake = await fakeDocker({ tags: [reference, foreign] });
  const outcome = discard(fake.root, fake.statePath);
  await expect(outcome).rejects.toMatchObject({
    code: "CLEANUP_UNVERIFIED",
    message: "Cleanup of the disposable AWS candidate image or probe could not be proved.",
    remediation: expect.stringContaining(imageId),
  });
  expect(await invocations(fake.log)).toEqual([["image", "rm", "--no-prune", reference]]);
  const state = JSON.parse(await readFile(fake.statePath, "utf8")) as FixtureState;
  expect(state.present).toBe(true);
  expect(state.tags).toEqual([foreign]);
});

test("a digest reference the push never recorded keeps the image alive: the discard refuses", async () => {
  const fake = await fakeDocker({ digests: [`docker.io/library/ubuntu@${pushedDigest}`] });
  await expect(discard(fake.root, fake.statePath)).rejects.toMatchObject({ code: "CLEANUP_UNVERIFIED" });
  const state = JSON.parse(await readFile(fake.statePath, "utf8")) as FixtureState;
  expect(state.present).toBe(true);
});

test("a digest remnant without a recorded push digest is foreign to the discard and keeps the image alive", async () => {
  const fake = await fakeDocker();
  await expect(discard(fake.root, fake.statePath, null)).rejects.toMatchObject({ code: "CLEANUP_UNVERIFIED" });
  const state = JSON.parse(await readFile(fake.statePath, "utf8")) as FixtureState;
  expect(state.present).toBe(true);
});

test("an image that no longer carries its generation label is never touched", async () => {
  const fake = await fakeDocker();
  const state = JSON.parse(await readFile(fake.statePath, "utf8")) as FixtureState;
  await writeFile(fake.statePath, JSON.stringify({ ...state, tags: [reference] }));
  const outcome = discardAwsRuntimeImage(
    {
      ...engine(fake.statePath),
      inspect: async () => [imageId, { "eden.eve.generation": "22222222-2222-4222-8222-222222222222" }, [reference], []] as never,
    } as unknown as DockerEngine,
    fake.root, imageId, generationId, reference, pushedDigest, async () => { throw new Error("unused"); },
  );
  await expect(outcome).rejects.toMatchObject({ code: "CLEANUP_UNVERIFIED" });
  await expect(readFile(fake.log, "utf8")).rejects.toThrow();
});

test("an engine that cannot prove presence or absence is never read as absence", async () => {
  const fake = await fakeDocker();
  const outcome = discardAwsRuntimeImage(
    engine(fake.statePath, { indeterminate: true }), fake.root, imageId, generationId, reference, pushedDigest,
    async () => { throw new Error("unused"); },
  );
  await expect(outcome).rejects.toMatchObject({ code: "CLEANUP_UNVERIFIED" });
  const state = JSON.parse(await readFile(fake.statePath, "utf8")) as FixtureState;
  expect(state.present).toBe(true);
});

test("a reference removal the daemon refuses is a cleanup failure that never echoes the daemon's text", async () => {
  const fake = await fakeDocker({ refuseRemoval: true });
  const outcome = discard(fake.root, fake.statePath);
  await expect(outcome).rejects.toMatchObject({
    code: "CLEANUP_UNVERIFIED",
    remediation: expect.stringContaining(imageId),
  });
  await expect(outcome).rejects.not.toThrow("conflict");
  await expect(outcome).rejects.not.toThrow("running container");
});

test("a container still using the image keeps it: the discard refuses after the reference removal", async () => {
  const fake = await fakeDocker({ consumers: 1 });
  await expect(discard(fake.root, fake.statePath)).rejects.toMatchObject({ code: "CLEANUP_UNVERIFIED" });
  const calls = await invocations(fake.log);
  expect(calls.some((call) => call[0] === "image" && call[1] === "rm" && call[call.length - 1] === imageId)).toBe(false);
  const state = JSON.parse(await readFile(fake.statePath, "utf8")) as FixtureState;
  expect(state.present).toBe(true);
});

test("a deploy that never reached the push runs the plain scoped discard and no reference removal", async () => {
  const fake = await fakeDocker();
  let scoped = 0;
  await discardAwsRuntimeImage(
    engine(fake.statePath), fake.root, imageId, generationId, undefined, undefined,
    async () => { scoped += 1; },
  );
  expect(scoped).toBe(1);
  await expect(readFile(fake.log, "utf8")).rejects.toThrow();
});

test("the push digest is read from the daemon's publication line, never from progress noise", async () => {
  const tag = `aws-${generationId}`;
  expect(parsePushedImageDigest(
    `The push refers to repository [${repository}]\n5f70bf18a086: Pushed\n${tag}: digest: ${pushedDigest} size: 1573\n`,
  )).toBe(pushedDigest);
});

test("a push output without exactly one digest line records no digest", async () => {
  expect(parsePushedImageDigest("The push refers to repository [x]\n5f70bf18a086: Pushed\n")).toBeUndefined();
  expect(parsePushedImageDigest(
    `a: digest: ${pushedDigest} size: 1\nb: digest: sha256:${"e".repeat(64)} size: 2\n`,
  )).toBeUndefined();
});
