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
  DescribeVpcBlockPublicAccessOptions: { VpcBlockPublicAccessOptions: {
    AwsAccountId: config.account, AwsRegion: config.region, State: "default-state", InternetGatewayBlockMode: "off",
  } },
  DescribeVpcBlockPublicAccessExclusions: { VpcBlockPublicAccessExclusions: [] },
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
      : { Subnets: [first] },
    DescribeRouteTables: ({ NextToken }) => NextToken === undefined
      ? { RouteTables: [{ ...main, Routes: [privateRoute] }], NextToken: "tables-next" }
      : { RouteTables: [explicit] },
  });
  await expect(verifyAwsNetwork(clientConfig, read, () => now)).resolves.toHaveLength(2);
  expect(read.mock.calls).toEqual([
    ["DescribeVpcs", { VpcIds: [config.vpc] }],
    ["DescribeSubnets", { SubnetIds: config.subnets }],
    ["DescribeSubnets", { SubnetIds: config.subnets, NextToken: "subnets-next" }],
    ["DescribeVpcBlockPublicAccessOptions", {}],
    ["DescribeRouteTables", tables],
    ["DescribeRouteTables", { ...tables, NextToken: "tables-next" }],
    ["DescribeInternetGateways", { InternetGatewayIds: [gatewayId] }],
    ["DescribeSecurityGroups", { GroupIds: [clientConfig.dbSecurityGroup] }],
    ["DescribeCertificate", { CertificateArn: config.certificateArn }],
  ]);
});

