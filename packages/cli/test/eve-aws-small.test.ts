/**
 * The --target aws command layer: what a user or agent sees when the CLI
 * wires the Lightsail slice and the server engine together. Asserted here:
 * the retired Fargate target's refusal before anything is built or created,
 * the region resolution order with never a silent default, the price standing
 * before the first create, the DNS waiting state, destroy requiring
 * --delete-data, backup and restore dispatch, the refusal of a foreign
 * resource on the fixed names, and the one JSON object per run.
 *
 * The Lightsail half runs against the fake Lightsail measured in EDEN-131;
 * the server engine is replaced by a scripted seam that records its input.
 */
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";

import type { AwsApi } from "../src/eve-aws-api.js";
import type { EveLightsailDeps } from "../src/eve-lightsail-lifecycle.js";
import type { EveCliInvocation } from "../src/eve.js";
import {
  CALLER_IPV4, fakeClock, fakeLightsail, fakeSshRunner,
} from "./fixtures/lightsail-fake.js";
import { FAKE_IMAGE_ID } from "./fixtures/server-fake.js";

const injected = vi.hoisted(() => ({
  inputChecks: [] as { id: string; status: string; message: string }[],
  buildCalls: [] as { options: unknown }[],
}));

vi.mock("../src/eve-candidate.js", async (original) => {
  const actual = await original<typeof import("../src/eve-candidate.js")>();
  return {
    ...actual,
    checkEveCandidateInputs: async (request: { envFile?: string }, options: {
      runtimeConfigLoader?: (path: string, cwd: string) => Promise<unknown>;
    }) => ({
      runtimeConfig: request.envFile === undefined || options.runtimeConfigLoader === undefined
        ? undefined
        : await options.runtimeConfigLoader(request.envFile, "/"),
      checks: [...injected.inputChecks],
      warnings: [],
    }),
    buildEveCandidate: async (_request: unknown, options: unknown) => {
      injected.buildCalls.push({ options });
      return {
        packaging: {
          candidate: {
            generationRoot: "/fake/generation",
            snapshotRoot: "/fake/snapshot",
            eveVersion: "1.3.0",
          },
          deployable: true,
        },
        discardPackagingImage: async () => undefined,
        nodeImage: "node:24",
      };
    },
    readCompiledAgent: async () => ({ world: "@workflow/world-postgres" }),
    checkEveWorldPairing: async () => ({ status: "passed" }),
    readInstalledManifest: async () => ({ version: "5.9.0" }),
  };
});

const probeEvidenceSeen = vi.hoisted(() => ({ nonces: [] as string[] }));

vi.mock("../src/eve-docker-postgres.js", async (original) => {
  const actual = await original<typeof import("../src/eve-docker-postgres.js")>();
  return {
    ...actual,
    withEveDockerPostgresProbe: async (
      _socket: unknown, _root: unknown, evidence: { nonce?: string },
      run: (probe: { network: string; postgresUrl: string }) => Promise<unknown>,
    ) => {
      probeEvidenceSeen.nonces.push(typeof evidence?.nonce === "string" ? evidence.nonce : "");
      return run({ network: "fake", postgresUrl: "postgres://fake" });
    },
  };
});

vi.mock("../src/eve-runtime-image.js", async (original) => {
  const actual = await original<typeof import("../src/eve-runtime-image.js")>();
  return {
    ...actual,
    buildEveRuntimeImage: async () => ({
      deployable: true,
      checks: [],
      cleanup: {
        verified: true,
        imageIdentity: "exact",
        bootContainerRemoved: true,
        imageRetained: true,
      },
      image: { imageId: FAKE_IMAGE_ID },
    }),
    discardEveRuntimeImage: async () => true,
    revalidateEveRuntimeCandidate: async () => undefined,
  };
});

vi.mock("../src/eve-packaging.js", async (original) => {
  const actual = await original<typeof import("../src/eve-packaging.js")>();
  return {
    ...actual,
    revalidateEveProjectCandidateInputs: async () => undefined,
    createDockerEveProjectBuilder: () => ({}),
  };
});

vi.mock("../src/eve-docker-engine.js", async (original) => {
  const actual = await original<typeof import("../src/eve-docker-engine.js")>();
  return {
    ...actual,
    selectDockerEngine: async () => ({
      id: "fake-engine",
      socket: "unix:///fake.sock",
      assertPinned: async () => undefined,
      read: async () => "1048576\n",
    }),
  };
});

const { runEveAwsSmallCommand } = await import("../src/eve-aws-small.js");

const roots: string[] = [];
afterEach(async () => {
  injected.inputChecks.length = 0;
  injected.buildCalls.length = 0;
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

interface AwsRunResult {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly remediation: string;
    readonly diagnostics: readonly { code: string; message: string }[];
  } | undefined;
  readonly json: Record<string, unknown> | undefined;
  readonly stdoutLines: string[];
  readonly stderrLines: string[];
}

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-aws-small-")));
  roots.push(root);
  const projectRoot = join(root, "project");
  await mkdir(projectRoot, { recursive: true });
  const envFile = join(root, "agent.env");
  await writeFile(envFile, "EVE_COMPAT_AUTH_TOKEN=unit-test-secret-token\n");
  const clock = fakeClock();
  const aws = fakeLightsail(clock);
  const log: string[] = [];
  const ssh = fakeSshRunner(aws, clock, log);
  const lightsailDeps: EveLightsailDeps = {
    api: aws.api as AwsApi,
    clock,
    ssh,
    discoverCallerIpv4: async () => CALLER_IPV4,
  };
  const serverCalls: { command: string; domain?: string; pair?: string; prebuiltImageId?: string }[] = [];
  const runServer = vi.fn(async (input: {
    command: "deploy" | "backup" | "restore" | "remove";
    connect: () => Promise<unknown>;
    domain?: string;
    pair?: string;
    prebuilt?: { generationId: string; imageId: string; runtimeConfig: unknown; generationRoot: string };
  }) => {
    serverCalls.push({
      command: input.command,
      ...(input.domain === undefined ? {} : { domain: input.domain }),
      ...(input.pair === undefined ? {} : { pair: input.pair }),
      ...(input.prebuilt === undefined ? {} : { prebuiltImageId: input.prebuilt.imageId }),
    });
    const session = (await input.connect()) as { close?: () => Promise<void> };
    await session.close?.();
    return {
      command: `server ${input.command}` as const,
      target: "server" as const,
      environment: "preview" as const,
      name: "agent",
      ok: true,
      checks: [],
      warnings: [],
      ...(input.command === "deploy"
        ? { deployment: { status: "deployed" as const, origin: "https://agent.example.com", imageId: FAKE_IMAGE_ID, generationId: "gen-1" } }
        : {}),
      ...(input.command === "backup"
        ? { backup: { pair: "pair-1", pairs: ["pair-1", "pair-2"] } }
        : {}),
      ...(input.command === "restore"
        ? { restore: { pair: input.pair ?? "pair-1" } }
        : {}),
    };
  });
  const deps = {
    lightsail: lightsailDeps,
    resolve: {
      verify: async () => ({ account: "123456789012" }),
      profileRegions: async () => undefined,
    },
    runServer,
    env: {} as NodeJS.ProcessEnv,
  };
  return { root, projectRoot, envFile, aws, clock, log, serverCalls, deps };
}

