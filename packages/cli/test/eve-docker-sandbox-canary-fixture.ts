import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import {
  DOCKER_SANDBOX_CANARY_BINDING, DOCKER_SANDBOX_CANARY_HELPER, DOCKER_SANDBOX_CANARY_METADATA,
  type DockerSandboxCanaryBuild,
} from "../src/eve-docker-sandbox-canary.js";
import type { DockerSandboxSelection } from "../src/eve-docker-sandbox-build.js";

export async function writeCanaryMetadata(root: string, selection: DockerSandboxSelection): Promise<DockerSandboxCanaryBuild> {
  const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
  const manifestPath = join(root, ".output/.eve/compile/compiled-agent-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.sandbox.exportName = "default";
  const manifestBytes = JSON.stringify(manifest);
  await writeFile(manifestPath, manifestBytes);
  const preparedBytes = await readFile(join(root, ".output/.eve/compile/sandbox-prepared-artifacts.json"));
  const artifact = JSON.parse(preparedBytes.toString()).entries[0].artifact;
  const sourcePath = posix.relative(manifest.appRoot, manifest.bindings[manifest.sandbox.sourceId].backing.sourcePath);
  const source = await readFile(join(root, sourcePath));
  const descriptor = await readFile(join(root, `.eve/sandbox-cache/eden-docker/templates/${artifact.templateKey}/descriptor.json`));
  const binding = "export const environment = {};\nexport default {};\n";
  const helper = await readFile(new URL("../sandbox-docker/canary.mjs", import.meta.url));
  await writeFile(join(root, DOCKER_SANDBOX_CANARY_BINDING), binding);
  await writeFile(join(root, DOCKER_SANDBOX_CANARY_HELPER), helper);
  const metadata = {
    version: 1, nodeId: "__root__", provider: "eden-docker", protocol: 1,
    providerVersion: selection.providerVersion, egress: selection.egress,
    sourceId: manifest.sandbox.sourceId, sourcePath, exportName: "default", environmentExportName: "environment",
    revisionHash: createHash("sha256").update("sandbox-source\0").update(source).digest("hex"),
    manifestSha256: digest(manifestBytes), preparedSha256: digest(preparedBytes),
    artifactSha256: digest(JSON.stringify(artifact)), descriptorSha256: digest(descriptor),
    templateKey: artifact.templateKey, bindingSha256: digest(binding), helperSha256: digest(helper),
  } as const;
  const bytes = `${JSON.stringify(metadata)}\n`;
  await writeFile(join(root, DOCKER_SANDBOX_CANARY_METADATA), bytes);
  return { metadata, metadataSha256: digest(bytes) };
}
