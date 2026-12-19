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
  DescribeVpcBlockPublicAccessExclusions: "VpcBlockPublicAccessExclusions",
} as const;

const ROUTE_TABLE_ID = /^rtb-(?:[a-f0-9]{8}|[a-f0-9]{17})$/u;
const SUBNET_ID = /^subnet-(?:[a-f0-9]{8}|[a-f0-9]{17})$/u;
const IGW_ID = /^igw-(?:[a-f0-9]{8}|[a-f0-9]{17})$/u;
const ASSOCIATION_GATEWAY_ID = /^(?:igw|vgw)-(?:[a-f0-9]{8}|[a-f0-9]{17})$/u;
const VPC_ENDPOINT_ID = /^vpce-(?:[a-f0-9]{8}|[a-f0-9]{17})$/u;
// Address space no internet client sends from: replies to it never leave through the internet gateway.
const NON_PUBLIC = ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16", "224.0.0.0/3"];
const ALB_MAX_PREFIX = 27;
const ALB_MIN_FREE = 8;
const CERTIFICATE_NAME = /^(?:\*\.)?(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/u;
const OTHER_ROUTE_TARGETS = [
  "CarrierGatewayId", "CoreNetworkArn", "EgressOnlyInternetGatewayId", "InstanceId",
  "IpAddress", "LocalGatewayId", "NatGatewayId", "NetworkInterfaceId", "OdbNetworkArn",
  "TransitGatewayId", "VpcPeeringConnectionId",
] as const;

function invalid(message = "AWS returned incomplete or ambiguous network evidence."): never {
  throw awsFailure("EVE_AWS_NETWORK_INVALID", message);
}

function routeInvalid(message: string): never {
  throw new EveCliError({
    code: "EVE_AWS_NETWORK_INVALID", source: "aws", message,
    remediation: "Eden never changes routes. Change or remove the named route, or choose subnets whose route tables meet " +
      "\"AWS routes Eden accepts\" in docs/troubleshooting.md, then rerun eden preflight --target aws with the same AWS config and selectors.",
  });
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

interface Cidr {
  readonly base: number;
  readonly bits: number;
}

function cidr(value: string): Cidr {
  const [address = "", mask = ""] = value.split("/");
  return { base: address.split(".").reduce((sum, octet) => sum * 256 + Number(octet), 0), bits: Number(mask) };
}

function overlaps(a: Cidr, b: Cidr): boolean {
  const size = 2 ** (32 - Math.min(a.bits, b.bits));
  return Math.floor(a.base / size) === Math.floor(b.base / size);
}

function within(inner: Cidr, outer: Cidr): boolean {
  return inner.bits >= outer.bits && overlaps(inner, outer);
}

async function response(
  read: NetworkRead, action: keyof typeof LIST_FIELDS | "DescribeCertificate" | "DescribeVpcBlockPublicAccessOptions", input: Readonly<Row>,
): Promise<Row> {
  let output;
  try {
    output = await read(action, input);
  } catch (error: unknown) {
    if (error instanceof EveCliError && (error.code === "EVE_AWS_SCOPE_MISMATCH" || error.code === "EVE_AWS_ACCESS_FAILED")) throw error;
    const denial = error instanceof AwsRequestFailure ? error.response : undefined;
    if (action === "DescribeCertificate" && denial?.kind === "service-error" && denial.fault === "client" && denial.retryable !== true &&
        denial.httpStatus === 400 && denial.code === "ResourceNotFoundException") {
      throw new EveCliError({
        code: "EVE_AWS_NETWORK_INVALID", source: "aws",
        message: "ACM has no certificate with the configured certificateArn in the selected account and region.",
        remediation: "Set certificateArn in the AWS config to the ARN of an issued ACM certificate for the configured hostname in the selected account and region, then rerun eden preflight --target aws.",
      });
    }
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

type Destination = { readonly kind: "ipv4"; readonly cidr: Cidr; readonly text: string } | { readonly kind: "ipv6" } | { readonly kind: "prefix-list" };

function destination(route: Row): Destination {
  const { DestinationCidrBlock: ipv4, DestinationIpv6CidrBlock: ipv6, DestinationPrefixListId: prefix } = route;
  if ([ipv4, ipv6, prefix].filter((value) => value !== undefined).length !== 1 ||
      (ipv4 !== undefined && !ipv4Cidr(ipv4)) || (ipv6 !== undefined && !nonempty(ipv6)) ||
      (prefix !== undefined && !nonempty(prefix))) invalid();
  if (typeof ipv4 === "string") return { kind: "ipv4", cidr: cidr(ipv4), text: ipv4 };
  return ipv6 === undefined ? { kind: "prefix-list" } : { kind: "ipv6" };
}

function onlyGateway(route: Row, gateway: string | RegExp): boolean {
  const id = route.GatewayId;
  return typeof id === "string" && (typeof gateway === "string" ? id === gateway : gateway.test(id)) &&
    OTHER_ROUTE_TARGETS.every((key) => route[key] === undefined);
}

function isLocal(route: Row): boolean {
  return onlyGateway(route, "local") && route.State === "active";
}

function publicDefault(routes: readonly Row[]): string {
  const defaults = routes.filter((route) => {
    const target = destination(route);
    return target.kind === "ipv4" && target.text === "0.0.0.0/0";
  });
  const [route] = defaults;
  if (defaults.length !== 1 || !route || route.State !== "active" || !onlyGateway(route, IGW_ID)) {
    invalid("A configured subnet does not have an unambiguous active IPv4 default route to an internet gateway.");
  }
  return route.GatewayId as string;
}

// Replies to a public client follow the longest matching route in the subnet's table. Past the one default route to the
// internet gateway, a route may only be the VPC's local route, a more specific route to the same gateway, a gateway
// endpoint's service prefix list, or a destination no internet client sends from.
function subnetReturnRoutes(table: string, routes: readonly Row[]): string {
  const gateway = publicDefault(routes);
  const local = routes.filter(isLocal).flatMap((route) => {
    const target = destination(route);
    return target.kind === "ipv4" ? [target.cidr] : [];
  });
  for (const route of routes) {
    const target = destination(route);
    if (target.kind === "ipv6" || (target.kind === "ipv4" && target.text === "0.0.0.0/0")) continue;
    if (target.kind === "prefix-list") {
      if (onlyGateway(route, VPC_ENDPOINT_ID)) continue;
      routeInvalid(`Route table ${table} of a configured subnet sends a prefix list to a target other than a gateway endpoint, so replies to public clients are not proved to reach the internet gateway.`);
    }
    if (onlyGateway(route, "local")) {
      if (route.State === "active") continue;
      routeInvalid(`Route table ${table} of a configured subnet has a local route for ${target.text} that is not active.`);
    }
    if (local.some((range) => overlaps(target.cidr, range))) {
      routeInvalid(`Route table ${table} of a configured subnet sends VPC addresses in ${target.text} somewhere other than the local route.`);
    }
    if (route.State === "active" && onlyGateway(route, gateway)) continue;
    if (NON_PUBLIC.some((range) => within(target.cidr, cidr(range)))) continue;
    routeInvalid(`Route table ${table} of a configured subnet sends replies for ${target.text} somewhere other than the internet gateway, so public clients in that range would get no answer.`);
  }
  return gateway;
}

// An internet gateway's edge route table decides where inbound traffic for the subnets goes. Only the VPC's local
// route may carry the configured subnets; a route that sends any part of them elsewhere redirects public ingress.
function gatewayIngressRoutes(table: string, routes: readonly Row[], subnets: readonly Cidr[]): void {
  for (const route of routes) {
    const target = destination(route);
    if (target.kind === "ipv6") continue;
    if (target.kind === "prefix-list") routeInvalid(`The internet gateway's edge route table ${table} has a prefix-list route, so its ingress path to the configured subnets is not proved.`);
    if (onlyGateway(route, "local") && route.State === "active") continue;
    if (subnets.some((subnet) => overlaps(target.cidr, subnet))) {
      routeInvalid(`The internet gateway's edge route table ${table} sends ingress for ${target.text} to a target other than the local route.`);
    }
  }
  for (const subnet of subnets) {
    if (!routes.some((route) => {
      const target = destination(route);
      return target.kind === "ipv4" && isLocal(route) && within(subnet, target.cidr);
    })) routeInvalid(`The internet gateway's edge route table ${table} has no active local route covering a configured subnet.`);
  }
}

async function routedGateway(config: AwsConfig, read: NetworkRead, subnets: readonly Cidr[]): Promise<string> {
  const tables = await list(read, "DescribeRouteTables", { Filters: [{ Name: "vpc-id", Values: [config.vpc] }] });
  const tableIds = new Set<string>();
  const explicit = new Map<string, { id: string; routes: Row[] }>();
  const gatewayAssociations = new Map<string, { id: string; routes: Row[] }>();
  let main: { id: string; routes: Row[] } | undefined;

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
        main = { id, routes };
      } else if (GatewayId === undefined) {
        if (typeof SubnetId !== "string" || !SUBNET_ID.test(SubnetId) || explicit.has(SubnetId)) invalid();
        explicit.set(SubnetId, { id, routes });
      } else {
        if (SubnetId !== undefined || typeof GatewayId !== "string" ||
            !ASSOCIATION_GATEWAY_ID.test(GatewayId) || gatewayAssociations.has(GatewayId)) invalid();
        gatewayAssociations.set(GatewayId, { id, routes });
      }
    }
  }

  if (main === undefined) invalid();
  const [first, second] = config.subnets;
  const firstTable = explicit.get(first) ?? main;
  const secondTable = explicit.get(second) ?? main;
  const gateway = subnetReturnRoutes(firstTable.id, firstTable.routes);
  if (subnetReturnRoutes(secondTable.id, secondTable.routes) !== gateway) invalid();
  const edge = gatewayAssociations.get(gateway);
  if (edge !== undefined) gatewayIngressRoutes(edge.id, edge.routes, subnets);
  return gateway;
}

function publicAccessBlocked(message: string): never {
  throw awsFailure("EVE_AWS_PUBLIC_ACCESS_BLOCKED", message);
}

// VPC Block Public Access is account- and region-wide. Ingress is proved only when the block is off, or a completed
// allow-bidirectional exclusion covers the VPC or both subnets. Eden reads the policy and its exclusions and changes neither.
async function verifyPublicAccess(config: AwsConfig, read: NetworkRead): Promise<void> {
  const options = record((await response(read, "DescribeVpcBlockPublicAccessOptions", {})).VpcBlockPublicAccessOptions);
  const { AwsAccountId, AwsRegion, State, InternetGatewayBlockMode: mode, ExclusionsAllowed } = options;
  if ((AwsAccountId !== undefined && AwsAccountId !== config.account) || (AwsRegion !== undefined && AwsRegion !== config.region)) {
    invalid("AWS returned VPC Block Public Access options for another account or region.");
  }
  if (State === "update-in-progress") publicAccessBlocked("The selected region's VPC Block Public Access setting is still being updated, so public ingress is not proved.");
  if ((State !== "default-state" && State !== "update-complete") ||
      (mode !== "off" && mode !== "block-ingress" && mode !== "block-bidirectional")) {
    publicAccessBlocked("The selected region's VPC Block Public Access state is not proved.");
  }
  if (mode === "off") return;
  if (ExclusionsAllowed !== undefined && ExclusionsAllowed !== "allowed") {
    publicAccessBlocked(`VPC Block Public Access is ${mode} in the selected region and exclusions are not allowed, so internet ingress to the load balancer is blocked.`);
  }
  const prefix = `arn:${awsPartition(config.region)}:ec2:${config.region}:${config.account}:`;
  const vpc = `${prefix}vpc/${config.vpc}`;
  const subnets = config.subnets.map((id) => `${prefix}subnet/${id}`);
  const allowed = new Set<string>();
  for (const exclusion of await list(read, "DescribeVpcBlockPublicAccessExclusions", {})) {
    const { ResourceArn, State: state, InternetGatewayExclusionMode: allows } = exclusion;
    if (!nonempty(ResourceArn) || !nonempty(state)) invalid();
    if (ResourceArn !== vpc && !subnets.includes(ResourceArn)) continue;
    if (state.endsWith("-in-progress")) {
      publicAccessBlocked(`A VPC Block Public Access exclusion for ${ResourceArn.slice(prefix.length)} is still changing (${state}), so public ingress is not proved.`);
    }
    if ((state === "create-complete" || state === "update-complete") && allows === "allow-bidirectional") allowed.add(ResourceArn);
  }
  if (!allowed.has(vpc) && !subnets.every((subnet) => allowed.has(subnet))) {
    publicAccessBlocked(`VPC Block Public Access is ${mode} in the selected region and no completed allow-bidirectional exclusion covers the VPC or both subnets, so internet ingress to the load balancer is blocked.`);
  }
}

export interface AwsSubnetCapacity {
  readonly id: string;
  readonly prefix: number;
  readonly available: number | undefined;
}

// AWS asks for a /27 or larger subnet with at least eight free addresses so a load balancer can scale and replace nodes.
// An existing load balancer already holds its addresses, so this applies only where preflight proved a first creation.
export function requireAwsAlbCapacity(subnets: readonly AwsSubnetCapacity[]): void {
  for (const { id, prefix, available } of subnets) {
    if (prefix <= ALB_MAX_PREFIX && available !== undefined && available >= ALB_MIN_FREE) continue;
    throw new EveCliError({
      code: "EVE_AWS_NETWORK_INVALID", source: "aws",
      message: `Subnet ${id} is a /${prefix} with ${available === undefined ? "an unreported number of" : available} free IPv4 addresses; ` +
        `AWS asks for a /${ALB_MAX_PREFIX} or larger subnet with at least ${ALB_MIN_FREE} free addresses so a load balancer can scale and replace its nodes, ` +
        "and Eden creates one only on subnets that meet it.",
      remediation: `Choose two public subnets of /${ALB_MAX_PREFIX} or larger with at least ${ALB_MIN_FREE} free IPv4 addresses each in different availability zones, ` +
        "set subnets in the AWS config, then rerun eden preflight --target aws with the same selectors.",
    });
  }
}

// The configured subnets' size and free addresses, read fresh where a first CreateStack is about to be sent.
export async function readAwsSubnetCapacity(config: AwsConfig, read: NetworkRead): Promise<readonly AwsSubnetCapacity[]> {
  const subnets = await list(read, "DescribeSubnets", { SubnetIds: [...config.subnets] });
  if (subnets.length !== 2) invalid("The configured subnets are not proved available in the selected VPC.");
  return config.subnets.map((id) => {
    const subnet = subnets.find((row) => row.SubnetId === id);
    const available = subnet?.AvailableIpAddressCount;
    if (subnet === undefined || !inVpc(subnet, config) || subnet.State !== "available" || !ipv4Cidr(subnet.CidrBlock) ||
        (available !== undefined && (!Number.isSafeInteger(available) || (available as number) < 0))) {
      invalid("The configured subnets are not proved available in the selected VPC.");
    }
    return { id, prefix: Number((subnet.CidrBlock as string).split("/")[1]), available: available as number | undefined };
  });
}

function requireAwsCertificateScope(config: AwsConfig): void {
  const scope = `arn:${awsPartition(config.region)}:acm:${config.region}:${config.account}:certificate/`;
  if (!config.certificateArn.startsWith(scope) || !AWS_UUID.test(config.certificateArn.slice(scope.length)) ||
      !isAwsHostname(config.hostname)) {
    invalid("The AWS certificate scope or hostname is invalid.");
  }
}

export async function verifyAwsNetwork(config: AwsConfig, read: NetworkRead, now: () => number): Promise<readonly AwsSubnetCapacity[]> {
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
        (subnet.Ipv6Native !== undefined && subnet.Ipv6Native !== false) ||
        (subnet.AvailableIpAddressCount !== undefined && (!Number.isSafeInteger(subnet.AvailableIpAddressCount) ||
          (subnet.AvailableIpAddressCount as number) < 0))) || !distinctZones(first, second)) {
    invalid("The configured subnets are not proved available for IPv4 in different availability zones in the selected VPC.");
  }
  const blocks = [first, second].map((subnet) => cidr(subnet.CidrBlock as string));
  const capacity = [first, second].map((subnet, index) => ({
    id: subnet.SubnetId as string, prefix: blocks[index]!.bits, available: subnet.AvailableIpAddressCount as number | undefined,
  }));

  await verifyPublicAccess(config, read);

  const gatewayId = await routedGateway(config, read, blocks);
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
  return capacity;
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