function invocation(overrides: Partial<EveCliInvocation>): EveCliInvocation {
  return {
    kind: "invocation",
    command: "deploy",
    projectRoot: ".",
    environment: "preview",
    target: "aws",
    name: "agent",
    json: true,
    ...overrides,
  };
}

async function run(
  setup: Awaited<ReturnType<typeof fixture>>,
  inv: EveCliInvocation,
  extra: Partial<Parameters<typeof runEveAwsSmallCommand>[3]> = {},
): Promise<AwsRunResult> {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const outcome = await runEveAwsSmallCommand(
    { invocation: inv, cwd: setup.root, projectRoot: setup.projectRoot },
    (line) => stdoutLines.push(line),
    (line) => stderrLines.push(line),
    { ...setup.deps, ...extra },
  );
  let json: Record<string, unknown> | undefined;
  if (inv.json === true && stdoutLines.length === 1) {
    json = JSON.parse(stdoutLines[0]) as Record<string, unknown>;
  }
  return {
    error: outcome.error === undefined
      ? undefined
      : {
        code: outcome.error.code, message: outcome.error.message, remediation: outcome.error.remediation,
        diagnostics: outcome.error.diagnostics.map(({ code, message }) => ({ code, message })),
      },
    json,
    stdoutLines,
    stderrLines,
  };
}

test("the retired --aws-config flag is refused before anything else, guessing nothing", async () => {
  const { legacyAwsConfigFailure } = await import("../src/eve-aws-small.js");
  // An empty project folder: nothing the records scan could pick up anywhere the suite runs.
  const empty = await realpath(await mkdtemp(join(tmpdir(), "eden-legacy-empty-")));
  roots.push(empty);
  const failure = await legacyAwsConfigFailure("aws.json", empty);
  expect(failure.code).toBe("EVE_AWS_LEGACY_TARGET");
  expect(failure.message).toContain("may still be billing");
  // No selectors were typed and no records exist: no command is printed, because a placeholder name could be a
  // real namesake deployment, and following it in 0.18.0 destroys whatever it names.
  expect(failure.remediation).not.toContain("npx @moinulmoin/eden@0.18.0 destroy --target aws --aws-config 'aws.json'");
  expect(failure.remediation).toContain("https://github.com/moinulmoin/eden/blob/v0.18.0/docs/aws.md");
  expect(failure.remediation).toContain("Backup and restore have no 0.18.0 equivalent");
  // With both selectors typed, the command names exactly what the user asked for — never a defaulted guess.
  const explicit = await legacyAwsConfigFailure("aws.json", empty, { environment: "production", name: "paid" });
  expect(explicit.remediation).toContain(
    `npx @moinulmoin/eden@0.18.0 destroy --target aws --aws-config 'aws.json' --project '${empty}' --env 'production' --name 'paid'`);
  const partial = await legacyAwsConfigFailure("aws.json", empty, { name: "paid" });
  expect(partial.remediation).not.toContain("destroy --target aws --aws-config 'aws.json' --project");
});

test("legacy recovery names the deployment the user asked for, never another record", async () => {
  const setup = await fixture();
  const legacy = join(setup.projectRoot, ".eden", "eve-deploy", "providers", "aws", "targets");
  await mkdir(join(legacy, "preview-alpha"), { recursive: true });
  await mkdir(join(legacy, "preview-beta"), { recursive: true });
  await writeFile(join(legacy, "preview-alpha", "target.json"), "{}");
  await writeFile(join(legacy, "preview-beta", "target.json"), "{}");
  const result = await run(setup, invocation({ envFile: setup.envFile, region: "us-east-1", name: "beta" }));
  expect(result.error?.code).toBe("EVE_AWS_LEGACY_TARGET");
  // The printed command names beta — the deployment asked for — with the real absolute project, never alpha.
  expect(result.error?.remediation).toContain("--name 'beta'");
  expect(result.error?.remediation).not.toContain("--name 'alpha'");
  expect(result.error?.remediation).toContain(`--project '${setup.projectRoot}'`);
  expect(result.error?.remediation).not.toContain("--project .");
});

test("legacy recovery with no name asked and several records lists them and prints no command", async () => {
  const setup = await fixture();
  const legacy = join(setup.projectRoot, ".eden", "eve-deploy", "providers", "aws", "targets");
  await mkdir(join(legacy, "preview-alpha"), { recursive: true });
  await mkdir(join(legacy, "preview-beta"), { recursive: true });
  const result = await run(setup, invocation({ envFile: setup.envFile, region: "us-east-1", name: undefined }));
  expect(result.error?.code).toBe("EVE_AWS_LEGACY_TARGET");
  expect(result.error?.remediation).toContain("preview/alpha");
  expect(result.error?.remediation).toContain("preview/beta");
  expect(result.error?.remediation).not.toContain("npx @moinulmoin/eden@0.18.0 destroy --target aws --aws-config '<path-to-your-aws-config>' --project");
});

