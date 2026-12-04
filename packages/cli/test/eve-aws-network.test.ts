import type { CertificateDetail } from "@aws-sdk/client-acm";
import { expect, test, vi } from "vitest";

import type { AwsConfig } from "../src/eve-aws-config.js";
import { verifyAwsNetwork } from "../src/eve-aws-network.js";

const config: AwsConfig = {
  account: "123456789012",
  region: "us-east-1",
  vpc: "vpc-11223344",
  subnets: ["subnet-11223344", "subnet-55667788"],
  hostname: "eve.example.test",
  certificateArn: "arn:aws:acm:us-east-1:123456789012:certificate/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
};
const clientConfig = { ...config, dbSecurityGroup: "sg-11223344" };
const now = Date.UTC(2026, 11, 3);
const vpc = { VpcId: config.vpc, OwnerId: config.account, State: "available" };
const first = {
  SubnetId: config.subnets[0], VpcId: config.vpc, State: "available", CidrBlock: "10.0.0.0/24",
  AvailabilityZone: "us-east-1a", AvailabilityZoneId: "use1-az1",
};
const second = {
  ...first, SubnetId: config.subnets[1], CidrBlock: "10.0.1.0/24",
  AvailabilityZone: "us-east-1b", AvailabilityZoneId: "use1-az2",
};
const gatewayId = "igw-11223344";
const gateway = { InternetGatewayId: gatewayId, Attachments: [{ VpcId: config.vpc, State: "available" }] };
const publicRoute = { DestinationCidrBlock: "0.0.0.0/0", GatewayId: gatewayId, State: "active" };
const privateRoute = { DestinationCidrBlock: "0.0.0.0/0", NatGatewayId: "nat-11223344", State: "active" };
const main = {
  RouteTableId: "rtb-11223344", VpcId: config.vpc, Associations: [{ Main: true }],
  Routes: [
    { DestinationCidrBlock: "10.0.0.0/16", GatewayId: "local", State: "active" },
    publicRoute,
    { DestinationIpv6CidrBlock: "::/0", EgressOnlyInternetGatewayId: "eigw-11223344", State: "active" },
  ],
};
const explicit = {
  RouteTableId: "rtb-55667788", VpcId: config.vpc, Routes: [publicRoute],
  Associations: config.subnets.map((SubnetId) => ({
    Main: false, SubnetId, RouteTableId: "rtb-55667788", AssociationState: { State: "associated" },
  })),
};
const group = { GroupId: clientConfig.dbSecurityGroup, VpcId: config.vpc, IpPermissions: [], IpPermissionsEgress: [{ IpProtocol: "-1" }] };
const certificate = {
  CertificateArn: config.certificateArn, Status: "ISSUED", DomainName: "www.example.test",
  Type: "AMAZON_ISSUED", ExtendedKeyUsages: [{ Name: "TLS_WEB_SERVER_AUTHENTICATION", OID: "1.3.6.1.5.5.7.3.1" }],
  NotBefore: new Date(now), NotAfter: new Date(now + 60_000), SubjectAlternativeNames: ["www.example.test", config.hostname],
} satisfies CertificateDetail;

const baseline = {
  DescribeVpcs: { Vpcs: [vpc] },
  DescribeSubnets: { Subnets: [first, second] },
  DescribeRouteTables: { RouteTables: [main] },
  DescribeInternetGateways: { InternetGateways: [gateway] },
  DescribeSecurityGroups: { SecurityGroups: [group] },
  DescribeCertificate: { Certificate: certificate },
};

type Row = Record<string, unknown>;
type Reply = Row | Error | ((input: Readonly<Row>) => Row);
type Overrides = Partial<Record<keyof typeof baseline, Reply>>;

function fakeRead(overrides: Overrides = {}) {
  const replies: Record<string, Reply> = { ...baseline, ...overrides };
  return vi.fn(async (action: string, input: Readonly<Row>): Promise<Row> => {
    const page = replies[action];
    if (!page) throw new Error("Unexpected AWS read");
    if (page instanceof Error) throw page;
    return typeof page === "function" ? page(input) : page;
  });
}

const refusal = {
  code: "EVE_AWS_NETWORK_INVALID", source: "aws", remediation: expect.stringContaining("rerun preflight"),
};

