import { isIPv4 } from "node:net";

import { AwsRequestFailure } from "./eve-aws-api.js";
import { awsPartition, isAwsHostname, type AwsConfig } from "./eve-aws-config.js";
import { AWS_UUID, awsFailure } from "./eve-aws-contract.js";
import { EveCliError } from "./eve.js";

type Row = Record<string, unknown>;
type NetworkRead = (action: string, input: Readonly<Row>) => Promise<Row>;

const LIST_FIELDS = {
  DescribeVpcs: "Vpcs",
  DescribeSubnets: "Subnets",
  DescribeRouteTables: "RouteTables",
  DescribeInternetGateways: "InternetGateways",
  DescribeSecurityGroups: "SecurityGroups",
} as const;

const ROUTE_TABLE_ID = /^rtb-(?:[a-f0-9]{8}|[a-f0-9]{17})$/u;
const SUBNET_ID = /^subnet-(?:[a-f0-9]{8}|[a-f0-9]{17})$/u;
const IGW_ID = /^igw-(?:[a-f0-9]{8}|[a-f0-9]{17})$/u;
const ASSOCIATION_GATEWAY_ID = /^(?:igw|vgw)-(?:[a-f0-9]{8}|[a-f0-9]{17})$/u;
const CERTIFICATE_NAME = /^(?:\*\.)?(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/u;
const OTHER_ROUTE_TARGETS = [
  "CarrierGatewayId", "CoreNetworkArn", "EgressOnlyInternetGatewayId", "InstanceId",
  "IpAddress", "LocalGatewayId", "NatGatewayId", "NetworkInterfaceId", "OdbNetworkArn",
  "TransitGatewayId", "VpcPeeringConnectionId",
] as const;

function invalid(message = "AWS returned incomplete or ambiguous network evidence."): never {
  throw awsFailure("EVE_AWS_NETWORK_INVALID", message);
}

function record(value: unknown): Row {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as Row;
}

function records(value: unknown): Row[] {
  if (!Array.isArray(value)) invalid();
  return Array.from(value, record);
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !/\s/u.test(value);
}

function ipv4Cidr(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const [address, mask, extra] = value.split("/");
  return extra === undefined && address !== undefined && isIPv4(address) &&
    mask !== undefined && /^(?:\d|[12]\d|3[0-2])$/u.test(mask);
}

async function response(
  read: NetworkRead, action: keyof typeof LIST_FIELDS | "DescribeCertificate", input: Readonly<Row>,
): Promise<Row> {
  let output;
  try {
    output = await read(action, input);
  } catch (error: unknown) {
    if (error instanceof EveCliError && (error.code === "EVE_AWS_SCOPE_MISMATCH" || error.code === "EVE_AWS_ACCESS_FAILED")) throw error;
    const denial = error instanceof AwsRequestFailure ? error.response : undefined;
    if (denial?.kind === "service-error" && denial.fault === "client" && denial.retryable !== true &&
        ((denial.httpStatus === 403 && /^(?:AccessDenied(?:Exception)?|(?:Client\.)?UnauthorizedOperation)$/u.test(denial.code)) ||
          (denial.httpStatus === 401 && denial.code === "NotAuthorized"))) {
      throw new EveCliError({
        code: "EVE_AWS_ACCESS_FAILED", source: "aws",
        message: `AWS denied the required ${action} read.`,
        remediation: "Restore permission for the named AWS read in the selected account and region, then rerun preflight.",
      });
    }
    throw new EveCliError({
      code: "EVE_AWS_ACCESS_FAILED", source: "aws",
      message: `AWS could not complete the required ${action} read.`,
      remediation: "Retry eden preflight --target aws with the same config and selectors. If this read still fails, check AWS service availability and the selected credentials.",
    });
  }
  return record(output);
}

async function list(read: NetworkRead, action: keyof typeof LIST_FIELDS, input: Readonly<Row>): Promise<Row[]> {
  const result: Row[] = [];
  const seen = new Set<string>();
  let token: string | undefined;
  for (let page = 0; page < 1000; page++) {
    const output = await response(read, action, token === undefined ? input : { ...input, NextToken: token });
    for (const row of records(output[LIST_FIELDS[action]])) result.push(row);
    const next = output.NextToken;
    if (next === undefined || next === null) return result;
    if (!nonempty(next) || seen.has(next)) invalid();
    seen.add(next);
    token = next;
  }
  invalid("AWS network inventory did not finish paginating.");
}

function inVpc(row: Row, config: AwsConfig): boolean {
  return row.VpcId === config.vpc && (row.OwnerId === undefined || row.OwnerId === config.account);
}

function distinctZones(first: Row, second: Row): boolean {
  let compared = false;
  for (const field of ["AvailabilityZone", "AvailabilityZoneId"]) {
    const a = first[field];
    const b = second[field];
    if ((a !== undefined && !nonempty(a)) || (b !== undefined && !nonempty(b))) return false;
    if (a === undefined || b === undefined) continue;
    if (a === b) return false;
    compared = true;
  }
  return compared;
}

function publicDefault(routes: readonly Row[]): string {
  const defaults = routes.filter((route) => {
    const { DestinationCidrBlock: ipv4, DestinationIpv6CidrBlock: ipv6, DestinationPrefixListId: prefix } = route;
    if ([ipv4, ipv6, prefix].filter((value) => value !== undefined).length !== 1 ||
        (ipv4 !== undefined && !ipv4Cidr(ipv4)) || (ipv6 !== undefined && !nonempty(ipv6)) ||
        (prefix !== undefined && !nonempty(prefix))) invalid();
    return ipv4 === "0.0.0.0/0";
  });
  const [route] = defaults;
  if (defaults.length !== 1 || !route || route.State !== "active" ||
      typeof route.GatewayId !== "string" || !IGW_ID.test(route.GatewayId) ||
      OTHER_ROUTE_TARGETS.some((key) => route[key] !== undefined)) {
    invalid("A configured subnet does not have an unambiguous active IPv4 default route to an internet gateway.");
  }
  return route.GatewayId;
}

async function routedGateway(config: AwsConfig, read: NetworkRead): Promise<string> {
  const tables = await list(read, "DescribeRouteTables", { Filters: [{ Name: "vpc-id", Values: [config.vpc] }] });
  const tableIds = new Set<string>();
  const explicit = new Map<string, Row[]>();
  const gatewayAssociations = new Set<string>();
  let main: Row[] | undefined;

  for (const table of tables) {
    const id = table.RouteTableId;
    if (!inVpc(table, config) || typeof id !== "string" || !ROUTE_TABLE_ID.test(id) || tableIds.has(id)) invalid();
    tableIds.add(id);
    const routes = records(table.Routes);
    for (const association of records(table.Associations)) {
      const { Main, SubnetId, GatewayId, RouteTableId, AssociationState } = association;
      if (typeof Main !== "boolean" || (RouteTableId !== undefined && RouteTableId !== id) ||
          (AssociationState !== undefined && record(AssociationState).State !== "associated")) invalid();
      if (Main) {
        if (main !== undefined || SubnetId !== undefined || GatewayId !== undefined) invalid();
        main = routes;
      } else if (GatewayId === undefined) {
        if (typeof SubnetId !== "string" || !SUBNET_ID.test(SubnetId) || explicit.has(SubnetId)) invalid();
        explicit.set(SubnetId, routes);
      } else {
        if (SubnetId !== undefined || typeof GatewayId !== "string" ||
            !ASSOCIATION_GATEWAY_ID.test(GatewayId) || gatewayAssociations.has(GatewayId)) invalid();
        gatewayAssociations.add(GatewayId);
      }
    }
  }

  if (main === undefined) invalid();
  const [first, second] = config.subnets;
  const gateway = publicDefault(explicit.get(first) ?? main);
  if (publicDefault(explicit.get(second) ?? main) !== gateway) invalid();
  return gateway;
}

function requireAwsCertificateScope(config: AwsConfig): void {
  const scope = `arn:${awsPartition(config.region)}:acm:${config.region}:${config.account}:certificate/`;
  if (!config.certificateArn.startsWith(scope) || !AWS_UUID.test(config.certificateArn.slice(scope.length)) ||
      !isAwsHostname(config.hostname)) {
    invalid("The AWS certificate scope or hostname is invalid.");
  }
}

export async function verifyAwsNetwork(config: AwsConfig, read: NetworkRead, now: () => number): Promise<void> {
  requireAwsCertificateScope(config);
  const vpcs = await list(read, "DescribeVpcs", { VpcIds: [config.vpc] });
  const [vpc] = vpcs;
  if (vpcs.length !== 1 || !vpc || vpc.VpcId !== config.vpc || vpc.OwnerId !== config.account || vpc.State !== "available") {
    invalid("The configured VPC is not proved available in the selected account.");
  }

  const subnets = await list(read, "DescribeSubnets", { SubnetIds: [...config.subnets] });
  const [firstId, secondId] = config.subnets;
  const first = subnets.find((subnet) => subnet.SubnetId === firstId);
  const second = subnets.find((subnet) => subnet.SubnetId === secondId);
  if (subnets.length !== 2 || !first || !second || first === second ||
      subnets.some((subnet) => !inVpc(subnet, config) || subnet.State !== "available" || !ipv4Cidr(subnet.CidrBlock) ||
        (subnet.Ipv6Native !== undefined && subnet.Ipv6Native !== false)) || !distinctZones(first, second)) {
    invalid("The configured subnets are not proved available for IPv4 in different availability zones in the selected VPC.");
  }

  const gatewayId = await routedGateway(config, read);
  const gateways = await list(read, "DescribeInternetGateways", { InternetGatewayIds: [gatewayId] });
  const [gateway] = gateways;
  if (gateways.length !== 1 || !gateway || gateway.InternetGatewayId !== gatewayId ||
      (gateway.OwnerId !== undefined && gateway.OwnerId !== config.account)) invalid();
  const attachments = records(gateway.Attachments);
  const [attachment] = attachments;
  if (attachments.length !== 1 || !attachment || attachment.VpcId !== config.vpc || attachment.State !== "available") {
    invalid("The routed internet gateway is not proved attached to the selected VPC.");
  }

  if (config.dbSecurityGroup !== undefined) {
    const groups = await list(read, "DescribeSecurityGroups", { GroupIds: [config.dbSecurityGroup] });
    const [group] = groups;
    if (groups.length !== 1 || !group || group.GroupId !== config.dbSecurityGroup || !inVpc(group, config) ||
        !Array.isArray(group.IpPermissions) || group.IpPermissions.length !== 0) {
      invalid("The configured client security group is not proved to be in the selected VPC with no ingress rules.");
    }
  }

  await verifyAwsCertificate(config, read, now);
}

export async function verifyAwsCertificate(config: AwsConfig, read: NetworkRead, now: () => number): Promise<void> {
  requireAwsCertificateScope(config);
  const result = await response(read, "DescribeCertificate", { CertificateArn: config.certificateArn });
  const verifiedAt = now();
  const certificate = record(result.Certificate);
  const { NotBefore, NotAfter, SubjectAlternativeNames, ExtendedKeyUsages } = certificate;
  if (certificate.Type !== "AMAZON_ISSUED" || certificate.CertificateAuthorityArn !== undefined ||
      certificate.RootHierarchyType !== undefined || certificate.CertificateUsage !== undefined ||
      !Array.isArray(ExtendedKeyUsages) || !Array.from(ExtendedKeyUsages).some((usage: unknown) =>
        typeof usage === "object" && usage !== null && "Name" in usage && usage.Name === "TLS_WEB_SERVER_AUTHENTICATION" &&
        "OID" in usage && usage.OID === "1.3.6.1.5.5.7.3.1")) {
    throw awsFailure("EVE_AWS_CERTIFICATE_UNSUPPORTED",
      "The configured ACM certificate is not proved to be a classic public Amazon Trust Services server certificate.");
  }
  const wildcard = `*${config.hostname.slice(config.hostname.indexOf("."))}`;
  if (result.NextToken != null || certificate.CertificateArn !== config.certificateArn || certificate.Status !== "ISSUED" ||
      !(NotBefore instanceof Date) || !(NotAfter instanceof Date) || !(NotBefore.getTime() <= verifiedAt && verifiedAt < NotAfter.getTime()) ||
      !Array.isArray(SubjectAlternativeNames) || !Array.from(SubjectAlternativeNames).every(
        (name: unknown) => typeof name === "string" && name.length <= 253 && CERTIFICATE_NAME.test(name),
      ) || !SubjectAlternativeNames.some((name: string) => {
        const dnsName = name.toLowerCase();
        return dnsName === config.hostname || dnsName === wildcard;
      })) {
    invalid("The configured ACM certificate is not proved issued, valid now and matched to the configured hostname.");
  }
}
