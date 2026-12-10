import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { expect, test } from "vitest";

import { prepareAwsImageArchive } from "../src/eve-aws-image.js";

type TarEntry = readonly [path: string, bytes: Buffer, type?: string, declaredSize?: number];

function tar(entries: readonly TarEntry[]): Buffer {
  return Buffer.concat([
    ...entries.flatMap(([path, bytes, type = "0", size = bytes.length]) => {
      const header = Buffer.alloc(512);
      header.write(path);
      header.write("0000600\0", 100);
      header.write("0000000\0", 108);
      header.write("0000000\0", 116);
      header.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
      header.write("00000000000\0", 136);
      header.fill(32, 148, 156);
      header.write(type, 156);
      header.write("ustar\0", 257);
      header.write("00", 263);
      header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148);
      return [header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512)];
    }),
    Buffer.alloc(1024),
  ]);
}

function digest(bytes: Buffer | string): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function config(diffIds: readonly string[], architecture = "amd64"): Buffer {
  return Buffer.from(`${JSON.stringify({ os: "linux", architecture, rootfs: { type: "layers", diff_ids: diffIds } }, null, 2)}\n`);
}

async function withArchive(bytes: Buffer, check: (path: string, directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "eden-aws-save-fixture-"));
  try {
    const path = join(directory, "fixture-do-not-print.tar");
    await writeFile(path, bytes, { mode: 0o600 });
    await check(path, directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const first = tar([["first", Buffer.from("first layer")]]);
const second = tar([["second", Buffer.from("second layer")]]);
const gzip = gzipSync(second);

test("prepares deterministic Docker v2 publication of the exact config and ordered DiffIDs", async () => {
  const configBytes = config([digest(first), digest(second), digest(first)]);
  const imageId = digest(configBytes);
  const configPath = `blobs/sha256/${imageId.slice(7)}`;
  const firstPath = `blobs/sha256/${digest(first).slice(7)}`;
  const secondPath = `blobs/sha256/${digest(gzip).slice(7)}`;
  const bytes = tar([
    ["blobs/", Buffer.alloc(0), "5"],
    ["blobs/sha256/", Buffer.alloc(0), "5"],
    [secondPath, gzip],
    [configPath, configBytes],
    [firstPath, first],
    ["manifest.json", Buffer.from(JSON.stringify([{ Config: configPath, RepoTags: null, Layers: [firstPath, secondPath, firstPath] }]))],
  ]);
  await withArchive(bytes, async (path, directory) => {
    const artifact = await prepareAwsImageArchive(path, imageId);
    try {
      const repeat = await prepareAwsImageArchive(path, imageId);
      try {
        expect(repeat.manifest).toBe(artifact.manifest);
        expect(repeat.digest).toBe(artifact.digest);
      } finally {
        await repeat.dispose();
      }
      await writeFile(path, Buffer.alloc(0));
      const [configBlob, firstBlob, secondBlob] = artifact.blobs;
      if (!configBlob || !firstBlob || !secondBlob) throw new Error("Expected one config and two unique layer blobs");
      expect(artifact.blobs).toHaveLength(3);
      expect(artifact.configDigest).toBe(imageId);
      expect(await configBlob.read(0, configBlob.size)).toEqual(configBytes);
      const compressed = Buffer.concat([await firstBlob.read(0, 9), await firstBlob.read(9, firstBlob.size - 9)]);
      expect(gunzipSync(compressed)).toEqual(first);
      expect(await secondBlob.read(0, secondBlob.size)).toEqual(gzip);
      const firstLayer = { mediaType: "application/vnd.docker.image.rootfs.diff.tar.gzip", digest: digest(compressed), size: compressed.length };
      const secondLayer = { mediaType: firstLayer.mediaType, digest: digest(gzip), size: gzip.length };
      const manifest = JSON.stringify({
        schemaVersion: 2, mediaType: "application/vnd.docker.distribution.manifest.v2+json",
        config: { mediaType: "application/vnd.docker.container.image.v1+json", digest: imageId, size: configBytes.length },
        layers: [firstLayer, secondLayer, firstLayer],
      });
      expect(artifact.manifest).toBe(manifest);
      expect(artifact.digest).toBe(digest(manifest));
      expect([configBlob.digest, firstBlob.digest, secondBlob.digest]).toEqual([imageId, firstLayer.digest, secondLayer.digest]);
      await expect(firstBlob.read(firstBlob.size, 1)).rejects.toMatchObject({ code: "EVE_AWS_OWNERSHIP_UNPROVEN" });
    } finally {
      await artifact.dispose();
    }
    await artifact.dispose();
    await expect(artifact.blobs[0]?.read(0, 1)).rejects.toMatchObject({ code: "EVE_AWS_ACCESS_FAILED" });
    expect(await readdir(directory)).toEqual(["fixture-do-not-print.tar"]);
  });
});

const OCI_INDEX = "application/vnd.oci.image.index.v1+json";
const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const blobPath = (bytes: Buffer) => `blobs/sha256/${digest(bytes).slice(7)}`;
const json = (value: unknown) => Buffer.from(JSON.stringify(value));

function ociManifest(configBytes: Buffer): Buffer {
  return json({
    schemaVersion: 2, mediaType: OCI_MANIFEST,
    config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: digest(configBytes), size: configBytes.length },
    layers: [{ mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", digest: digest(gzip), size: gzip.length }],
  });
}

function ociIndex(...manifests: Array<readonly [Buffer, Record<string, unknown>, Record<string, string>?]>): Buffer {
  return json({
    schemaVersion: 2, mediaType: OCI_INDEX,
    manifests: manifests.map(([bytes, platform, annotations]) => ({ mediaType: OCI_MANIFEST, digest: digest(bytes), size: bytes.length, platform, annotations })),
  });
}

const ociConfig = config([digest(second)]);
const amd64Manifest = ociManifest(ociConfig);
const attestation = json({ schemaVersion: 2, mediaType: OCI_MANIFEST, config: { digest: digest("attestation") }, layers: [] });
const attestationRow = [attestation, { os: "unknown", architecture: "unknown" }, { "vnd.docker.reference.type": "attestation-manifest" }] as const;
const containerdIndex = ociIndex([amd64Manifest, { os: "linux", architecture: "amd64" }], attestationRow);

function containerdSave(target: Buffer, blobs: readonly Buffer[], configBytes: Buffer = ociConfig): Buffer {
  return tar([
    ["blobs/", Buffer.alloc(0), "5"],
    ["blobs/sha256/", Buffer.alloc(0), "5"],
    ...[target, ...blobs, configBytes, gzip].map((bytes): TarEntry => [blobPath(bytes), bytes]),
    ["index.json", json({ schemaVersion: 2, mediaType: OCI_INDEX, manifests: [{ mediaType: OCI_INDEX, digest: digest(target), size: target.length }] })],
    ["manifest.json", json([{ Config: blobPath(configBytes), RepoTags: null, Layers: [blobPath(gzip)] }])],
    ["oci-layout", json({ imageLayoutVersion: "1.0.0" })],
  ]);
}

test.each([
  { name: "an image index digest", bytes: containerdSave(containerdIndex, [amd64Manifest, attestation]), imageId: digest(containerdIndex) },
  { name: "a manifest digest", bytes: containerdSave(amd64Manifest, []), imageId: digest(amd64Manifest) },
])("publishes the exact config of a containerd image store save whose image ID is $name", async ({ bytes, imageId }) => {
  await withArchive(bytes, async (path) => {
    const artifact = await prepareAwsImageArchive(path, imageId);
    try {
      expect(artifact.configDigest).toBe(digest(ociConfig));
      expect(JSON.parse(artifact.manifest)).toEqual({
        schemaVersion: 2, mediaType: "application/vnd.docker.distribution.manifest.v2+json",
        config: { mediaType: "application/vnd.docker.container.image.v1+json", digest: digest(ociConfig), size: ociConfig.length },
        layers: [{ mediaType: "application/vnd.docker.image.rootfs.diff.tar.gzip", digest: digest(gzip), size: gzip.length }],
      });
      expect(artifact.blobs.map((blob) => blob.digest)).toEqual([digest(ociConfig), digest(gzip)]);
    } finally {
      await artifact.dispose();
    }
  });
});

const otherConfig = config([digest(second)], "amd64").subarray(0, -1);
const otherManifest = ociManifest(otherConfig);
const arm64Manifest = ociManifest(config([digest(second)], "arm64"));
const wrongTarget = ociIndex([otherManifest, { os: "linux", architecture: "amd64" }]);
const twoTargets = ociIndex([amd64Manifest, { os: "linux", architecture: "amd64" }], [otherManifest, { os: "linux", architecture: "amd64" }]);
const armTarget = ociIndex([arm64Manifest, { os: "linux", architecture: "arm64" }], attestationRow);

test.each([
  { name: "an index whose amd64 manifest names another config", bytes: containerdSave(wrongTarget, [otherManifest]), imageId: digest(wrongTarget) },
  { name: "an index with two amd64 manifests", bytes: containerdSave(twoTargets, [amd64Manifest, otherManifest]), imageId: digest(twoTargets) },
  { name: "an index with only an arm64 manifest", bytes: containerdSave(armTarget, [arm64Manifest, attestation]), imageId: digest(armTarget) },
  { name: "a single-platform save without the image index", bytes: containerdSave(amd64Manifest, []), imageId: digest(containerdIndex) },
  { name: "an index without its manifest", bytes: containerdSave(containerdIndex, [attestation]), imageId: digest(containerdIndex) },
  {
    name: "an index blob that does not match its digest",
    bytes: tar([[blobPath(containerdIndex), wrongTarget], [blobPath(amd64Manifest), amd64Manifest], [blobPath(ociConfig), ociConfig], [blobPath(gzip), gzip],
      ["manifest.json", json([{ Config: blobPath(ociConfig), Layers: [blobPath(gzip)] }])]]),
    imageId: digest(containerdIndex),
  },
])("rejects a containerd image store save with $name", async ({ bytes, imageId }) => {
  await withArchive(bytes, async (path, directory) => {
    const result = prepareAwsImageArchive(path, imageId);
    await expect(result).rejects.toMatchObject({ name: "EveCliError", source: "aws", code: "EVE_AWS_OWNERSHIP_UNPROVEN", remediation: expect.any(String) });
    expect(await readdir(directory)).toEqual(["fixture-do-not-print.tar"]);
  });
});

const singleConfig = config([digest(first)]);
const configPath = "image.json";
const layerPath = "layer/layer.tar";
const manifestRow = { Config: configPath, Layers: [layerPath] };

function imageEntries(configBytes: Buffer = singleConfig, layerBytes: Buffer = first, manifest: Buffer = Buffer.from(JSON.stringify([manifestRow]))): TarEntry[] {
  return [["manifest.json", manifest], [configPath, configBytes], [layerPath, layerBytes]];
}

test.each([
  { name: "a second manifest image", entries: imageEntries(singleConfig, first, Buffer.from(JSON.stringify([manifestRow, manifestRow]))) },
  { name: "a duplicate tar path", entries: [...imageEntries(), ...imageEntries()] },
  { name: "a traversing tar path", entries: [...imageEntries(), ["../fixture-do-not-print", Buffer.alloc(0)]] },
  { name: "a tar symlink", entries: [...imageEntries(), ["unexpected", Buffer.alloc(0), "2"]] },
  { name: "a tar file also used as a directory", entries: [...imageEntries(), ["layer", Buffer.alloc(0)]] },
  { name: "a tar size exceeding the available bytes", entries: [...imageEntries(), ["oversized", Buffer.alloc(0), "0", 1024 * 1024]] },
  { name: "a missing layer", entries: imageEntries().slice(0, 2) },
  { name: "a wrong image ID", entries: imageEntries(), imageId: digest("fixture-do-not-print") },
  { name: "an arm64 image", entries: imageEntries(config([digest(first)], "arm64")), imageId: digest(config([digest(first)], "arm64")) },
  { name: "a mismatched layer count", entries: imageEntries(config([])), imageId: digest(config([])) },
  { name: "a wrong uncompressed DiffID", entries: imageEntries(singleConfig, second) },
  { name: "a wrong gzip DiffID", entries: imageEntries(singleConfig, gzip) },
  { name: "a truncated gzip layer", entries: imageEntries(singleConfig, gzipSync(first).subarray(0, -1)) },
  {
    name: "a duplicate decoded JSON key",
    entries: imageEntries(singleConfig, first, Buffer.from('[{"Config":"fixture-do-not-print","\\u0043onfig":"image.json","Layers":["layer/layer.tar"]}]')),
  },
  { name: "malformed JSON", entries: imageEntries(singleConfig, first, Buffer.from("fixture-do-not-print")) },
] satisfies Array<{ name: string; entries: TarEntry[]; imageId?: string }>)("rejects $name without leaking source bytes or paths", async ({ entries, imageId }) => {
  await withArchive(tar(entries), async (path, directory) => {
    const result = prepareAwsImageArchive(path, imageId ?? digest(singleConfig));
    await expect(result).rejects.toMatchObject({ name: "EveCliError", source: "aws", code: "EVE_AWS_OWNERSHIP_UNPROVEN", remediation: expect.any(String) });
    await expect(result).rejects.not.toThrow("fixture-do-not-print");
    expect(await readdir(directory)).toEqual(["fixture-do-not-print.tar"]);
  });
});

test("rejects nonzero data after the tar terminator", async () => {
  const bytes = Buffer.concat([tar(imageEntries()), Buffer.alloc(512, 1)]);
  await withArchive(bytes, async (path) => {
    await expect(prepareAwsImageArchive(path, digest(singleConfig))).rejects.toMatchObject({ code: "EVE_AWS_OWNERSHIP_UNPROVEN" });
  });
});

test("does not follow a symlink to an otherwise valid Docker save archive", async () => {
  await withArchive(tar(imageEntries()), async (path, directory) => {
    const alias = join(directory, "alias.tar");
    await symlink(path, alias);
    const result = prepareAwsImageArchive(alias, digest(singleConfig));
    await expect(result).rejects.toMatchObject({ code: "EVE_AWS_ACCESS_FAILED" });
    await expect(result).rejects.not.toThrow("alias.tar");
  });
});
