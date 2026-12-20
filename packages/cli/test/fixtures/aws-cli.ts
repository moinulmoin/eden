import { generateKeyPairSync, sign } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, expect, vi } from "vitest";

import type { AwsData } from "../../src/eve-aws-api.js";
import { prepareAwsRuntime as prepareRuntime, verifyAwsRuntime } from "../../src/eve-aws-build.js";
import { runEveAwsCli, type AwsCliDependencies } from "../../src/eve-aws-cli.js";
import type { AwsCommandResult, AwsHarnessOptions } from "../../src/eve-aws-contract.js";
import { createAwsProvider } from "../../src/eve-aws-provider.js";
import { buildEveCandidate, DEFAULT_EVE_NODE_IMAGE, EVE_COMPILED_MANIFEST_PATH } from "../../src/eve-candidate.js";
import type { DockerEngine } from "../../src/eve-docker-engine.js";
import type { EveProjectBuildCandidate } from "../../src/eve-packaging.js";
import { awsTransactionFixture, transactionArchive, transactionConfig as defaultTransactionConfig } from "./aws-transaction.js";

vi.mock("../../src/eve-aws-build.js", async (original) => ({
  ...(await original<typeof import("../../src/eve-aws-build.js")>()),
  prepareAwsRuntime: vi.fn(),
  verifyAwsRuntime: vi.fn(),
}));

vi.mock("../../src/eve-candidate.js", async (original) => ({
  ...(await original<typeof import("../../src/eve-candidate.js")>()),
  buildEveCandidate: vi.fn(),
}));

export const prepareAwsRuntime = prepareRuntime;
export const buildEveCandidateMock = buildEveCandidate;
export const transactionConfig = defaultTransactionConfig;

export function der(tag: number, ...fields: Uint8Array[]): Buffer {
  const body = Buffer.concat(fields);
  const { length } = body;
  const size = length < 128 ? [length] : length < 256 ? [0x81, length] : [0x82, length >> 8, length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
}

export function selfSigned(hostname: string, serial: number) {
  const sequence = (...fields: Uint8Array[]) => der(0x30, ...fields);
  const oid = (hex: string) => der(0x06, Buffer.from(hex, "hex"));
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const algorithm = sequence(oid("2a8648ce3d040302"));
  const name = sequence(der(0x31, sequence(oid("550403"), der(0x0c, Buffer.from(hostname)))));
  const validity = sequence(der(0x17, Buffer.from("240101000000Z")), der(0x18, Buffer.from("20991231235959Z")));
  const subjectAltName = sequence(oid("551d11"), der(0x04, sequence(der(0x82, Buffer.from(hostname)))));
  const ca = der(0x01, Buffer.of(0xff));
  const basicConstraints = sequence(oid("551d13"), ca, der(0x04, sequence(ca)));
  const certificate = sequence(
    der(0xa0, der(0x02, Buffer.of(2))), der(0x02, Buffer.of(serial)), algorithm, name, validity,
    name, publicKey.export({ type: "spki", format: "der" }), der(0xa3, sequence(basicConstraints, subjectAltName)),
  );
  const signature = der(0x03, Buffer.of(0), sign("sha256", certificate, privateKey));
  const base64 = sequence(certificate, algorithm, signature).toString("base64").replace(/.{64}(?=.)/gu, "$&\n");
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }),
    cert: `-----BEGIN CERTIFICATE-----\n${base64}\n-----END CERTIFICATE-----\n`,
  };
}

const config = {
  account: "123456789012", region: "us-east-1",
  vpc: "vpc-11223344", subnets: ["subnet-11223344", "subnet-55667788"],
  hostname: "eve.example.test",
  certificateArn: "arn:aws:acm:us-east-1:123456789012:certificate/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
};
export const imageId = `sha256:${"c".repeat(64)}`;
export const canary = "runtime-value-that-must-not-be-printed";
export const password = "private-db-password";
export const dbUrl = `postgres://user:${password}@db.example.test:5432/eden?sslmode=verify-full&sslrootcert=%2Fworkspace%2Frds-roots.crt`;
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

