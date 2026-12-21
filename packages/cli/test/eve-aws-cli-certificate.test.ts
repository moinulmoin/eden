import { lstat } from "node:fs/promises";
import { expect, test } from "vitest";

import type { AwsData } from "../src/eve-aws-api.js";
import { canary, invoke, phases, prepareAwsRuntime, transaction } from "./fixtures/aws-cli.js";

const unsupported: ReadonlyArray<readonly [string, AwsData]> = [
  ["an imported public certificate", { Type: "IMPORTED" }],
  ["a private certificate", { Type: "PRIVATE" }],
  ["a missing certificate type", { Type: undefined }],
  ["an unknown certificate type", { Type: canary }],
  ["an Amazon N2 certificate", { RootHierarchyType: "N2_AMAZON_MANAGED", CertificateUsage: "CLIENT_AND_SERVER_AUTH" }],
  ["an SFG2 N2 certificate", { RootHierarchyType: "N2_SFG2_AMAZON_MANAGED", CertificateUsage: "CLIENT_AND_SERVER_AUTH" }],
  ["a client-only N2 certificate", { RootHierarchyType: "N2_AMAZON_MANAGED", CertificateUsage: "CLIENT_AUTH_ONLY" }],
  ["an unknown root hierarchy", { RootHierarchyType: canary }],
  ["a null root hierarchy", { RootHierarchyType: null }],
  ["a private authority on an Amazon-issued certificate", { CertificateAuthorityArn: canary }],
  ["an unexpected usage profile", { CertificateUsage: canary }],
  ["missing server usage evidence", { ExtendedKeyUsages: undefined }],
  ["client-only extended usage", { ExtendedKeyUsages: [{ Name: "TLS_WEB_CLIENT_AUTHENTICATION", OID: "1.3.6.1.5.5.7.3.2" }] }],
  ["a mismatched server usage OID", { ExtendedKeyUsages: [{ Name: "TLS_WEB_SERVER_AUTHENTICATION", OID: "1.3.6.1.5.5.7.3.2" }] }],
  ["a non-ACM server usage name", { ExtendedKeyUsages: [{ Name: "SERVER_AUTH", OID: "1.3.6.1.5.5.7.3.1" }] }],
];

test.each(unsupported.flatMap(([label, metadata]) => (["preflight", "deploy"] as const)
  .map((command) => [label, command, metadata] as const)))(
  "refuses %s before the first %s write", async (_label, command, metadata) => {
    const txn = await transaction();
    txn.aws.control.readback = async (action, _request, original) => {
      const reply = await original();
      return action === "DescribeCertificate"
        ? { ...reply, Certificate: { ...reply.Certificate as AwsData, ...metadata } }
        : reply;
    };
    const outcome = await txn.invoke(command);
    expect(outcome.code).toBe(1);
    expect(outcome.result).toMatchObject({ ok: false,
      checks: expect.arrayContaining([expect.objectContaining({ id: "AWS-NETWORK", status: "failed" })]),
      error: { code: "EVE_AWS_CERTIFICATE_UNSUPPORTED",
        remediation: expect.stringContaining("Request a public Amazon-issued ACM certificate for the configured hostname") },
    });
    expect(txn.aws.writes).toEqual([]);
    expect(prepareAwsRuntime).not.toHaveBeenCalled();
    await expect(lstat(txn.targetFile)).rejects.toHaveProperty("code", "ENOENT");
  },
);

test.each(unsupported.slice(0, 2))("explains the public ACM limit for %s in text", async (_label, metadata) => {
  const txn = await transaction();
  txn.aws.control.readback = async (action, _request, original) => {
    const reply = await original();
    return action === "DescribeCertificate"
      ? { ...reply, Certificate: { ...reply.Certificate as AwsData, ...metadata } }
      : reply;
  };
  const outcome = await invoke(["preflight", ...Object.values(txn.settings)], txn.provider);
  expect(outcome.code).toBe(1);
  expect(outcome.stdout).toEqual([]);
  const stderr = outcome.stderr.join("");
  expect(stderr).toContain("EVE_AWS_CERTIFICATE_UNSUPPORTED");
  expect(stderr).toContain("Request a public Amazon-issued ACM certificate for the configured hostname");
  expect(stderr).toContain("rerun eden preflight --target aws");
  expect(stderr).not.toContain(canary);
  expect(txn.aws.writes).toEqual([]);
});

test.each([
  ["imported", { Type: "IMPORTED" }],
  ["private", { Type: "PRIVATE" }],
  ["N2", { RootHierarchyType: "N2_AMAZON_MANAGED", CertificateUsage: "CLIENT_AND_SERVER_AUTH" }],
  ["unknown", { Type: canary }],
] as const)("keeps the serving release when %s trust metadata appears at the pre-quiesce recheck", async (_label, metadata) => {
  const txn = await transaction();
  const { aws } = txn;
  expect((await txn.invoke("deploy")).result.ok).toBe(true);
  const recorded = (await txn.targetState())?.lastDeployment;
  const nonce = aws.nonce;
  const start = aws.writes.length;
  let descriptions = 0;
  aws.control.readback = async (action, _request, original) => {
    const reply = await original();
    if (action !== "DescribeCertificate" || ++descriptions === 1) return reply;
    return { ...reply, Certificate: { ...reply.Certificate as AwsData, ...metadata } };
  };
  const outcome = await txn.invoke("deploy");
  expect(outcome.code).toBe(1);
  expect(outcome.result).toMatchObject({ ok: false,
    error: { code: "EVE_AWS_CERTIFICATE_UNSUPPORTED",
      remediation: expect.stringContaining("Request a public Amazon-issued ACM certificate for the configured hostname") },
  });
  expect(descriptions).toBe(2);
  // The recheck stops the update before any stack change: the image publication and secret staging precede the
  // quiesce by design, so only the staged secret version is new, and the serving release is never touched.
  expect(phases(txn).slice(start)).toEqual(["PutSecretValue"]);
  expect(aws.nonce).toBe(nonce);
  expect(aws.desired).toBe(1);
  expect((await txn.targetState())?.lastDeployment).toEqual(recorded);
  expect((await txn.invoke("destroy")).result).toMatchObject({ ok: true, status: "destroyed" });
  expect(descriptions).toBe(2);
});
