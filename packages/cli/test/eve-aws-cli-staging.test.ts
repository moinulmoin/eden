import { readFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { expect, test, vi } from "vitest";

import { canary, evidence, fakeProvider, fixture, imageId, jsonOutcome, prepareAwsRuntime, unexpected } from "./fixtures/aws-cli.js";

let stagingPath: string | undefined;
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    async lstat(...args: Parameters<typeof fs.lstat>) {
      const [path] = args;
      if (typeof path === "string" && basename(path).startsWith("eden-aws-image-") && stagingPath === undefined) {
        stagingPath = path;
        await fs.writeFile(join(path, "unproved"), "leave this file intact");
        throw Object.assign(new Error(canary), { code: "EACCES" });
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

test("reports the exact staging path without removing it when its initial identity cannot be proved", async () => {
  const actual = await vi.importActual<typeof import("../src/eve-aws-build.js")>("../src/eve-aws-build.js");
  vi.mocked(prepareAwsRuntime).mockImplementation(actual.prepareAwsRuntime);
  const { settings } = await fixture();
  const provider = fakeProvider({
    async checkAccess() {
      return { checks: [], warnings: [], scope: {
        engine: { id: "fixture-engine", socket: "unix:///fixture.sock", assertPinned: async () => {},
          read: unexpected, mutate: unexpected, inspect: unexpected },
        api: { assertScope: unexpected, read: unexpected, write: unexpected },
      } };
    },
  });
  try {
    const outcome = await jsonOutcome(["deploy", ...Object.values(settings)], provider);
    expect(stagingPath, outcome.serialized).toBeDefined();
    expect(outcome.code).toBe(1);
    expect(outcome.result).toMatchObject({ ok: false, error: {
      code: "CLEANUP_UNVERIFIED", remediation: expect.stringContaining(stagingPath!),
    } });
    expect(await readFile(join(stagingPath!, "unproved"), "utf8")).toBe("leave this file intact");
  } finally {
    if (stagingPath !== undefined) await rm(stagingPath, { force: true, recursive: true });
  }
});