test("matches SDK inputs and proves explicit public routing after reading all pages", async () => {
  const tables = { Filters: [{ Name: "vpc-id", Values: [config.vpc] }] };
  const read = fakeRead({
    DescribeSubnets: ({ NextToken }) => NextToken === undefined
      ? { Subnets: [second], NextToken: "subnets-next" }
      : { Subnets: [first], NextToken: null },
    DescribeRouteTables: ({ NextToken }) => NextToken === undefined
      ? { RouteTables: [{ ...main, Routes: [privateRoute] }], NextToken: "tables-next" }
      : { RouteTables: [explicit] },
  });
  await expect(verifyAwsNetwork(clientConfig, read, () => now)).resolves.toBeUndefined();
  expect(read.mock.calls).toEqual([
    ["DescribeVpcs", { VpcIds: [config.vpc] }],
    ["DescribeSubnets", { SubnetIds: config.subnets }],
    ["DescribeSubnets", { SubnetIds: config.subnets, NextToken: "subnets-next" }],
    ["DescribeRouteTables", tables],
    ["DescribeRouteTables", { ...tables, NextToken: "tables-next" }],
    ["DescribeInternetGateways", { InternetGatewayIds: [gatewayId] }],
    ["DescribeSecurityGroups", { GroupIds: [clientConfig.dbSecurityGroup] }],
    ["DescribeCertificate", { CertificateArn: config.certificateArn }],
  ]);
});

test("uses the main route table for implicit associations and skips an unconfigured client group", async () => {
  const read = fakeRead();
  await expect(verifyAwsNetwork(config, read, () => now)).resolves.toBeUndefined();
  expect(read.mock.calls.map(([action]) => action)).not.toContain("DescribeSecurityGroups");
});

test("refuses a private explicit association on a later page even when the main route is public", async () => {
  const read = fakeRead({
    DescribeRouteTables: ({ NextToken }) => NextToken === undefined
      ? { RouteTables: [main], NextToken: "tables-next" }
      : { RouteTables: [{ ...explicit, Associations: explicit.Associations.slice(0, 1), Routes: [privateRoute] }] },
  });
  await expect(verifyAwsNetwork(config, read, () => now)).rejects.toMatchObject(refusal);
  expect(read.mock.calls.filter(([action]) => action === "DescribeRouteTables")).toHaveLength(2);
});

const invalidEvidence: Array<[string, Overrides]> = [
  ["a different VPC ID", { DescribeVpcs: { Vpcs: [{ ...vpc, VpcId: "vpc-55667788" }] } }],
  ["a different VPC owner", { DescribeVpcs: { Vpcs: [{ ...vpc, OwnerId: "210987654321" }] } }],
  ["a duplicate subnet", { DescribeSubnets: { Subnets: [first, first] } }],
  ["a pending subnet", { DescribeSubnets: { Subnets: [first, { ...second, State: "pending" }] } }],
  ["an IPv6-only subnet", { DescribeSubnets: { Subnets: [first, { ...second, CidrBlock: undefined, Ipv6Native: true }] } }],
  ["two AZ names for the same AZ ID", { DescribeSubnets: { Subnets: [first, { ...second, AvailabilityZoneId: first.AvailabilityZoneId }] } }],
  ["a foreign subnet", { DescribeSubnets: { Subnets: [first, { ...second, VpcId: "vpc-55667788" }] } }],
  ["a foreign route table", { DescribeRouteTables: { RouteTables: [main, { ...explicit, VpcId: "vpc-55667788" }] } }],
  ["missing association evidence", { DescribeRouteTables: { RouteTables: [main, { ...explicit, Associations: undefined }] } }],
  ["duplicate main associations", { DescribeRouteTables: { RouteTables: [main, { ...main, RouteTableId: explicit.RouteTableId }] } }],
  ["duplicate explicit associations", { DescribeRouteTables: { RouteTables: [main, { ...explicit, Associations: [...explicit.Associations, ...explicit.Associations] }] } }],
  ["duplicate IPv4 default routes", { DescribeRouteTables: { RouteTables: [{ ...main, Routes: [publicRoute, privateRoute] }] } }],
  ["a blackhole IPv4 default route", { DescribeRouteTables: { RouteTables: [{ ...main, Routes: [{ ...publicRoute, State: "blackhole" }] }] } }],
  ["an IPv6 default but no IPv4 default", { DescribeRouteTables: { RouteTables: [{ ...main, Routes: main.Routes.slice(2) }] } }],
  ["a different gateway ID", { DescribeInternetGateways: { InternetGateways: [{ ...gateway, InternetGatewayId: "igw-55667788" }] } }],
  ["an attachment to another VPC", { DescribeInternetGateways: { InternetGateways: [{ ...gateway, Attachments: [{ VpcId: "vpc-55667788", State: "available" }] }] } }],
  ["a detaching gateway", { DescribeInternetGateways: { InternetGateways: [{ ...gateway, Attachments: [{ VpcId: config.vpc, State: "detaching" }] }] } }],
  ["an ingress rule on the client security group", { DescribeSecurityGroups: { SecurityGroups: [{ ...group, IpPermissions: [{ IpProtocol: "-1" }] }] } }],
  ["missing ingress evidence", { DescribeSecurityGroups: { SecurityGroups: [{ ...group, IpPermissions: undefined }] } }],
  ["a client security group in another VPC", { DescribeSecurityGroups: { SecurityGroups: [{ ...group, VpcId: "vpc-55667788" }] } }],
  ["a different client security group ID", { DescribeSecurityGroups: { SecurityGroups: [{ ...group, GroupId: "sg-55667788" }] } }],
  ["a different certificate ARN", { DescribeCertificate: { Certificate: { ...certificate, CertificateArn: "wrong" } } }],
  ["an unissued certificate", { DescribeCertificate: { Certificate: { ...certificate, Status: "PENDING_VALIDATION" } } }],
  ["a not-yet-valid certificate", { DescribeCertificate: { Certificate: { ...certificate, NotBefore: new Date(now + 1) } } }],
  ["an expired certificate", { DescribeCertificate: { Certificate: { ...certificate, NotAfter: new Date(now - 1) } } }],
  ["a malformed validity timestamp", { DescribeCertificate: { Certificate: { ...certificate, NotAfter: new Date(NaN) } } }],
  ["missing DNS SAN evidence", { DescribeCertificate: { Certificate: { ...certificate, DomainName: config.hostname, SubjectAlternativeNames: undefined } } }],
];

