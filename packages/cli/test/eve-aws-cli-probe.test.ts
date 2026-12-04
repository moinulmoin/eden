import { beforeEach, expect, test, vi } from "vitest";

import { canary, evidence, fakeProvider, fixture, imageId, invoke, jsonOutcome, prepareAwsRuntime, unexpected } from "./fixtures/aws-cli.js";

let failImageCleanup: boolean;
let bootResult: "healthy" | "unhealthy" | "throws";

vi.mock("../src/eve-docker-postgres.js", async (original) => {
  const actual = await original<typeof import("../src/eve-docker-postgres.js")>();
  return {
    ...actual,
    withEveDockerPostgresProbe: async (_host: unknown, _root: unknown, _evidence: unknown,
      run: (probe: { network: string; postgresUrl: string }) => Promise<unknown>) => {
      return run({ network: "fixture", postgresUrl: "postgres://fixture" }).finally(() => {
        throw new actual.EveDockerPostgresError("CLEANUP_UNVERIFIED",
          "The recorded probe sidecar was not removed.", "Inspect only the exact recorded probe sidecar.");
      });
    },
  };
});

vi.mock("../src/eve-runtime-image.js", async (original) => ({
  ...(await original<typeof import("../src/eve-runtime-image.js")>()),
  buildEveRuntimeImage: async () => {
    if (bootResult === "throws") throw new Error(canary);
    return {
      deployable: bootResult === "healthy", candidateImageId: imageId,
      returnCode: bootResult === "healthy" ? "EVE_PACKAGE_READY" : "EVE_HEALTH_FAILED", checks: [],
      cleanup: { ...evidence.cleanup, imageRetained: true }, runtime: { healthVerified: bootResult === "healthy" },
      image: { imageId, platform: "linux/amd64", imageDigest: imageId, imageReference: imageId },
    };
  },
  discardEveRuntimeImage: async () => !failImageCleanup,
}));

beforeEach(async () => {
  bootResult = "healthy";
  failImageCleanup = false;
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

test.each([true, false].flatMap((cleanupFails) => (["JSON", "text"] as const).map((format) => [cleanupFails, format] as const)))(
  "keeps failed boot primary through failed probe cleanup and image cleanup: %s, %s", async (cleanupFails, format) => {
    bootResult = "unhealthy";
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
    const message = "The Linux/amd64 image did not prove an exact, healthy Eve boot against disposable Postgres.";
    const remediation = "Check local Docker access and Eve startup without real env-file values, then rerun preflight.";
    if (format === "JSON") {
      const outcome = await jsonOutcome(argv, provider);
      expect(outcome.code).toBe(1);
      expect(outcome.result).toMatchObject({ ok: false, error: {
        code: "EVE_BUILD_FAILED", message, remediation,
        diagnostics: [
          { code: "CLEANUP_UNVERIFIED", message: "The recorded probe sidecar was not removed. Inspect only the exact recorded probe sidecar." },
          ...(cleanupFails ? [{ code: "CLEANUP_UNVERIFIED", message: expect.stringContaining(imageId) }] : []),
        ],
      } });
    } else {
      const outcome = await invoke(argv, provider);
      expect(outcome.code).toBe(1);
      expect(outcome.stdout).toEqual([]);
      const stderr = outcome.stderr.join("");
      expect(stderr).toContain(message);
      expect(stderr).toContain(remediation);
      expect(stderr.indexOf(message)).toBeLessThan(stderr.indexOf("The recorded probe sidecar was not removed."));
      expect(stderr).toContain("Inspect only the exact recorded probe sidecar.");
      if (cleanupFails) expect(stderr.indexOf("Inspect only the exact recorded probe sidecar.")).toBeLessThan(stderr.indexOf(imageId));
      expect(stderr).not.toContain(canary);
    }
  },
);

test.each(["JSON", "text"] as const)("keeps a thrown boot failure primary without echoing raw values in %s", async (format) => {
  bootResult = "throws";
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
      code: "EVE_AWS_ACCESS_FAILED", message: "The pinned local runtime build could not complete safely.",
      diagnostics: [{ code: "CLEANUP_UNVERIFIED", message: expect.stringContaining("Inspect only the exact recorded probe sidecar.") }],
    } });
  } else {
    const outcome = await invoke(argv, provider);
    expect(outcome.code).toBe(1);
    expect(outcome.stdout).toEqual([]);
    const stderr = outcome.stderr.join("");
    expect(stderr).toContain("The pinned local runtime build could not complete safely.");
    expect(stderr).toContain("Inspect only the exact recorded probe sidecar.");
    expect(stderr).not.toContain(canary);
  }
});