test("unreadable or malformed legacy state is refused rather than treated as absent", async () => {
  const setup = await fixture();
  const legacy = join(setup.projectRoot, ".eden", "eve-deploy", "providers", "aws");
  await mkdir(join(legacy, ".."), { recursive: true });
  // Not a directory: the readdir fails with something other than ENOENT, and confirmed absence cannot be proven.
  await writeFile(legacy, "not a directory");
  let credentialsLookedUp = false;
  const result = await run(setup, invocation({ envFile: setup.envFile, region: "us-east-1" }), {
    resolve: {
      verify: async () => { credentialsLookedUp = true; return { account: "123456789012" }; },
      profileRegions: async () => undefined,
    },
  });
  expect(result.error?.code).toBe("EVE_AWS_LEGACY_TARGET");
  expect(result.error?.message).toContain("unreadable");
  expect(credentialsLookedUp).toBe(false);
  expect(setup.aws.writes).toHaveLength(0);
  expect(setup.aws.reads).toHaveLength(0);
});

test("an invalid --domain is refused before credentials, AWS calls or any creation", async () => {
  const setup = await fixture();
  let credentialsLookedUp = false;
  const result = await run(setup, invocation({ envFile: setup.envFile, region: "us-east-1", domain: "not a domain" }), {
    resolve: {
      verify: async () => { credentialsLookedUp = true; return { account: "123456789012" }; },
      profileRegions: async () => undefined,
    },
  });
  expect(result.error?.code).toBe("EVE_LS_CONFIG_INVALID");
  expect(result.error?.message).toContain("hostname");
  expect(credentialsLookedUp).toBe(false);
  expect(setup.aws.writes).toHaveLength(0);
  expect(setup.aws.reads).toHaveLength(0);
  expect(setup.aws.instanceNames()).toHaveLength(0);
});

test("a nonexistent env file never creates a server", async () => {
  const setup = await fixture();
  const result = await run(setup, invocation({ envFile: join(setup.root, "missing.env"), region: "us-east-1" }));
  expect(result.error).toBeDefined();
  expect(setup.aws.writes).toHaveLength(0);
  expect(setup.aws.instanceNames()).toHaveLength(0);
  expect(setup.serverCalls).toHaveLength(0);
});

test("legacy Fargate state in the project is refused before any credential lookup, build or AWS call", async () => {
  const setup = await fixture();
  const legacy = join(setup.projectRoot, ".eden", "eve-deploy", "providers", "aws");
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, "target.json"), "{}");
  let credentialsLookedUp = false;
  const result = await run(setup, invocation({}), {
    resolve: {
      verify: async () => { credentialsLookedUp = true; return { account: "123456789012" }; },
      profileRegions: async () => undefined,
    },
  });
  expect(result.error?.code).toBe("EVE_AWS_LEGACY_TARGET");
  expect(credentialsLookedUp).toBe(false);
  expect(setup.aws.writes).toHaveLength(0);
  expect(setup.aws.reads).toHaveLength(0);
  expect(setup.serverCalls).toHaveLength(0);
  expect(result.json).toMatchObject({ ok: false, target: "aws" });
});

test("without any region the command refuses and never checks credentials", async () => {
  const setup = await fixture();
  let credentialsLookedUp = false;
  const result = await run(setup, invocation({ envFile: setup.envFile }), {
    resolve: {
      verify: async () => { credentialsLookedUp = true; return { account: "123456789012" }; },
    },
  });
  expect(result.error?.code).toBe("EVE_AWS_REGION_MISSING");
  expect(result.error?.remediation).toContain("--region");
  expect(credentialsLookedUp).toBe(false);
});

test("region resolution order: --region beats the environment, the environment beats the config file", async () => {
  const { resolveAwsSelection } = await import("../src/eve-aws-resolve.js");
  const resolve = (
    flag: string | undefined,
    env: Record<string, string>,
    fileRegion: string | undefined,
  ) => resolveAwsSelection({ region: flag }, env, { profileRegions: async () => fileRegion });

  expect((await resolve("eu-west-1", { AWS_REGION: "us-east-1" }, "ap-south-1")).region).toBe("eu-west-1");
  expect((await resolve("eu-west-1", { AWS_REGION: "us-east-1" }, "ap-south-1")).regionSource).toBe("--region");

  expect((await resolve(undefined, { AWS_REGION: "us-east-1" }, "ap-south-1")).region).toBe("us-east-1");
  expect((await resolve(undefined, { AWS_REGION: "us-east-1" }, "ap-south-1")).regionSource).toBe("environment");

  expect((await resolve(undefined, { AWS_DEFAULT_REGION: "eu-central-1" }, "ap-south-1")).region).toBe("eu-central-1");

  expect((await resolve(undefined, {}, "ap-south-1")).region).toBe("ap-south-1");
  expect((await resolve(undefined, {}, "ap-south-1")).regionSource).toBe("config file");

  await expect(resolve(undefined, {}, undefined)).rejects.toMatchObject({ code: "EVE_AWS_REGION_MISSING" });
  await expect(resolve("not a region", {}, undefined)).rejects.toMatchObject({ code: "EVE_LS_CONFIG_INVALID" });
});

test("an ambient AWS_PROFILE is refused rather than silently honored", async () => {
  const { resolveAwsSelection } = await import("../src/eve-aws-resolve.js");
  await expect(
    resolveAwsSelection({ region: "us-east-1" }, { AWS_PROFILE: "someone-elses" }, { profileRegions: async () => undefined }),
  ).rejects.toMatchObject({ code: "EVE_LS_ACCESS_FAILED" });
  const withExplicit = await resolveAwsSelection(
    { region: "us-east-1", profile: "eden-test" }, { AWS_PROFILE: "ambient" }, { profileRegions: async () => undefined },
  );
  expect(withExplicit.profile).toBe("eden-test");
});

test("first deploy shows the price, creates exactly one server and one address, and hands the engine the exact built image", async () => {
  const setup = await fixture();
  const result = await run(setup, invocation({ envFile: setup.envFile, region: "us-east-1" }));
  expect(result.error).toBeUndefined();
  expect(result.json).toMatchObject({
    ok: true,
    command: "eden deploy",
    target: "aws",
    deployment: { status: "deployed", origin: "https://agent.example.com", imageId: FAKE_IMAGE_ID },
    region: "us-east-1",
  });
  const checks = result.json?.checks as { id: string; message: string }[];
  const price = checks.find((entry) => entry.id === "AWS-PRICE");
  expect(price?.message).toContain("$12/month");
  expect(setup.aws.instanceNames()).toEqual(["eden-agent-preview"]);
  expect(setup.aws.staticIpNames()).toEqual(["eden-agent-preview-ip"]);
  expect(setup.serverCalls).toHaveLength(1);
  // The engine receives exactly the bytes the local proof built and ran — never a rebuild.
  expect(setup.serverCalls[0]).toMatchObject({ command: "deploy", prebuiltImageId: FAKE_IMAGE_ID });
});