test.each(invalidEvidence)("refuses %s", async (_label, overrides) => {
  await expect(verifyAwsNetwork(clientConfig, fakeRead(overrides), () => now)).rejects.toMatchObject(refusal);
});

test.each([
  ["case-insensitive exact DNS SAN", "eve.example.test", "EVE.EXAMPLE.TEST", true],
  ["one leftmost label", "eve.example.test", "*.example.test", true],
  ["two leftmost labels", "api.eve.example.test", "*.example.test", false],
  ["zone apex", "example.test", "*.example.test", false],
  ["partial wildcard", "eve.example.test", "ev*.example.test", false],
  ["non-leftmost wildcard", "eve.example.test", "eve.*.test", false],
] as const)("checks certificate hostname matching: %s", async (_label, hostname, san, matches) => {
  const read = fakeRead({
    DescribeCertificate: { Certificate: { ...certificate, DomainName: hostname, SubjectAlternativeNames: [san] } },
  });
  const result = verifyAwsNetwork({ ...config, hostname }, read, () => now);
  if (matches) await expect(result).resolves.toBeUndefined();
  else await expect(result).rejects.toMatchObject(refusal);
});

test("refuses an out-of-scope certificate ARN without making reads", async () => {
  const read = fakeRead();
  const wrongRegion = { ...config, certificateArn: config.certificateArn.replace("us-east-1", "us-west-2") };
  await expect(verifyAwsNetwork(wrongRegion, read, () => now)).rejects.toMatchObject(refusal);
  expect(read).not.toHaveBeenCalled();
});

test("refuses a pagination cycle instead of accepting already-proved rows", async () => {
  const read = fakeRead({
    DescribeVpcs: ({ NextToken }) => NextToken === undefined
      ? { Vpcs: [vpc], NextToken: "a" }
      : { Vpcs: [], NextToken: NextToken === "a" ? "b" : "a" },
  });
  await expect(verifyAwsNetwork(config, read, () => now)).rejects.toMatchObject(refusal);
  expect(read.mock.calls.map(([, input]) => input.NextToken)).toEqual([undefined, "a", "b"]);
});

test.each(["partial", "unreadable"] as const)("refuses a %s trailing page without echoing raw values", async (kind) => {
  const hidden = "fixture-do-not-print";
  const read = fakeRead({
    DescribeVpcs: ({ NextToken }) => {
      if (NextToken === undefined) return { Vpcs: [vpc], NextToken: "vpcs-next" };
      if (kind === "unreadable") throw new Error(hidden);
      return { Vpcs: hidden };
    },
  });
  const error = await verifyAwsNetwork(config, read, () => now).catch((failure: unknown) => failure);
  expect(error).toMatchObject({
    ...(kind === "unreadable"
      ? { code: "EVE_AWS_ACCESS_FAILED", source: "aws", remediation: expect.stringContaining("Retry eden preflight") }
      : refusal),
    message: expect.not.stringContaining(hidden), diagnostics: [],
  });
  expect(error).toHaveProperty("remediation", expect.not.stringContaining(hidden));
  expect(error).not.toHaveProperty("cause");
});
