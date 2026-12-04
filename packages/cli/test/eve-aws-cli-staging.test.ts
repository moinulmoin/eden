import { readFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { EveCliError } from "../src/eve.js";
import { canary, evidence, fakeProvider, fixture, imageId, invoke, jsonOutcome, prepareAwsRuntime, unexpected } from "./fixtures/aws-cli.js";

let stagingPath: string | undefined;
let failInitialIdentity: boolean;
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    async lstat(...args: Parameters<typeof fs.lstat>) {
      const [path] = args;
      if (typeof path === "string" && basename(path).startsWith("eden-aws-image-") && stagingPath === undefined) {
        stagingPath = path;
        await fs.writeFile(join(path, "unproved"), "leave this file intact");
        if (failInitialIdentity) throw Object.assign(new Error(canary), { code: "EACCES" });
      }
      return fs.lstat(...args);
    },
  };
});

vi.mock("../src/eve-docker-postgres.js", async (original) => ({
  ...(await original<typeof import("../src/eve-docker-postgres.js")>()),
  withEveDockerPostgresProbe: async (_host: unknown, _root: unknown, _evidence: unknown,
    run: (probe: { network: string; postgresUrl: string }) => Promise<unknown>) =>
    run({ network: "fixture", postgresUrl: "postgres://fixture" }),
}));

vi.mock("../src/eve-runtime-image.js", async (original) => ({
  ...(await original<typeof import("../src/eve-runtime-image.js")>()),
  buildEveRuntimeImage: async () => ({
    deployable: true, candidateImageId: imageId, returnCode: "EVE_PACKAGE_READY", checks: [],
    cleanup: { ...evidence.cleanup, imageRetained: true }, runtime: { healthVerified: true },
    image: { imageId, platform: "linux/amd64", imageDigest: imageId, imageReference: imageId },
  }),
  discardEveRuntimeImage: async () => true,
}));

beforeEach(async () => {
  stagingPath = undefined;
  failInitialIdentity = true;
  const actual = await vi.importActual<typeof import("../src/eve-aws-build.js")>("../src/eve-aws-build.js");
  vi.mocked(prepareAwsRuntime).mockImplementation(actual.prepareAwsRuntime);
});

afterEach(async () => {
  if (stagingPath !== undefined) await rm(stagingPath, { force: true, recursive: true });
});

function stagingProvider(assertPinned = async () => {}) {
  return fakeProvider({
    async checkAccess() {
      return { checks: [], warnings: [], scope: {
        engine: { id: "fixture-engine", socket: "unix:///fixture.sock", assertPinned,
          read: unexpected, mutate: unexpected, inspect: unexpected },
        api: { assertScope: unexpected, read: unexpected, write: unexpected },
      } };
    },
  });
}

test("reports the exact staging path without removing it when its initial identity cannot be proved", async () => {
  const { settings } = await fixture();
  const outcome = await jsonOutcome(["deploy", ...Object.values(settings)], stagingProvider());
  expect(stagingPath, outcome.serialized).toBeDefined();
  expect(outcome.code).toBe(1);
  expect(outcome.result).toMatchObject({ ok: false, error: {
    code: "CLEANUP_UNVERIFIED", remediation: expect.stringContaining(stagingPath!),
  } });
  expect(await readFile(join(stagingPath!, "unproved"), "utf8")).toBe("leave this file intact");
});

test.each(["JSON", "text"] as const)("keeps the staging failure and reports failed cleanup in %s", async (format) => {
  failInitialIdentity = false;
  const { settings } = await fixture();
  const provider = stagingProvider(async () => {
    if (stagingPath !== undefined) throw new EveCliError({ code: "EVE_DOCKER_ENGINE_MISMATCH", message: canary });
  });
  const argv = ["deploy", ...Object.values(settings)];
  if (format === "JSON") {
    const outcome = await jsonOutcome(argv, provider);
    expect(outcome.code).toBe(1);
    expect(stagingPath, outcome.serialized).toBeDefined();
    expect(outcome.result).toMatchObject({ ok: false, error: {
      code: "EVE_AWS_ACCESS_FAILED", message: "The selected local Docker engine could not be proved.",
      diagnostics: [{ code: "CLEANUP_UNVERIFIED", message: expect.stringContaining(stagingPath!) }],
    } });
  } else {
    const outcome = await invoke(argv, provider);
    expect(outcome.code).toBe(1);
    expect(outcome.stdout).toEqual([]);
    const stderr = outcome.stderr.join("");
    expect(stagingPath, stderr).toBeDefined();
    expect(stderr).toMatch(/EVE_AWS_ACCESS_FAILED: The selected local Docker engine could not be proved\.[\s\S]*CLEANUP_UNVERIFIED:/u);
    expect(stderr).toContain(stagingPath!);
    expect(stderr).not.toContain(canary);
  }
  expect(await readFile(join(stagingPath!, "unproved"), "utf8")).toBe("leave this file intact");
});