test("the price reaches stderr before the first AWS write, for --json too", async () => {
  const setup = await fixture();
  let writesWhenPricePrinted = -1;
  const stdoutLines: string[] = [];
  const outcome = await runEveAwsSmallCommand(
    { invocation: invocation({ envFile: setup.envFile, region: "us-east-1" }), cwd: setup.root, projectRoot: setup.projectRoot },
    (line) => stdoutLines.push(line),
    (line) => {
      if (line.includes("$12/month") && writesWhenPricePrinted === -1) writesWhenPricePrinted = setup.aws.writes.length;
    },
    setup.deps,
  );
  expect(outcome.error).toBeUndefined();
  expect(writesWhenPricePrinted).toBe(0);
  // Exactly one stdout object still: the price went to stderr, never into a second object.
  expect(stdoutLines).toHaveLength(1);
  const checks = (JSON.parse(stdoutLines[0] as string) as { checks: { id: string }[] }).checks;
  expect(checks.some((entry) => entry.id === "AWS-PRICE")).toBe(true);
});

test("a retry after a create that never landed prints the price again before creating", async () => {
  const setup = await fixture();
  setup.aws.control.deny.add("CreateInstances");
  const first = await run(setup, invocation({ envFile: setup.envFile, region: "us-east-1" }));
  expect(first.error).toBeDefined();
  expect(setup.aws.instanceNames()).toHaveLength(0);
  expect(first.stderrLines.some((line) => line.includes("$12/month"))).toBe(true);
  setup.aws.control.deny.delete("CreateInstances");
  let writesWhenPricePrinted = -1;
  const stdoutLines: string[] = [];
  const outcome = await runEveAwsSmallCommand(
    { invocation: invocation({ envFile: setup.envFile, region: "us-east-1" }), cwd: setup.root, projectRoot: setup.projectRoot },
    (line) => stdoutLines.push(line),
    (line) => {
      if (line.includes("$12/month") && writesWhenPricePrinted === -1) writesWhenPricePrinted = setup.aws.writes.length;
    },
    setup.deps,
  );
  expect(outcome.error).toBeUndefined();
  // The retry can still create a server, so the price stands again — before the first write of this run.
  expect(writesWhenPricePrinted).toBe(0);
  const checks = (JSON.parse(stdoutLines[0] as string) as { checks: { id: string }[] }).checks;
  expect(checks.some((entry) => entry.id === "AWS-PRICE")).toBe(true);
});

test("a domain that does not resolve to the server's address ends in the waiting state with the one record to add", async () => {
  const setup = await fixture();
  const result = await run(
    setup,
    invocation({ envFile: setup.envFile, region: "us-east-1", domain: "agent.example.com" }),
    { resolveDns: async () => ["192.0.2.99", "192.0.2.98"] },
  );
  expect(result.error).toBeUndefined();
  const deployment = result.json?.deployment as { status: string; address: string; dnsRecord: string };
  expect(deployment.status).toBe("waiting-dns");
  const ip = setup.aws.staticIp("eden-agent-preview-ip")?.address;
  expect(deployment.address).toBe(ip);
  expect(deployment.dnsRecord).toBe(`agent.example.com A ${ip}`);
  // The server exists and nothing was installed: the same command resumes once DNS points at it.
  expect(setup.aws.instanceNames()).toEqual(["eden-agent-preview"]);
  expect(setup.serverCalls).toHaveLength(0);
});

test("once the domain points exactly at the server the same command resumes and deploys", async () => {
  const setup = await fixture();
  const ip = setup.aws.staticIp;
  const first = await run(
    setup,
    invocation({ envFile: setup.envFile, region: "us-east-1", domain: "agent.example.com" }),
    { resolveDns: async () => [] },
  );
  expect((first.json?.deployment as { status: string }).status).toBe("waiting-dns");
  const address = (first.json?.deployment as { address: string }).address;
  expect(ip).toBeDefined();
  const resumed = await run(
    setup,
    invocation({ envFile: setup.envFile, region: "us-east-1", domain: "agent.example.com" }),
    { resolveDns: async () => [address] },
  );
  expect((resumed.json?.deployment as { status: string }).status).toBe("deployed");
  expect(setup.aws.instanceNames()).toHaveLength(1);
  expect(setup.serverCalls).toHaveLength(1);
});

test("an update without --domain keeps serving the remembered domain, never moving to sslip.io", async () => {
  const setup = await fixture();
  const address = () => setup.aws.staticIp("eden-agent-preview-ip")?.address ?? "";
  const first = await run(
    setup,
    invocation({ envFile: setup.envFile, region: "us-east-1", domain: "agent.example.com" }),
    { resolveDns: async () => [address()] },
  );
  expect(first.error).toBeUndefined();
  expect((first.json?.deployment as { origin: string }).origin).toBe("https://agent.example.com");
  // The record remembers the domain the target serves.
  const state = JSON.parse(await readFile(
    join(setup.projectRoot, ".eden", "eve-deploy", "providers", "lightsail", "targets", "preview-agent", "target.json"),
    "utf8",
  )) as { domain?: string };
  expect(state.domain).toBe("agent.example.com");
  // The update passes no --domain at all: the engine still receives the remembered one and the URL never moves.
  const second = await run(
    setup,
    invocation({ envFile: setup.envFile, region: "us-east-1" }),
    { resolveDns: async () => [address()] },
  );
  expect(second.error).toBeUndefined();
  expect((second.json?.deployment as { origin: string }).origin).toBe("https://agent.example.com");
  expect(setup.serverCalls.at(-1)).toMatchObject({ command: "deploy", domain: "agent.example.com" });
  // Preflight says which address it will serve.
  const preflight = await run(setup, invocation({ command: "preflight", envFile: setup.envFile, region: "us-east-1" }));
  const rows = preflight.json?.checks as { id: string; message: string }[];
  expect(rows.find((entry) => entry.id === "AWS-ADDRESS")?.message).toContain("https://agent.example.com");
});