export async function fixture(contents = `WORKFLOW_POSTGRES_URL=${dbUrl}\nMODEL_KEY=${canary}\n`) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-aws-cli-")));
  roots.push(root);
  const configPath = join(root, "aws.json");
  const envFile = join(root, "runtime.input");
  await mkdir(join(root, "agent"));
  await Promise.all([
    writeFile(configPath, JSON.stringify(config)),
    writeFile(envFile, contents),
    writeFile(join(root, "agent/sandbox.ts"), "export default { };\n"),
    writeFile(join(root, ".env"), "malformed ambient env file\n"),
  ]);
  const settings = {
    target: "--target=aws", project: `--project=${root}`, environment: "--env=preview", name: "--name=fixture",
    config: `--aws-config=${relative(process.cwd(), configPath)}`, envFile: `--env-file=${relative(process.cwd(), envFile)}`,
  };
  return { root, settings };
}

export async function invoke(argv: readonly string[], provider: NonNullable<AwsCliDependencies["provider"]>, options?: AwsHarnessOptions) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runEveAwsCli(argv, options, { provider, stdout: (chunk) => stdout.push(chunk), stderr: (chunk) => stderr.push(chunk) });
  return { code, stdout, stderr };
}

export async function jsonOutcome(argv: readonly string[], provider: NonNullable<AwsCliDependencies["provider"]>, options?: AwsHarnessOptions) {
  const { code, stdout, stderr } = await invoke([...argv, "--json"], provider, options);
  expect(stdout).toHaveLength(1);
  expect(stderr).toEqual([]);
  const [serialized = ""] = stdout;
  expect(serialized.trim().split("\n")).toHaveLength(1);
  expect(serialized).not.toContain(canary);
  expect(serialized).not.toContain(password);
  const result = JSON.parse(serialized) as AwsCommandResult;
  return { code, result, serialized };
}

export type Provider = ReturnType<NonNullable<AwsCliDependencies["provider"]>>;
export const unexpected = async (): Promise<never> => { throw new Error("A real or unexpected engine operation was attempted"); };
const engine: DockerEngine = {
  socket: "unix:///fixture.sock", id: "fixture-engine",
  assertPinned: unexpected, read: unexpected, mutate: unexpected, inspect: unexpected,
};
export const evidence = {
  ok: true, imageDigest: imageId, imageReference: imageId,
  checks: [{ id: "VAL-BUILD-005", status: "passed", message: "Proved local disposable boot." }],
  cleanup: { bootContainerId: null, bootContainerRemoved: true, imageIdentity: "exact", imageRetained: false, verified: true },
} as const;

export function fakeProvider(overrides: Partial<Provider> = {}) {
  return vi.fn((): Provider => ({
    async checkAccess() {
      return { scope: { engine, api: { assertScope: unexpected, read: unexpected, write: unexpected } }, checks: [], warnings: [] };
    },
    async inspectTarget() {
      return { checks: [], warnings: [], readExact: async () => ({ checks: [], target: {} as never }) };
    },
    apply: unexpected,
    destroy: unexpected,
    ...overrides,
  }));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(verifyAwsRuntime).mockResolvedValue(evidence);
  vi.mocked(buildEveCandidate).mockImplementation(async (_request, options, generationsRoot) => {
    const generationId = options.generationId ?? "missing-generation-id";
    const generationRoot = join(generationsRoot, generationId);
    const snapshotRoot = join(generationRoot, "snapshot");
    const files = [
      [EVE_COMPILED_MANIFEST_PATH, { schedules: [], config: { experimental: { workflow: { world: "@workflow/world-postgres" } } } }],
      ["node_modules/eve/package.json", { version: "1.6.1", dependencies: { "@workflow/core": "4.0.0-beta.62" } }],
      ["node_modules/@workflow/world-postgres/package.json", { version: "5.5.1", dependencies: { "@workflow/world": "4.0.0-beta.62" } }],
    ] as const;
    for (const [path, data] of files) {
      const absolute = join(snapshotRoot, path);
      await mkdir(dirname(absolute), { recursive: true });
      await writeFile(absolute, JSON.stringify(data));
    }
    const candidate = {
      generationId, generationRoot, snapshotRoot,
      sourceDigest: "a".repeat(64), generatedOutput: { outputDigest: "b".repeat(64) },
    } as EveProjectBuildCandidate;
    return {
      packaging: { candidate, deployable: true, returnCode: "EVE_PACKAGE_READY" },
      nodeImage: DEFAULT_EVE_NODE_IMAGE,
      discardPackagingImage: async () => {},
    } as Awaited<ReturnType<typeof buildEveCandidate>>;
  });
});

const shippedEntry = async () => (await import("../../dist/eve-aws-entry.js")).EVE_AWS_ENTRY_SOURCE;