test("uses the main route table for implicit associations and skips an unconfigured client group", async () => {
  const read = fakeRead();
  await expect(verifyAwsNetwork(config, read, () => now)).resolves.toHaveLength(2);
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
  if (matches) await expect(result).resolves.toHaveLength(2);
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

const local = main.Routes[0]!;
const withMainRoutes = (...routes: Row[]): Overrides => ({ DescribeRouteTables: { RouteTables: [{ ...main, Routes: [local, publicRoute, ...routes] }] } });
const edge = (...routes: Row[]): Overrides => ({ DescribeRouteTables: { RouteTables: [main, {
  RouteTableId: "rtb-99887766", VpcId: config.vpc, Routes: routes,
  Associations: [{ Main: false, GatewayId: gatewayId, RouteTableId: "rtb-99887766", AssociationState: { State: "associated" } }],
}] } });
const appliance = { NetworkInterfaceId: "eni-11223344", State: "active" };

test.each<[string, Overrides]>([
  ["a peering route for private address space", withMainRoutes({ DestinationCidrBlock: "172.31.0.0/16", VpcPeeringConnectionId: "pcx-11223344", State: "active" })],
  ["a blackhole for private address space", withMainRoutes({ DestinationCidrBlock: "192.168.0.0/16", TransitGatewayId: "tgw-11223344", State: "blackhole" })],
  ["a more specific public route to the same internet gateway", withMainRoutes({ DestinationCidrBlock: "52.0.0.0/8", GatewayId: gatewayId, State: "active" })],
  ["a gateway endpoint's service prefix list", withMainRoutes({ DestinationPrefixListId: "pl-63a5400a", GatewayId: "vpce-11223344", State: "active" })],
  ["an IPv6 route to an appliance", withMainRoutes({ DestinationIpv6CidrBlock: "2600::/16", ...appliance })],
  ["an edge table with only the local route", edge(local)],
  ["an edge route that redirects another subnet", edge(local, { DestinationCidrBlock: "10.0.9.0/24", ...appliance })],
  ["an edge association for another gateway", { DescribeRouteTables: { RouteTables: [main, {
    RouteTableId: "rtb-99887766", VpcId: config.vpc, Routes: [{ DestinationCidrBlock: "10.0.0.0/24", ...appliance }],
    Associations: [{ Main: false, GatewayId: "vgw-11223344", AssociationState: { State: "associated" } }],
  }] } }],
])("accepts %s", async (_label, overrides) => {
  await expect(verifyAwsNetwork(config, fakeRead(overrides), () => now)).resolves.toHaveLength(2);
});

test.each<[string, Overrides, RegExp]>([
  ["a public prefix sent to a transit gateway", withMainRoutes({ DestinationCidrBlock: "52.0.0.0/8", TransitGatewayId: "tgw-11223344", State: "active" }), /replies for 52\.0\.0\.0\/8/u],
  ["a public prefix blackholed", withMainRoutes({ DestinationCidrBlock: "203.0.113.0/24", NatGatewayId: "nat-11223344", State: "blackhole" }), /replies for 203\.0\.113\.0\/24/u],
  ["a blackholed route to the same internet gateway", withMainRoutes({ DestinationCidrBlock: "52.0.0.0/8", GatewayId: gatewayId, State: "blackhole" }), /replies for 52\.0\.0\.0\/8/u],
  ["a public prefix sent to a gateway load balancer endpoint", withMainRoutes({ DestinationCidrBlock: "198.51.100.0/24", GatewayId: "vpce-11223344", State: "active" }), /replies for 198\.51\.100\.0\/24/u],
  ["VPC addresses redirected to an appliance", withMainRoutes({ DestinationCidrBlock: "10.0.1.0/24", ...appliance }), /VPC addresses in 10\.0\.1\.0\/24/u],
  ["a prefix list sent to a transit gateway", withMainRoutes({ DestinationPrefixListId: "pl-11223344", TransitGatewayId: "tgw-11223344", State: "active" }), /prefix list/u],
  ["an inactive local route", withMainRoutes({ DestinationCidrBlock: "10.1.0.0/16", GatewayId: "local", State: "blackhole" }), /local route for 10\.1\.0\.0\/16/u],
  ["a route with two targets", withMainRoutes({ DestinationCidrBlock: "52.0.0.0/8", GatewayId: gatewayId, NatGatewayId: "nat-11223344", State: "active" }), /replies for 52\.0\.0\.0\/8/u],
  ["one subnet's explicit table with a public redirect while the shared main table is clean", { DescribeRouteTables: { RouteTables: [main, {
    ...explicit, Associations: explicit.Associations.slice(1),
    Routes: [publicRoute, { DestinationCidrBlock: "0.0.0.0/1", TransitGatewayId: "tgw-11223344", State: "active" }],
  }] } }, /rtb-55667788.*replies for 0\.0\.0\.0\/1/u],
  ["an edge route that redirects a subnet to an appliance", edge(local, { DestinationCidrBlock: "10.0.0.0/24", ...appliance }), /edge route table rtb-99887766 sends ingress for 10\.0\.0\.0\/24/u],
  ["an edge route to a covering prefix", edge(local, { DestinationCidrBlock: "10.0.0.0/23", GatewayId: "vpce-11223344", State: "active" }), /ingress for 10\.0\.0\.0\/23/u],
  ["an edge route to part of a subnet", edge(local, { DestinationCidrBlock: "10.0.1.128/25", ...appliance }), /ingress for 10\.0\.1\.128\/25/u],
  ["a blackholed edge route for a subnet", edge(local, { DestinationCidrBlock: "10.0.1.0/24", NetworkInterfaceId: "eni-11223344", State: "blackhole" }), /ingress for 10\.0\.1\.0\/24/u],
  ["an edge table without a local route", edge(), /no active local route/u],
  ["an edge table with a prefix-list route", edge(local, { DestinationPrefixListId: "pl-11223344", ...appliance }), /prefix-list route/u],
  ["an edge association still associating", { DescribeRouteTables: { RouteTables: [main, {
    RouteTableId: "rtb-99887766", VpcId: config.vpc, Routes: [local],
    Associations: [{ Main: false, GatewayId: gatewayId, AssociationState: { State: "associating" } }],
  }] } }, /incomplete or ambiguous/u],
])("refuses %s", async (label, overrides, message) => {
  const read = fakeRead(overrides);
  const remediation = label === "an edge association still associating" ? refusal.remediation
    : expect.stringMatching(/^Eden never changes routes\..*"AWS routes Eden accepts" in docs\/troubleshooting\.md.*same AWS config and selectors\.$/u);
  await expect(verifyAwsNetwork(config, read, () => now)).rejects.toMatchObject({ ...refusal, remediation, message: expect.stringMatching(message) });
  expect(read.mock.calls.map(([action]) => action)).not.toContain("DescribeCertificate");
});

const bpa = (options: Row, exclusions: Row[] = []): Overrides => ({
  DescribeVpcBlockPublicAccessOptions: { VpcBlockPublicAccessOptions: { AwsAccountId: config.account, AwsRegion: config.region, State: "update-complete", ...options } },
  DescribeVpcBlockPublicAccessExclusions: { VpcBlockPublicAccessExclusions: exclusions },
});
const ec2Arn = (resource: string) => `arn:aws:ec2:${config.region}:${config.account}:${resource}`;
const exclusion = (resource: string, mode = "allow-bidirectional", state = "create-complete") =>
  ({ ExclusionId: "exclusion-11223344", ResourceArn: ec2Arn(resource), InternetGatewayExclusionMode: mode, State: state });

test.each<[string, Overrides]>([
  ["a block that was turned off", bpa({ InternetGatewayBlockMode: "off" })],
  ["a bidirectional block with a VPC exclusion", bpa({ InternetGatewayBlockMode: "block-bidirectional", ExclusionsAllowed: "allowed" }, [exclusion(`vpc/${config.vpc}`)])],
  ["an ingress block with both subnets excluded", bpa({ InternetGatewayBlockMode: "block-ingress" },
    [exclusion(`subnet/${config.subnets[0]}`, "allow-bidirectional", "update-complete"), exclusion(`subnet/${config.subnets[1]}`), exclusion("vpc/vpc-55667788", "allow-egress", "create-in-progress")])],
])("accepts VPC Block Public Access with %s", async (_label, overrides) => {
  await expect(verifyAwsNetwork(config, fakeRead(overrides), () => now)).resolves.toHaveLength(2);
});

test.each<[string, Overrides, RegExp]>([
  ["an ingress block without exclusions", bpa({ InternetGatewayBlockMode: "block-ingress" }), /block-ingress.*no completed allow-bidirectional exclusion/u],
  ["a bidirectional block with an egress-only VPC exclusion", bpa({ InternetGatewayBlockMode: "block-bidirectional" }, [exclusion(`vpc/${config.vpc}`, "allow-egress")]), /block-bidirectional/u],
  ["only one subnet excluded", bpa({ InternetGatewayBlockMode: "block-ingress" }, [exclusion(`subnet/${config.subnets[0]}`)]), /both subnets/u],
  ["an exclusion for another VPC", bpa({ InternetGatewayBlockMode: "block-ingress" }, [exclusion("vpc/vpc-55667788")]), /no completed/u],
  ["a deleted VPC exclusion", bpa({ InternetGatewayBlockMode: "block-ingress" }, [exclusion(`vpc/${config.vpc}`, "allow-bidirectional", "delete-complete")]), /no completed/u],
  ["a VPC exclusion still being created", bpa({ InternetGatewayBlockMode: "block-ingress" }, [exclusion(`vpc/${config.vpc}`, "allow-bidirectional", "create-in-progress")]), /still changing \(create-in-progress\)/u],
  ["exclusions disallowed by a declarative policy", bpa({ InternetGatewayBlockMode: "block-ingress", ExclusionsAllowed: "not-allowed", ManagedBy: "declarative-policy" }, [exclusion(`vpc/${config.vpc}`)]), /exclusions are not allowed/u],
  ["a block update in progress", bpa({ State: "update-in-progress", InternetGatewayBlockMode: "off" }), /still being updated/u],
  ["an unknown block mode", bpa({ InternetGatewayBlockMode: "block-everything" }), /not proved/u],
  ["a missing state", bpa({ State: undefined, InternetGatewayBlockMode: "off" }), /not proved/u],
])("refuses VPC Block Public Access with %s", async (_label, overrides, message) => {
  const read = fakeRead(overrides);
  await expect(verifyAwsNetwork(config, read, () => now)).rejects.toMatchObject({
    code: "EVE_AWS_PUBLIC_ACCESS_BLOCKED", source: "aws", message: expect.stringMatching(message),
    remediation: expect.stringMatching(/never changes VPC Block Public Access.*account owner decides.*rerun eden preflight --target aws/u),
  });
  expect(read.mock.calls.map(([action]) => action)).not.toContain("DescribeRouteTables");
});

test.each<[string, Overrides, Record<string, unknown>]>([
  ["options for another region", bpa({ AwsRegion: "us-west-2", InternetGatewayBlockMode: "off" }), refusal],
  ["no options object", { DescribeVpcBlockPublicAccessOptions: {} }, refusal],
  ["an exclusion without a state", bpa({ InternetGatewayBlockMode: "block-ingress" }, [{ ResourceArn: ec2Arn(`vpc/${config.vpc}`) }]), refusal],
  ["an unreadable options read", { DescribeVpcBlockPublicAccessOptions: new Error("fixture-do-not-print") },
    { code: "EVE_AWS_ACCESS_FAILED", message: "AWS could not complete the required DescribeVpcBlockPublicAccessOptions read." }],
  ["an unreadable exclusions read", { ...bpa({ InternetGatewayBlockMode: "block-ingress" }), DescribeVpcBlockPublicAccessExclusions: new Error("fixture-do-not-print") },
    { code: "EVE_AWS_ACCESS_FAILED", message: "AWS could not complete the required DescribeVpcBlockPublicAccessExclusions read." }],
])("refuses VPC Block Public Access evidence with %s", async (_label, overrides, expected) => {
  await expect(verifyAwsNetwork(config, fakeRead(overrides), () => now)).rejects.toMatchObject(expected);
});