test("deploy without --env-file is refused before any AWS write", async () => {
  const setup = await fixture();
  const result = await run(setup, invocation({ region: "us-east-1" }));
  expect(result.error?.code).toBe("EVE_LS_CONFIG_INVALID");
  expect(setup.aws.writes).toHaveLength(0);
  expect(setup.serverCalls).toHaveLength(0);
});

test("a foreign instance on the fixed name is refused; nothing of it is deleted or adopted", async () => {
  const setup = await fixture();
  setup.aws.control.preplantForeignInstance("eden-agent-preview");
  const result = await run(setup, invocation({ envFile: setup.envFile, region: "us-east-1" }));
  expect(result.error?.code).toBe("EVE_LS_CANDIDATE_UNRESOLVED");
  expect(result.error?.message).toContain("billing");
  expect(result.error?.message).toContain("Nothing was changed");
  expect(setup.aws.instanceNames()).toEqual(["eden-agent-preview"]);
  expect(setup.serverCalls).toHaveLength(0);
});

test("preflight proves the build and credentials and writes nothing to AWS", async () => {
  const setup = await fixture();
  const result = await run(setup, invocation({
    command: "preflight",
    envFile: setup.envFile,
    region: "us-east-1",
  }));
  expect(result.error).toBeUndefined();
  expect(result.json).toMatchObject({ ok: true, command: "eden preflight", target: "aws" });
  // The probe evidence accepts exactly 32 hex characters: the generation id
  // "aws-preflight" can never be one, so the nonce is proof it was minted
  // randomly rather than derived from the id.
  expect(probeEvidenceSeen.nonces.length).toBeGreaterThan(0);
  for (const nonce of probeEvidenceSeen.nonces) {
    expect(nonce).toMatch(/^[a-f0-9]{32}$/u);
  }
  probeEvidenceSeen.nonces.length = 0;
  expect(setup.aws.writes).toHaveLength(0);
  // The promised read-only target-state check runs: the fixed names are inspected, never written.
  expect([...setup.aws.reads].sort()).toEqual(["GetInstance", "GetStaticIp"]);
  expect(setup.aws.instanceNames()).toHaveLength(0);
  expect(setup.serverCalls).toHaveLength(0);
  const checks = result.json?.checks as { id: string }[];
  expect(checks.some((entry) => entry.id === "AWS-PRICE")).toBe(true);
  expect(checks.some((entry) => entry.id === "AWS-BUILD")).toBe(true);
});

test("preflight refuses an env file that carries its own database", async () => {
  const setup = await fixture();
  const envFile = join(setup.root, "external.env");
  await writeFile(envFile, "WORKFLOW_POSTGRES_URL=postgres://user:pass@db.example.test:5432/eden\n");
  const result = await run(setup, invocation({ command: "preflight", envFile, region: "us-east-1" }));
  expect(result.error?.code).toBe("EVE_SERVER_EXTERNAL_DATABASE");
  expect(setup.aws.writes).toHaveLength(0);
});

test("preflight stops on a failed input check: no pass, no AWS writes, no build handoff", async () => {
  const setup = await fixture();
  injected.inputChecks.push({ id: "EVE_VERSION_UNSUPPORTED", status: "failed", message: "The pinned Eve build is not supported." });
  const result = await run(setup, invocation({ command: "preflight", envFile: setup.envFile, region: "us-east-1" }));
  expect(result.error).toBeDefined();
  expect(result.json).toMatchObject({ ok: false });
  expect(injected.buildCalls).toHaveLength(0);
  expect(setup.aws.writes).toHaveLength(0);
});

test("preflight refuses a foreign instance on the fixed name, as the following deploy would", async () => {
  const setup = await fixture();
  setup.aws.control.preplantForeignInstance("eden-agent-preview");
  const result = await run(setup, invocation({ command: "preflight", envFile: setup.envFile, region: "us-east-1" }));
  expect(result.error?.code).toBe("EVE_LS_CANDIDATE_UNRESOLVED");
  expect(result.json).toMatchObject({ ok: false });
  expect(setup.aws.writes).toHaveLength(0);
});

test("the AWS credential files the SDK can read join the build's capture set", async () => {
  const setup = await fixture();
  const awsDir = join(setup.root, "aws-home");
  await mkdir(awsDir, { recursive: true });
  const credentialsPath = join(awsDir, "credentials");
  await writeFile(credentialsPath, "[eden-test]\naws_access_key_id=AKIAEXAMPLE\naws_secret_access_key=example\n");
  const savedShared = process.env.AWS_SHARED_CREDENTIALS_FILE;
  const savedConfig = process.env.AWS_CONFIG_FILE;
  process.env.AWS_SHARED_CREDENTIALS_FILE = credentialsPath;
  process.env.AWS_CONFIG_FILE = join(awsDir, "config-does-not-exist");
  try {
    const result = await run(setup, invocation({ envFile: setup.envFile, region: "us-east-1", profile: "eden-test" }));
    expect(result.error).toBeUndefined();
  } finally {
    if (savedShared === undefined) delete process.env.AWS_SHARED_CREDENTIALS_FILE;
    else process.env.AWS_SHARED_CREDENTIALS_FILE = savedShared;
    if (savedConfig === undefined) delete process.env.AWS_CONFIG_FILE;
    else process.env.AWS_CONFIG_FILE = savedConfig;
  }
  // The build received the credential file's identity, so a hard-linked copy inside the project can never ship in the image.
  expect(injected.buildCalls.length).toBeGreaterThan(0);
  for (const call of injected.buildCalls) {
    const files = (call.options as { credentialFiles?: { canonicalPath: string }[] }).credentialFiles ?? [];
    expect(files.some((file) => file.canonicalPath === credentialsPath)).toBe(true);
  }
});

