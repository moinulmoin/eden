import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";

import { pushAwsImage } from "../src/eve-aws-build.js";
import type { DockerEngine } from "../src/eve-docker-engine.js";

const imageId = `sha256:${"c".repeat(64)}`;
const reference = "000000000000.dkr.ecr.us-east-1.amazonaws.com/eden-fixture:aws-11111111-1111-4111-8111-111111111111";
const roots: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

// A fake Docker CLI on PATH that models the daemon's reference semantics: the image exists once tagged, `push`
// records the reference, and `image rm <reference>` removes the tag and with it the image, which was its only
// reference. It can be told to refuse the removal, which is the daemon's answer when a container still uses the image.
async function fakeDocker(options: { refuseRemoval?: boolean; failPush?: boolean } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-aws-push-")));
  roots.push(root);
  const bin = join(root, "bin");
  await mkdir(bin);
  const log = join(root, "docker-log.jsonl");
  await writeFile(join(bin, "docker"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] !== "--host" || !args[1].startsWith("unix:///")) {
  process.stderr.write("the push did not pin the engine host\\n");
  process.exit(1);
}
const command = args.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(command) + "\\n");
if (command[0] === "image" && command[1] === "tag") process.exit(0);
if (command[0] === "push") process.exit(${JSON.stringify(options.failPush ?? false)} ? 1 : 0);
if (command[0] === "image" && command[1] === "rm") {
  if (${JSON.stringify(options.refuseRemoval ?? false)}) {
    process.stderr.write("conflict: unable to remove repository reference \\"fixture\\": the image is being used by a running container\\n");
    process.exit(1);
  }
  process.exit(0);
}
process.stderr.write("unexpected docker invocation\\n");
process.exit(1);
`, { mode: 0o700 });
  await chmod(join(bin, "docker"), 0o700);
  vi.stubEnv("PATH", `${bin}:/usr/bin:/bin`);
  return { root, log };
}

const invocations = async (log: string) =>
  (await readFile(log, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);

function engine(imagePresent: () => boolean): DockerEngine {
  return {
    id: "fixture-engine", socket: "unix:///fixture.sock",
    assertPinned: async () => {},
    read: async () => { throw new Error("unexpected read"); },
    mutate: async () => { throw new Error("unexpected mutate"); },
    // After the removal the image is gone, which the daemon answers with a failure the caller treats as absence.
    inspect: async (_kind: unknown, _id: unknown, fields: unknown) => {
      if (!imagePresent()) throw new Error("No such image");
      return [imageId, [reference], [], fields] as never;
    },
  } as unknown as DockerEngine;
}

test("a landed push removes the local release reference so the scoped discard finds the image unreferenced", async () => {
  const fake = await fakeDocker();
  await pushAwsImage(engine(() => false), fake.root, imageId, reference, { DOCKER_CONFIG: "/tmp/fixture-config" });
  expect(await invocations(fake.log)).toEqual([
    ["image", "tag", imageId, reference], ["push", reference], ["image", "rm", reference],
  ]);
});

test("a push that fails still removes the local release reference", async () => {
  const fake = await fakeDocker({ failPush: true });
  await expect(pushAwsImage(engine(() => false), fake.root, imageId, reference, {})).rejects.toThrow();
  expect((await invocations(fake.log)).map(([command]) => command)).toEqual(["image", "push", "image"]);
});

test("a reference the daemon refuses to remove is a cleanup failure that names the image, never a silent leftover", async () => {
  const fake = await fakeDocker({ refuseRemoval: true });
  const outcome = pushAwsImage(engine(() => true), fake.root, imageId, reference, {});
  await expect(outcome).rejects.toMatchObject({
    code: "CLEANUP_UNVERIFIED",
    message: "Cleanup of the disposable AWS candidate image or probe could not be proved.",
    remediation: expect.stringContaining(imageId),
  });
  await expect(outcome).rejects.not.toThrow("conflict");
});
