import { beforeEach, expect, test, vi } from "vitest";

import { evidence, fakeProvider, fixture, imageId, invoke, jsonOutcome, prepareAwsRuntime, unexpected } from "./fixtures/aws-cli.js";

let failImageCleanup: boolean;

vi.mock("../src/eve-docker-postgres.js", async (original) => {
  const actual = await original<typeof import("../src/eve-docker-postgres.js")>();
  return {
    ...actual,
    withEveDockerPostgresProbe: async (_host: unknown, _root: unknown, _evidence: unknown,
      run: (probe: { network: string; postgresUrl: string }) => Promise<unknown>) => {
      await run({ network: "fixture", postgresUrl: "postgres://fixture" });
      throw new actual.EveDockerPostgresError("CLEANUP_UNVERIFIED",
        "The recorded probe sidecar was not removed.", "Inspect only the exact recorded probe sidecar.");
    },
  };
});

vi.mock("../src/eve-runtime-image.js", async (original) => ({
  ...(await original<typeof import("../src/eve-runtime-image.js")>()),
  buildEveRuntimeImage: async () => ({
    deployable: true, candidateImageId: imageId, returnCode: "EVE_PACKAGE_READY", checks: [],
    cleanup: { ...evidence.cleanup, imageRetained: true }, runtime: { healthVerified: true },
    image: { imageId, platform: "linux/amd64", imageDigest: imageId, imageReference: imageId },
  }),
  discardEveRuntimeImage: async () => !failImageCleanup,
}));

beforeEach(async () => {
  const actual = await vi.importActual<typeof import("../src/eve-aws-build.js")>("../src/eve-aws-build.js");
  vi.mocked(prepareAwsRuntime).mockImplementation(actual.prepareAwsRuntime);
});

test.each([true, false].flatMap((cleanupFails) => (["JSON", "text"] as const).map((format) => [cleanupFails, format] as const)))(
  "preserves probe recovery instructions when image cleanup fails: %s, %s", async (cleanupFails, format) => {
    failImageCleanup = cleanupFails;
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
    const argv = ["deploy", ...Object.values(settings)];
    if (format === "JSON") {
      const outcome = await jsonOutcome(argv, provider);
      expect(outcome.code).toBe(1);
      expect(outcome.result).toMatchObject({ ok: false, error: {
        code: "CLEANUP_UNVERIFIED", message: "The recorded probe sidecar was not removed.",
        remediation: "Inspect only the exact recorded probe sidecar.",
        diagnostics: cleanupFails ? [{ code: "CLEANUP_UNVERIFIED", message: expect.stringContaining(imageId) }] : [],
      } });
    } else {
      const outcome = await invoke(argv, provider);
      expect(outcome.code).toBe(1);
      expect(outcome.stdout).toEqual([]);
      expect(outcome.stderr.join("")).toContain("The recorded probe sidecar was not removed.");
      expect(outcome.stderr.join("")).toContain("Inspect only the exact recorded probe sidecar.");
      if (cleanupFails) expect(outcome.stderr.join("")).toContain(imageId);
    }
  },
);