test("a credential file the chain actually requires is refused when missing; an absent optional shared file is not", async () => {
  const setup = await fixture();
  const awsDir = join(setup.root, "aws-home");
  await mkdir(awsDir, { recursive: true });
  const credentialsPath = join(awsDir, "credentials");
  // The profile's web identity token is a file the SDK must read; it does not exist.
  await writeFile(credentialsPath, "[eden-test]\nweb_identity_token_file = /nonexistent/token.jwt\nrole_arn = arn:aws:iam::123456789012:role/test\n");
  const savedShared = process.env.AWS_SHARED_CREDENTIALS_FILE;
  const savedConfig = process.env.AWS_CONFIG_FILE;
  process.env.AWS_SHARED_CREDENTIALS_FILE = credentialsPath;
  // The config file is absent — optional in the SDK's chain, never an error of its own.
  process.env.AWS_CONFIG_FILE = join(awsDir, "config-does-not-exist");
  try {
    const refused = await run(setup, invocation({ envFile: setup.envFile, region: "us-east-1", profile: "eden-test" }));
    expect(refused.error?.code).toBe("EVE_AWS_CREDENTIALS_UNREADABLE");
    expect(refused.error?.message).toContain("web_identity_token_file");
    expect(setup.aws.writes).toHaveLength(0);
  } finally {
    if (savedShared === undefined) delete process.env.AWS_SHARED_CREDENTIALS_FILE;
    else process.env.AWS_SHARED_CREDENTIALS_FILE = savedShared;
    if (savedConfig === undefined) delete process.env.AWS_CONFIG_FILE;
    else process.env.AWS_CONFIG_FILE = savedConfig;
  }
});

test("destroy without --delete-data is refused before any AWS write", async () => {
  const setup = await fixture();
  await run(setup, invocation({ envFile: setup.envFile, region: "us-east-1" }));
  const writesBefore = setup.aws.writes.length;
  const result = await run(setup, invocation({ command: "destroy", region: "us-east-1" }));
  expect(result.error?.code).toBe("EVE_LS_DELETE_DATA_REQUIRED");
  expect(setup.aws.instanceNames()).toEqual(["eden-agent-preview"]);
  expect(setup.aws.writes.length).toBe(writesBefore);
});

test("destroy with --delete-data removes the server and the address; a repeated destroy is absent", async () => {
  const setup = await fixture();
  await run(setup, invocation({ envFile: setup.envFile, region: "us-east-1" }));
  const destroyed = await run(setup, invocation({ command: "destroy", region: "us-east-1", deleteData: true }));
  expect(destroyed.error).toBeUndefined();
  expect(destroyed.json).toMatchObject({ ok: true, status: "destroyed" });
  expect(setup.aws.instanceNames()).toHaveLength(0);
  expect(setup.aws.staticIpNames()).toHaveLength(0);
  expect(setup.serverCalls).toHaveLength(1);
  const again = await run(setup, invocation({ command: "destroy", region: "us-east-1", deleteData: true }));
  expect(again.json).toMatchObject({ ok: true, status: "absent" });
});

test("deploy after a finished destroy starts fresh, and preflight says so", async () => {
  const setup = await fixture();
  await run(setup, invocation({ envFile: setup.envFile, region: "us-east-1" }));
  const destroyed = await run(setup, invocation({ command: "destroy", region: "us-east-1", deleteData: true }));
  expect(destroyed.json).toMatchObject({ ok: true, status: "destroyed" });
  const preflight = await run(setup, invocation({ command: "preflight", envFile: setup.envFile, region: "us-east-1" }));
  expect(preflight.error).toBeUndefined();
  const rows = preflight.json?.checks as { id: string; message: string }[];
  const stateRow = rows.find((entry) => entry.id === "AWS-TARGET-STATE");
  expect(stateRow?.message).toContain("starts fresh");
  // The price stands again: the fresh deploy is about to create a server.
  expect(rows.some((entry) => entry.id === "AWS-PRICE")).toBe(true);
  const again = await run(setup, invocation({ envFile: setup.envFile, region: "us-east-1" }));
  expect(again.error).toBeUndefined();
  expect(again.json).toMatchObject({ ok: true, deployment: { status: "deployed" } });
  expect(setup.aws.instanceNames()).toEqual(["eden-agent-preview"]);
});

test("manual snapshots survive destroy and are listed as still billing", async () => {
  const setup = await fixture();
  await run(setup, invocation({ envFile: setup.envFile, region: "us-east-1" }));
  setup.aws.control.addManualSnapshot("eden-agent-preview");
  const destroyed = await run(setup, invocation({ command: "destroy", region: "us-east-1", deleteData: true }));
  expect(destroyed.error).toBeUndefined();
  const snapshots = destroyed.json?.retainedSnapshots as { name: string; sizeInGb: number }[];
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0]?.name).toContain("manual");
  const warnings = destroyed.json?.warnings as { id: string; message: string }[];
  expect(warnings.some((warning) => warning.id === "EVE_LS_SNAPSHOTS_RETAINED" && warning.message.includes("$0.05"))).toBe(true);
});

test("backup hands the server engine the backup command and reports the pair", async () => {
  const setup = await fixture();
  await run(setup, invocation({ envFile: setup.envFile, region: "us-east-1" }));
  setup.serverCalls.length = 0;
  const result = await run(setup, invocation({ command: "backup", region: "us-east-1" }));
  expect(result.error).toBeUndefined();
  expect(result.json).toMatchObject({ ok: true, backup: { pair: "pair-1", pairs: ["pair-1", "pair-2"] } });
  expect(setup.serverCalls).toEqual([{ command: "backup" }]);
});

test("restore hands the server engine the pair and reports the restore", async () => {
  const setup = await fixture();
  await run(setup, invocation({ envFile: setup.envFile, region: "us-east-1" }));
  setup.serverCalls.length = 0;
  const result = await run(setup, invocation({ command: "restore", region: "us-east-1", pair: "pair-2" }));
  expect(result.error).toBeUndefined();
  expect(result.json).toMatchObject({ ok: true, restore: { pair: "pair-2" } });
  expect(setup.serverCalls).toEqual([{ command: "restore", pair: "pair-2" }]);
});