export async function transaction(selected = transactionConfig, entry: "stub" | "shipped" = "stub") {
  const { root, settings } = await fixture();
  await writeFile(join(root, "aws.json"), JSON.stringify(selected));
  const aws = awsTransactionFixture({ projectRoot: root, environment: "preview", name: "fixture" }, selected);
  const state = join(root, ".eden/eve-deploy/providers/aws/targets/preview-fixture");
  const current = join(state, "CURRENT");
  const dispose = vi.fn(async () => {});
  const healthy = vi.fn(async () => true);
  const cname = vi.fn(async (): Promise<string[]> => []);
  const provider: NonNullable<AwsCliDependencies["provider"]> = (config, options) =>
    createAwsProvider(config, options, { api: aws.api, clock: aws.clock, engine: async () => engine,
      entry: entry === "shipped" ? shippedEntry : async () => "process.exit(0)", serving: { healthy, cname } });
  vi.mocked(prepareAwsRuntime).mockImplementation(async (_request, _built, _engine, _runtime, release) => {
    const archive = transactionArchive(release);
    return {
      ...evidence, imageId: archive.configDigest, imageDigest: archive.configDigest, imageReference: archive.configDigest,
      cleanup: { ...evidence.cleanup, imageRetained: true }, archive: { ...archive, dispose: async () => {} },
      revalidate: async () => {}, dispose,
    };
  });
  const invoke = (command: "preflight" | "deploy" | "destroy") => jsonOutcome(
    [command, ...Object.entries(settings).filter(([key]) => command !== "destroy" || key !== "envFile").map(([, flag]) => flag)], provider,
  );
  const evidenceFiles = async (records: "receipts" | "terminal", include?: (path: string) => boolean): Promise<string[]> => {
    const generations = join(state, "generations");
    const directories = (await readdir(generations).catch(() => [])).sort();
    return (await Promise.all(directories.map(async (name) => {
      const folder = join(generations, name, records === "receipts" ? "receipts" : "");
      const files = (await readdir(folder).catch(() => [])).sort().filter((file) => records === "receipts" ||
        file === "intent.json" || file === "promotion.json" || file === "tombstone.json" || file === "abort.json" ||
        file === "not-landed.json" || file === "rolled-back.json");
      const paths = files.map((file) => join(folder, file));
      return Promise.all((include === undefined ? paths : paths.filter(include)).map((path) => readFile(path, "utf8")));
    }))).flat();
  };
  return { aws, root, state, current, dispose, healthy, cname, invoke, evidenceFiles, provider, settings };
}

export type Transaction = Awaited<ReturnType<typeof transaction>>;

export const phases = (txn: Transaction) => txn.aws.writes.map(({ phase }) => phase);

// The CURRENT pointer's target, or null only when lstat proves the path absent (exact ENOENT). A regular file or an
// unreadable path fails the assertion; a dangling link returns its target.
export async function currentPointer(path: string): Promise<string | null> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (info === null) return null;
  if (!info.isSymbolicLink()) throw new Error("CURRENT is not a symbolic link");
  return await readlink(path);
}

export async function transactionWithLostReplies() {
  const txn = await transaction();
  const { aws } = txn;
  for (const action of ["create", "candidate", "activate", "quiesce", "CompleteLayerUpload", "PutImage", "PutSecretValue",
    "connectivity", "migration", "BatchDeleteImage", "DeleteStack"]) aws.control.lose.add(action);
  aws.control.drainDelay = 1_000;
  const seenRequests = new Set<string>();
  aws.control.mutation = async (phase, action, input) => {
    const { SecretString, ...fields } = input;
    if (phase === "PutSecretValue") {
      expect(JSON.parse(String(SecretString))).toEqual({ MODEL_KEY: canary, WORKFLOW_POSTGRES_URL: dbUrl });
      expect(input.SecretId).toBe(aws.secretArn);
    } else expect(SecretString).toBeUndefined();
    expect(JSON.stringify(fields)).not.toContain(canary);
    expect(JSON.stringify(fields)).not.toContain(password);
    const request = (await txn.evidenceFiles("receipts", (path) => {
      if (!path.endsWith("-request.json") || seenRequests.has(path)) return false;
      seenRequests.add(path);
      return true;
    })).map((text) => JSON.parse(text) as AwsData).filter((item) => item.action === action);
    const token = input.ClientRequestToken ?? input.clientToken;
    expect(request.some((item) => token === undefined || item.requestToken === token)).toBe(true);
  };
  return txn;
}
