import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { mkdtemp, open, rm, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { constants as zlibConstants, createGunzip, createGzip } from "node:zlib";

import { AWS_DIGEST, awsFailure } from "./eve-aws-contract.js";
import { EveCliError } from "./eve.js";

const TAR_BLOCK = 512;
const MAX_ENTRIES = 16_384;
const MAX_METADATA = 4 * 1024 * 1024;
const MAX_LAYERS = 1_024;
const MAX_BLOB_READ = 20 * 1024 * 1024;
const CHUNK = 1024 * 1024;
const MANIFEST_TYPE = "application/vnd.docker.distribution.manifest.v2+json";
const CONFIG_TYPE = "application/vnd.docker.container.image.v1+json";
const LAYER_TYPE = "application/vnd.docker.image.rootfs.diff.tar.gzip";
const SAVE_MANIFEST_FIELDS = new Set(["Config", "Layers", "RepoTags", "Parent", "LayerSources"]);
const INDEX_TYPES = new Set(["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json"]);
const IMAGE_TYPES = new Set(["application/vnd.oci.image.manifest.v1+json", MANIFEST_TYPE]);

interface Slice {
  readonly offset: number;
  readonly size: number;
}

export interface AwsImageBlob {
  readonly digest: string;
  readonly size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

export interface AwsImageArchive {
  readonly configDigest: string;
  readonly digest: string;
  readonly manifest: string;
  readonly blobs: readonly AwsImageBlob[];
  dispose(): Promise<void>;
}

function invalid(message: string): never {
  throw awsFailure("EVE_AWS_OWNERSHIP_UNPROVEN", message);
}

async function readBytes(file: FileHandle, offset: number, length: number): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await file.read(bytes, done, length - done, offset + done);
    if (bytesRead === 0) invalid("The Docker image archive or its staged image data is truncated.");
    done += bytesRead;
  }
  return bytes;
}

async function writeBytes(file: FileHandle, offset: number, bytes: Buffer): Promise<void> {
  let done = 0;
  while (done < bytes.length) {
    const { bytesWritten } = await file.write(bytes, done, bytes.length - done, offset + done);
    if (bytesWritten === 0) throw awsFailure("EVE_AWS_ACCESS_FAILED", "The verified AWS image data could not be staged.");
    done += bytesWritten;
  }
}

function tarText(field: Buffer): string {
  const end = field.indexOf(0);
  if (end !== -1 && field.subarray(end).some((byte) => byte !== 0)) invalid("The Docker image archive has an invalid tar name.");
  return field.toString("latin1", 0, end === -1 ? field.length : end);
}

function tarNumber(field: Buffer): number {
  const digits = /^ *([0-7]+) +$/u.exec(field.toString("latin1").replaceAll("\0", " "))?.[1];
  if (digits === undefined) invalid("The Docker image archive has an invalid tar size or checksum.");
  return Number.parseInt(digits, 8);
}