test("backup on a project with no record names the absent record, the billing risk and the console, never 'no server'", async () => {
  const setup = await fixture();
  const result = await run(setup, invocation({ command: "backup", region: "us-east-1" }));
  expect(result.error?.code).toBe("EVE_SERVER_NOT_DEPLOYED");
  expect(result.error?.message).toContain("record");
  expect(result.error?.message).toContain("billing");
  expect(result.error?.remediation).toContain(".eden");
  expect(result.error?.remediation).toContain("console");
  const billing = result.error?.diagnostics.find((diagnostic) => diagnostic.code === "AWS-BILLING");
  expect(billing?.message).toContain("eden-agent-preview");
  expect(billing?.message).toContain(`eden destroy --target aws --project '${setup.projectRoot}' --env 'preview' --name 'agent' --region 'us-east-1' --delete-data`);
  expect(setup.aws.instanceNames()).toHaveLength(0);
});

test("backup with a lost record but live foreign resources refuses the unowned candidate instead", async () => {
  const setup = await fixture();
  setup.aws.control.preplantForeignInstance("eden-agent-preview");
  const result = await run(setup, invocation({ command: "backup", region: "us-east-1" }));
  expect(result.error?.code).toBe("EVE_LS_CANDIDATE_UNRESOLVED");
  expect(result.error?.message).toContain("billing");
  expect(setup.aws.instanceNames()).toEqual(["eden-agent-preview"]);
});

test("an engine failure reaches the caller as the one result object's error, not a thrown crash", async () => {
  const setup = await fixture();
  setup.deps.runServer.mockImplementationOnce(async () => ({
    command: "server deploy" as const,
    target: "server" as const,
    environment: "preview" as const,
    name: "agent",
    ok: false,
    checks: [],
    warnings: [],
    error: {
      code: "EVE_SERVER_UPDATE_FAILED",
      message: "The update did not finish.",
      remediation: "Retry the same command.",
      source: "server",
    },
  }));
  const result = await run(setup, invocation({ envFile: setup.envFile, region: "us-east-1" }));
  expect(result.error?.code).toBe("EVE_SERVER_UPDATE_FAILED");
  expect(result.error?.remediation).toBe("Retry the same command.");
  expect(result.json).toMatchObject({ ok: false, error: { code: "EVE_SERVER_UPDATE_FAILED" } });
  // Exactly one JSON object even when the command fails after AWS writes.
  expect(result.stdoutLines).toHaveLength(1);
  // Creation already happened: what may bill and the working destroy command are never hidden.
  expect(setup.aws.instanceNames()).toEqual(["eden-agent-preview"]);
  const billing = result.error?.diagnostics.find((diagnostic) => diagnostic.code === "AWS-BILLING");
  expect(billing?.message).toContain("eden-agent-preview");
  expect(billing?.message).toContain("$12/month");
  expect(billing?.message).toContain(`eden destroy --target aws --project '${setup.projectRoot}' --env 'preview' --name 'agent' --region 'us-east-1' --delete-data`);
  const jsonError = (result.json?.error ?? {}) as { diagnostics?: { code: string; message: string }[] };
  expect(jsonError.diagnostics?.some((diagnostic) => diagnostic.code === "AWS-BILLING" && diagnostic.message.includes("--delete-data"))).toBe(true);
});

test("a waiting deploy's JSON carries the complete resume and destroy commands", async () => {
  const setup = await fixture();
  const result = await run(setup, invocation({
    envFile: setup.envFile, region: "us-east-1", domain: "agent.example.com",
  }), { resolveDns: async () => [] });
  const deployment = result.json?.deployment as { destroyCommand?: string; resumeCommand?: string };
  expect(deployment.destroyCommand).toBe(
    `eden destroy --target aws --project '${setup.projectRoot}' --env 'preview' --name 'agent' --region 'us-east-1' --delete-data`);
  expect(deployment.resumeCommand).toContain("eden deploy --target aws");
  expect(deployment.resumeCommand).toContain("--env-file");
  expect(deployment.resumeCommand).toContain("--domain 'agent.example.com'");
});

test("human output of a waiting deploy names the server address and the one DNS record", async () => {
  const setup = await fixture();
  const result = await run(setup, invocation({
    envFile: setup.envFile, region: "us-east-1", domain: "agent.example.com", json: false,
  }), { resolveDns: async () => [] });
  expect(result.error).toBeUndefined();
  const human = result.stdoutLines.join("\n");
  expect(human).toContain("agent.example.com A ");
  expect(human).toContain("$12/month");
  // The resume and cleanup commands are complete: project, environment, name, region — pasteable from any folder.
  expect(human).toContain(`eden deploy --target aws --project '${setup.projectRoot}' --env 'preview' --name 'agent' --region 'us-east-1'`);
  expect(human).toContain(`eden destroy --target aws --project '${setup.projectRoot}' --env 'preview' --name 'agent' --region 'us-east-1' --delete-data`);
});

test("human output of a failed command names the code, the message and the remediation on stderr", async () => {
  const setup = await fixture();
  const result = await run(setup, invocation({ command: "destroy", region: "us-east-1", json: false }));
  expect(result.error?.code).toBe("EVE_LS_DELETE_DATA_REQUIRED");
  expect(result.stderrLines.join("\n")).toContain("EVE_LS_DELETE_DATA_REQUIRED");
  expect(result.stderrLines.join("\n")).toContain("delete-data");
});

test("a state file written by the deploy makes the next deploy skip the price row", async () => {
  const setup = await fixture();
  await run(setup, invocation({ envFile: setup.envFile, region: "us-east-1" }));
  const second = await run(setup, invocation({ envFile: setup.envFile, region: "us-east-1" }));
  const checks = second.json?.checks as { id: string }[];
  expect(checks.some((entry) => entry.id === "AWS-PRICE")).toBe(false);
  const state = JSON.parse(await readFile(
    join(setup.projectRoot, ".eden", "eve-deploy", "providers", "lightsail", "targets", "preview-agent", "target.json"),
    "utf8",
  )) as { schemaVersion: number };
  expect(state.schemaVersion).toBe(1);
});