async function indexArchive(file: FileHandle, size: number): Promise<Map<string, Slice | null>> {
  const entries = new Map<string, Slice | null>();
  let offset = 0;
  while (offset < size) {
    const header = await readBytes(file, offset, TAR_BLOCK);
    if (header.every((byte) => byte === 0)) break;
    if (entries.size >= MAX_ENTRIES || header.toString("latin1", 257, 263) !== "ustar\0" ||
        header.toString("latin1", 263, 265) !== "00") invalid("The Docker image archive has an unsupported tar header.");
    const checksum = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
    if (tarNumber(header.subarray(148, 156)) !== checksum) invalid("The Docker image archive has an invalid tar checksum.");

    const type = header.toString("latin1", 156, 157);
    const directory = type === "5";
    const length = tarNumber(header.subarray(124, 136));
    if ((directory ? length !== 0 : type !== "\0" && type !== "0") || header.subarray(157, 257).some((byte) => byte !== 0)) {
      invalid("The Docker image archive contains an unsupported tar entry.");
    }
    const prefix = tarText(header.subarray(345, 500));
    const leaf = tarText(header.subarray(0, 100));
    const path = `${prefix === "" ? "" : `${prefix}/`}${directory && leaf.endsWith("/") ? leaf.slice(0, -1) : leaf}`;
    if (leaf === "" || path.split("/").some((segment) => segment === "" || segment === "." || segment === ".." || /[^A-Za-z0-9._-]/u.test(segment)) ||
        entries.has(path)) invalid("The Docker image archive contains an unsafe or duplicate tar path.");

    offset += TAR_BLOCK;
    const padding = (TAR_BLOCK - length % TAR_BLOCK) % TAR_BLOCK;
    if (length > size - offset - padding) invalid("The Docker image archive has a truncated tar entry.");
    entries.set(path, directory ? null : { offset, size: length });
    offset += length;
    if (padding !== 0 && (await readBytes(file, offset, padding)).some((byte) => byte !== 0)) {
      invalid("The Docker image archive has invalid tar padding.");
    }
    offset += padding;
  }
  const trailer = size - offset;
  if (trailer < 2 * TAR_BLOCK || trailer > 64 * TAR_BLOCK ||
      (await readBytes(file, offset + TAR_BLOCK, trailer - TAR_BLOCK)).some((byte) => byte !== 0)) {
    invalid("The Docker image archive has an invalid tar terminator.");
  }
  for (const path of entries.keys()) {
    for (let separator = path.indexOf("/"); separator !== -1; separator = path.indexOf("/", separator + 1)) {
      if (entries.get(path.slice(0, separator))) invalid("The Docker image archive uses a tar file as a directory.");
    }
  }
  return entries;
}

async function metadata(file: FileHandle, entry: Slice | null | undefined): Promise<Buffer> {
  if (!entry || entry.size === 0 || entry.size > MAX_METADATA) invalid("The Docker image archive has missing or oversized image metadata.");
  return readBytes(file, entry.offset, entry.size);
}

function parseMetadata(bytes: Buffer): unknown {
  let text: string;
  let data: unknown;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    data = JSON.parse(text);
  } catch {
    invalid("The Docker image archive metadata must be UTF-8 JSON.");
  }
  const objects: Set<string>[] = [];
  for (const [token, colon] of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"(\s*:)?|[{}]/gu)) {
    if (token === "{") objects.push(new Set());
    else if (token === "}") objects.pop();
    else if (colon !== undefined) {
      const key: string = JSON.parse(token.slice(0, -colon.length));
      const keys = objects.at(-1);
      if (keys?.has(key)) invalid("The Docker image archive metadata contains a duplicate JSON key.");
      keys?.add(key);
    }
  }
  return data;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function proveImageTarget(archive: FileHandle, entries: Map<string, Slice | null>, imageId: string, configDigest: string) {
  const blob = async (digest: unknown) => {
    const entry = typeof digest === "string" && AWS_DIGEST.test(digest) ? entries.get(`blobs/sha256/${digest.slice(7)}`) : undefined;
    if (!entry) invalid("The Docker image archive does not contain the image index or manifest named by the exact image ID.");
    const bytes = await metadata(archive, entry);
    if (`sha256:${createHash("sha256").update(bytes).digest("hex")}` !== digest) invalid("A Docker image archive blob does not match its digest.");
    const value = parseMetadata(bytes);
    return isRecord(value) ? value : invalid("The Docker image archive has an invalid image index or manifest.");
  };
  let target = await blob(imageId);
  if (INDEX_TYPES.has(target.mediaType as string)) {
    const images = (Array.isArray(target.manifests) ? target.manifests as unknown[] : []).filter((descriptor): descriptor is Record<string, unknown> => {
      if (!isRecord(descriptor) || !isRecord(descriptor.platform)) return false;
      const { os, architecture, variant } = descriptor.platform;
      return os === "linux" && architecture === "amd64" && (variant === undefined || variant === "" || variant === "v1") &&
        !(isRecord(descriptor.annotations) && Object.hasOwn(descriptor.annotations, "vnd.docker.reference.type"));
    });
    if (images.length !== 1 || !IMAGE_TYPES.has(images[0]!.mediaType as string)) {
      invalid("The Docker image index does not name exactly one linux/amd64 image manifest.");
    }
    target = await blob(images[0]!.digest);
  }
  if (!IMAGE_TYPES.has(target.mediaType as string) || !isRecord(target.config) || target.config.digest !== configDigest) {
    invalid("The Docker image archive config does not match the exact image ID.");
  }
}

async function stageLayer(archive: FileHandle, entry: Slice, storage: FileHandle, offset: number, diffId: string) {
  const signature = await readBytes(archive, entry.offset, Math.min(2, entry.size));
  const gzip = signature[0] === 0x1f && signature[1] === 0x8b;
  const digest = createHash("sha256");
  const diff = createHash("sha256");
  let size = 0;
  async function stage(bytes: Buffer): Promise<void> {
    if (!Number.isSafeInteger(offset + size + bytes.length)) invalid("The staged AWS image exceeds the supported file size.");
    await writeBytes(storage, offset + size, bytes);
    digest.update(bytes);
    size += bytes.length;
  }
  async function* source() {
    for (let at = 0; at < entry.size;) {
      const bytes = await readBytes(archive, entry.offset + at, Math.min(CHUNK, entry.size - at));
      if (gzip) await stage(bytes);
      else diff.update(bytes);
      yield bytes;
      at += bytes.length;
    }
  }
  const codec = gzip ? createGunzip({ chunkSize: CHUNK }) : createGzip({ chunkSize: CHUNK, level: zlibConstants.Z_BEST_SPEED });
  try {
    await pipeline(source(), codec, async (chunks) => {
      for await (const bytes of chunks) {
        if (gzip) diff.update(bytes);
        else await stage(bytes);
      }
    });
  } catch (error: unknown) {
    if (gzip && isRecord(error) && (error.code === "Z_DATA_ERROR" || error.code === "Z_BUF_ERROR")) {
      invalid("The Docker image archive contains an invalid gzip layer.");
    }
    throw error;
  }
  if ((gzip && codec.bytesWritten !== entry.size) || `sha256:${diff.digest("hex")}` !== diffId) {
    invalid("A Docker image archive layer does not match its config DiffID.");
  }
  return { mediaType: LAYER_TYPE, digest: `sha256:${digest.digest("hex")}`, size };
}