// The retired-target refusal's selector logic lives in the CLI itself — index.ts derives the target name for a
// deploy before the refusal can fire — so these run the compiled CLI exactly as a user does, in projects with
// planted legacy state and no AWS credentials: the refusal fires before any credential resolution.
async function cliHarness(root: string) {
  const harness = join(root, "cli-harness");
  const cliDist = join(__dirname, "../dist");
  await cp(cliDist, join(harness, "dist"), { recursive: true });
  await writeFile(join(harness, "package.json"), await readFile(join(__dirname, "../package.json"), "utf8"));
  // The CLI's own node_modules, linked top-level entry by entry: its workspace links are relative inside the
  // real tree, so copying the folder or linking it whole loses them — linking each entry preserves both.
  const cliModules = join(__dirname, "../node_modules");
  const harnessModules = join(harness, "node_modules");
  await mkdir(harnessModules, { recursive: true });
  const { readdir } = await import("node:fs/promises");
  for (const entry of await readdir(cliModules)) {
    await symlink(join(cliModules, entry), join(harnessModules, entry), "dir");
  }
  return async (argv: string[], cwd: string) => {
    const child = spawn(process.execPath, [join(harness, "dist/index.js"), ...argv], {
      stdio: ["ignore", "pipe", "pipe"], cwd,
      env: { ...process.env, EDEN_TELEMETRY: "0" },
    });
    let out = "", err = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString("utf8"); });
    const closed = await new Promise<{ code: number | null }>((resolve) => child.on("close", (code) => resolve({ code })));
    return { ...closed, out: out.trim(), err: err.trim() };
  };
}

async function legacyProject(root: string, records: string[]): Promise<string> {
  const project = join(root, "project");
  await mkdir(project, { recursive: true });
  await writeFile(join(project, "package.json"), JSON.stringify({ name: "my-agent" }));
  await writeFile(join(project, "agent.env"), "EDEN_TEST_ONLY=1\n");
  const targets = join(project, ".eden", "eve-deploy", "providers", "aws", "targets");
  for (const record of records) {
    await mkdir(join(targets, record), { recursive: true });
    await writeFile(join(targets, record, "target.json"), "{}");
  }
  return project;
}

test("through the built CLI: a deploy's derived name never names the destroy command for another deployment", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-cli-legacy-")));
  roots.push(root);
  const cli = await cliHarness(root);
  const project = await legacyProject(root, ["production-paid"]);
  const envFile = join(project, "agent.env");
  const run = await cli(["deploy", "--target", "aws", "--project", project, "--env-file", envFile, "--json"], project);
  expect(run.code, `stderr: ${run.err}`).toBe(1);
  const parsed = JSON.parse(run.out.split("\n")[0] as string) as { ok: boolean; error: { code: string; remediation: string } };
  expect(parsed.error.code).toBe("EVE_AWS_LEGACY_TARGET");
  // The one record is the only deployment that exists, so the printed command names it — and never the derived
  // target name, which is where the refusal used to point: destroying what that command names is a real loss.
  expect(parsed.error.remediation).toContain("--env 'production' --name 'paid'");
  expect(parsed.error.remediation).toContain(`--project '${project}'`);
  expect(parsed.error.remediation).not.toContain("--name 'my-agent");
});

test("through the built CLI: a typed --env that contradicts the project's single record prints no destroy command", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-cli-legacy-")));
  roots.push(root);
  const cli = await cliHarness(root);
  const project = await legacyProject(root, ["production-paid"]);
  const envFile = join(project, "agent.env");
  // The user typed --env preview but the lone record is production/paid: following a printed command in
  // 0.18.0 would destroy the production deployment the user did not mean, so the refusal lists it and prints none.
  const run = await cli(
    ["deploy", "--target", "aws", "--project", project, "--env", "preview", "--env-file", envFile, "--json"],
    project);
  expect(run.code, `stderr: ${run.err}`).toBe(1);
  const parsed = JSON.parse(run.out.split("\n")[0] as string) as { error: { code: string; remediation: string } };
  expect(parsed.error.code).toBe("EVE_AWS_LEGACY_TARGET");
  expect(parsed.error.remediation).toContain("production/paid");
  expect(parsed.error.remediation).not.toContain("npx @moinulmoin/eden@0.18.0 destroy --target aws");
});

test("through the built CLI: several legacy records list every one and print no destroy command", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-cli-legacy-")));
  roots.push(root);
  const cli = await cliHarness(root);
  const project = await legacyProject(root, ["production-paid", "preview-paid"]);
  const envFile = join(project, "agent.env");
  const run = await cli(["deploy", "--target", "aws", "--project", project, "--env-file", envFile, "--json"], project);
  expect(run.code, `stderr: ${run.err}`).toBe(1);
  const parsed = JSON.parse(run.out.split("\n")[0] as string) as { error: { code: string; remediation: string } };
  expect(parsed.error.code).toBe("EVE_AWS_LEGACY_TARGET");
  expect(parsed.error.remediation).toContain("production/paid");
  expect(parsed.error.remediation).toContain("preview/paid");
  expect(parsed.error.remediation).not.toContain("npx @moinulmoin/eden@0.18.0 destroy --target aws");
});

test("through the built CLI: the --aws-config refusal keeps the explicit selectors and guesses nothing without them", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-cli-legacy-")));
  roots.push(root);
  const cli = await cliHarness(root);
  const project = await legacyProject(root, []);
  // Explicit --env and --name: the printed command names exactly what was typed, in the old-style order.
  const explicit = await cli(
    ["deploy", "--target", "aws", "--aws-config", "aws.json", "--project", project, "--env", "production", "--name", "paid", "--json"],
    project);
  expect(explicit.code, `stderr: ${explicit.err}`).toBe(1);
  const first = JSON.parse(explicit.out.split("\n")[0] as string) as { error: { code: string; remediation: string } };
  expect(first.error.code).toBe("EVE_AWS_LEGACY_TARGET");
  expect(first.error.remediation).toContain(
    `npx @moinulmoin/eden@0.18.0 destroy --target aws --aws-config 'aws.json' --project '${project}' --env 'production' --name 'paid'`);
  // Without them: no placeholder command — a template name can be a real namesake deployment.
  const bare = await cli(
    ["deploy", "--target", "aws", "--aws-config", "aws.json", "--project", project, "--json"],
    project);
  expect(bare.code, `stderr: ${bare.err}`).toBe(1);
  const second = JSON.parse(bare.out.split("\n")[0] as string) as { error: { code: string; remediation: string } };
  expect(second.error.code).toBe("EVE_AWS_LEGACY_TARGET");
  expect(second.error.remediation).not.toContain("destroy --target aws --aws-config");
  expect(second.error.remediation).not.toContain("--name '<name>'");
});