export async function prepareAwsImageArchive(archivePath: string, imageId: string): Promise<AwsImageArchive> {
  if (!AWS_DIGEST.test(imageId)) invalid("AWS image publication requires an exact Docker image ID.");
  let source: FileHandle | undefined;
  let staged: FileHandle | undefined;
  let temporary: string | undefined;
  try {
    const archive = source = await open(archivePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const stat = await archive.stat({ bigint: true });
    const archiveSize = Number(stat.size);
    if (!stat.isFile() || !Number.isSafeInteger(archiveSize) || archiveSize < 2 * TAR_BLOCK || archiveSize % TAR_BLOCK !== 0) {
      invalid("AWS image publication requires a regular Docker image archive with a valid tar size.");
    }
    const entries = await indexArchive(archive, archiveSize);
    const images = parseMetadata(await metadata(archive, entries.get("manifest.json")));
    if (!Array.isArray(images) || images.length !== 1 || !isRecord(images[0])) invalid("The Docker image archive must describe exactly one image.");
    const { Config: configPath, Layers: layers, RepoTags, Parent, LayerSources } = images[0];
    if (Object.keys(images[0]).some((key) => !SAVE_MANIFEST_FIELDS.has(key)) || typeof configPath !== "string" ||
        configPath === "manifest.json" || !Array.isArray(layers) || layers.length > MAX_LAYERS ||
        (RepoTags != null && (!Array.isArray(RepoTags) || RepoTags.some((tag: unknown) => typeof tag !== "string"))) ||
        (Parent !== undefined && (typeof Parent !== "string" || !AWS_DIGEST.test(Parent))) ||
        (LayerSources !== undefined && !isRecord(LayerSources))) {
      invalid("The Docker image archive has invalid image config or layer references.");
    }
    const configBytes = await metadata(archive, entries.get(configPath));
    const configDigest = `sha256:${createHash("sha256").update(configBytes).digest("hex")}`;
    if (configDigest !== imageId) await proveImageTarget(archive, entries, imageId, configDigest);
    const config = parseMetadata(configBytes);
    if (!isRecord(config) || config.os !== "linux" || config.architecture !== "amd64" ||
        (config.variant !== undefined && config.variant !== "" && config.variant !== "v1") ||
        Object.keys(config).some((key) => {
          const field = key.toUpperCase().toLowerCase();
          return key !== field && ["os", "architecture", "variant", "rootfs"].includes(field);
        })) {
      invalid("The Docker image archive config must describe a linux/amd64 image.");
    }
    const rootfs = config.rootfs;
    if (!isRecord(rootfs) || rootfs.type !== "layers" || !Array.isArray(rootfs.diff_ids) || rootfs.diff_ids.length !== layers.length ||
        Object.keys(rootfs).some((key) => key !== "type" && key !== "diff_ids")) {
      invalid("The Docker image archive config has invalid root filesystem DiffIDs.");
    }
    const diffIds: readonly unknown[] = rootfs.diff_ids;
    const sources = layers.map((path: unknown, index) => {
      const diffId = diffIds[index];
      if (typeof diffId !== "string" || !AWS_DIGEST.test(diffId)) invalid("The Docker image archive config has an invalid layer DiffID.");
      const entry = typeof path === "string" && path !== configPath && path !== "manifest.json" ? entries.get(path) : undefined;
      if (typeof path !== "string" || !entry || entry.size === 0) invalid("The Docker image archive has a missing or invalid layer entry.");
      return { path, entry, diffId };
    });

    const directory = temporary = await mkdtemp(join(dirname(archivePath), ".eden-aws-image-"));
    const storage = staged = await open(join(directory, "blobs"), "wx+", 0o600);
    await writeBytes(storage, 0, configBytes);
    let nextOffset = configBytes.length;
    const slices = new Map<string, Slice>([[configDigest, { offset: 0, size: configBytes.length }]]);
    const verified = new Map<string, { diffId: string; descriptor: Awaited<ReturnType<typeof stageLayer>> }>();
    const descriptors = [];
    for (const { path, entry, diffId } of sources) {
      const previous = verified.get(path);
      if (previous) {
        if (previous.diffId !== diffId) invalid("The Docker image archive has conflicting DiffIDs for the same layer entry.");
        descriptors.push(previous.descriptor);
        continue;
      }
      const descriptor = await stageLayer(archive, entry, storage, nextOffset, diffId);
      verified.set(path, { descriptor, diffId });
      if (!slices.has(descriptor.digest)) slices.set(descriptor.digest, { offset: nextOffset, size: descriptor.size });
      nextOffset += descriptor.size;
      descriptors.push(descriptor);
    }
    const after = await archive.stat({ bigint: true });
    if (stat.size !== after.size || stat.mtimeNs !== after.mtimeNs || stat.ctimeNs !== after.ctimeNs) {
      invalid("The Docker image archive changed during verification.");
    }
    await archive.close();

    const manifest = JSON.stringify({
      schemaVersion: 2, mediaType: MANIFEST_TYPE,
      config: { mediaType: CONFIG_TYPE, digest: configDigest, size: configBytes.length }, layers: descriptors,
    });
    let disposal: Promise<void> | undefined;
    return {
      configDigest, digest: `sha256:${createHash("sha256").update(manifest).digest("hex")}`, manifest,
      blobs: Array.from(slices, ([digest, slice]) => ({
        digest, size: slice.size,
        async read(offset: number, length: number) {
          if (disposal) throw awsFailure("EVE_AWS_ACCESS_FAILED", "The verified AWS image data has been disposed.");
          if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0 ||
              length > MAX_BLOB_READ || length > slice.size - offset) invalid("The AWS image blob read is outside a valid upload range.");
          try {
            return await readBytes(storage, slice.offset + offset, length);
          } catch {
            throw awsFailure("EVE_AWS_ACCESS_FAILED", "The verified AWS image data could not be read.");
          }
        },
      })),
      dispose() {
        return disposal ??= storage.close().finally(() => rm(directory, { recursive: true, force: true })).catch(() => {
          throw awsFailure("EVE_AWS_ACCESS_FAILED", "The staged AWS image data could not be removed.");
        });
      },
    };
  } catch (error: unknown) {
    await Promise.allSettled([source?.close(), staged?.close()]);
    if (temporary !== undefined) await rm(temporary, { recursive: true, force: true }).catch(() => {});
    if (error instanceof EveCliError) throw error;
    throw awsFailure("EVE_AWS_ACCESS_FAILED", "The Docker image archive could not be read or staged for AWS publication.");
  }
}
