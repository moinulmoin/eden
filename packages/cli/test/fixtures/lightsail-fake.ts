import { readFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";

import type { AwsApi, AwsClock, AwsData } from "../../src/eve-aws-api.js";
import { AwsRequestFailure } from "../../src/eve-aws-api.js";
import type { EveLightsailSshRunner } from "../../src/eve-lightsail-access.js";

// A fake Lightsail that behaves as the live test (reports/EDEN-131.md) measured, paired with a fake ssh client that
// honestly models the credential contract. Behaviors carried from the report:
//
// - CreateInstances: the instance appears pending and reaches running about 33 seconds later; the default firewall
//   is 80 and 22 open to the world on both families, no 443.
// - GetInstanceAccessDetails: every call returns FRESH key and certificate material valid exactly 13 minutes;
//   expiresAt never populates; host keys are EMPTY until Lightsail itself reaches sshd to witness them, which the
//   live run measured needs port 22 open for the cidrListAliases entry lightsail-connect or the world, plus the
//   booted sshd being up (about forty seconds after creation); once witnessed the keys stay returned, the
//   certificate is the real ECDSA shape ecdsa-sha2-nistp256-cert-v01@openssh.com, the publicKey of every host key
//   is bare base64 without the algorithm prefix, and the username is ubuntu.
// - PutInstancePublicPorts replaces the whole set; a v4-only rule reads back with an empty ipv6Cidrs list.
// - Static IPs carry no tags; identity is name plus ARN.
// - Any historical AutoSnapshot enablement, even disabled, blocks DeleteInstance without forceDeleteAddOns.
// - Automatic snapshots die with the instance; manual snapshots survive it and keep billing.
// - NotFoundException is the absence answer of every read; deletes are rerunnable.
//
// Replies can be dropped per action (the write lands or not, the caller never sees the answer), reads can fail
// transiently, and actions can be denied, which is what the lost-reply and killed-command tests drive.

export const FAKE_ACCOUNT = "123456789012";
export const FAKE_REGION = "us-east-1";
export const CALLER_IPV4 = "198.51.100.23";

export function serviceError(code: string, httpStatus = 400): AwsRequestFailure {
  return new AwsRequestFailure({
    name: code, message: `fake ${code}`, Code: code,
    $fault: "client", $metadata: { httpStatusCode: httpStatus, requestId: "fake-request" },
    $response: { statusCode: httpStatus },
  });
}

export function transportError(): AwsRequestFailure {
  return new AwsRequestFailure(Object.assign(new Error("fake timeout"), { name: "TimeoutError", $metadata: {} }));
}

// A virtual clock: sleep advances it, so polls and budgets complete in milliseconds of real time while the fake's
// simulated elapsed times (boot, credential expiry) stay honest.
export function fakeClock(start = Date.parse("2026-12-22T12:00:00.000Z")): AwsClock {
  let time = start;
  return {
    now: () => time,
    sleep: async (ms: number) => {
      time += ms;
    },
    jitter: () => 0.5,
  };
}

// Every instance gets its own host keys, derived from its name, because a replacement or a restored copy never
// keeps the original keys — the live test measured new host keys after a restore. Sharing one global set would let
// a session pin for one server authenticate another.
export function hostKeysOf(arn: string): readonly { algorithm: string; publicKey: string }[] {
  // A digest of the whole ARN: any change anywhere in the resource identifier — including the unique id at its
  // end — changes every key. Taking base64 of the raw ARN instead kept the shared prefix and never changed.
  // Standard base64, because ssh host keys are: the access validation rejects base64url's - and _ characters.
  const suffix = createHash("sha256").update(arn).digest("base64").slice(0, 32);
  return [
    { algorithm: "ecdsa-sha2-nistp256", publicKey: `AAAAE2VjZHNhLXNoYTItbmlzdHAyNTY${suffix}` },
    { algorithm: "ssh-ed25519", publicKey: `AAAAC3NzaC1lZDI1NTE5${suffix}` },
    { algorithm: "ssh-rsa", publicKey: `AAAAB3NzaC1yc2U${suffix}` },
  ];
}

const KEY_VALIDITY_MS = 13 * 60 * 1000;

interface FakeInstance {
  name: string;
  arn: string;
  tags: { key: string; value: string }[];
  createdAt: number;
  ports: AwsData[];
  addOns: AwsData[];
  issuances: { at: number; material: string }[];
  /** Lightsail witnessed the host keys over ssh at this time; keys stay witnessed until a restore. */
  keysWitnessedAt?: number;
  /** sshd counts as up this long after the creation or the restore; witnessing before then is impossible. */
  witnessBaseAt: number;
}

interface FakeStaticIp {
  name: string;
  arn: string;
  address: string;
  createdAt: number;
  attachedTo?: string;
}

interface FakeSnapshot {
  name: string;
  arn: string;
  fromInstanceName: string;
  fromInstanceArn: string;
  sizeInGb: number;
  isFromAutoSnapshot: boolean;
}

export interface FakeLightsailControl {
  /** Actions whose write replies are dropped after landing (the caller sees a transport failure). */
  readonly lose: Set<string>;
  /** Actions whose writes never land at all. */
  readonly refuse: Set<string>;
  /** Read actions that fail with a transport error until cleared. */
  readonly readOutage: Set<string>;
  /** Actions answered with a 403 access denial. */
  readonly deny: Set<string>;
  /** Milliseconds after which a created instance turns running; 33_000 matches the live measurement. */
  bootMs: number;
  /** Milliseconds after creation or restore before sshd is up for Lightsail's own witness probe; the live run
   * measured host keys appearing within seconds once the firewall let the probe through after sshd was up. */
  sshdUpMs: number;
  /** Milliseconds after the instance deletion before its static IPs detach; 0 detaches inside the delete write. */
  detachMs: number;
  /** Emit static IP reads without the attachment fields, as an AWS reply missing them would look. */
  omitAttachmentFields: boolean;
  /** Detach every static IP without telling anyone (a foreign actor). */
  foreignDetach(): void;
  /** Swap the recorded instances onto foreign ARNs without birth tags. */
  foreignSwap(): void;
  /** Attach every static IP to a foreign resource name. */
  foreignAttach(): void;
  preplantForeignInstance(name: string): void;
  preplantForeignIp(name: string): void;
  /** Add a manual snapshot of the instance, as a user's own copy would. */
  addManualSnapshot(instanceName: string): void;
  /** Add an automatic snapshot, as the daily job would. */
  addAutoSnapshot(instanceName: string): void;
  /** Disable the auto-snapshot add-on after it was enabled. */
  disableAutoSnapshot(): void;
  /** Replace the instance with a restored copy, as EDEN-131 measured a snapshot restore behaves: new ARN, new host
   * keys, the boot-default firewall with 22 open to the world, and no credential material carried over. */
  restoreInstance(name: string): void;
}

export interface FakeAws {
  readonly api: AwsApi;
  readonly control: FakeLightsailControl;
  readonly writes: readonly { action: string; input: AwsData }[];
  /** Read action names in the order they were served, for freshness assertions. */
  readonly reads: string[];
  instanceNames(): string[];
  staticIpNames(): string[];
  instance(name: string): FakeInstance | undefined;
  staticIp(name: string): FakeStaticIp | undefined;
  /** The attachment as of now, honoring the asynchronous detach window. */
  ipAttachedTo(ip: FakeStaticIp): string | undefined;
  /** The instance an address currently reaches: its attached static IP, or the ephemeral pre-attach address. */
  instanceBehindAddress(address: string): FakeInstance | undefined;
  snapshots(): readonly FakeSnapshot[];
  /** The latest issued key material of an instance, for the ssh fake's expiry checks. */
  validKeyMaterial(instanceName: string, at: number): readonly string[];
}

export function fakeLightsail(clock: AwsClock): FakeAws {
  const instances = new Map<string, FakeInstance>();
  const staticIps = new Map<string, FakeStaticIp>();
  const snapshots: FakeSnapshot[] = [];
  const writes: { action: string; input: AwsData }[] = [];
  const reads: string[] = [];
  let staticIpCounter = 0;

  const control: FakeLightsailControl = {
    lose: new Set(),
    refuse: new Set(),
    readOutage: new Set(),
    deny: new Set(),
    bootMs: 33_000,
    sshdUpMs: 45_000,
    detachMs: 0,
    omitAttachmentFields: false,
    foreignDetach() {
      for (const ip of staticIps.values()) delete ip.attachedTo;
    },
    foreignSwap() {
      for (const [name, instance] of instances) {
        instances.set(name, { ...instance, arn: `${instance.arn}-foreign`, tags: [] });
      }
    },
    foreignAttach() {
      for (const ip of staticIps.values()) ip.attachedTo = "someone-elses-server";
    },
    preplantForeignInstance(name) {
      instances.set(name, {
        name, arn: `arn:aws:lightsail:${FAKE_REGION}:${FAKE_ACCOUNT}:Instance/foreign-0000-0000-0000`,
        tags: [], createdAt: clock.now() - 300_000,
        ports: defaultPorts(), addOns: [], issuances: [], witnessBaseAt: clock.now() - 300_000,
      });
    },
    preplantForeignIp(name) {
      staticIps.set(name, {
        name, arn: `arn:aws:lightsail:${FAKE_REGION}:${FAKE_ACCOUNT}:StaticIp/foreign-ip-0000`,
        address: nextAddress(), createdAt: clock.now() - 300_000, attachedTo: "someone-elses-server",
      });
    },
    addManualSnapshot(instanceName) {
      const instance = instances.get(instanceName);
      if (instance === undefined) throw new Error("no such fake instance");
      snapshots.push({
        name: `${instanceName}-manual-copy`,
        arn: `arn:aws:lightsail:${FAKE_REGION}:${FAKE_ACCOUNT}:InstanceSnapshot/manual-0000`,
        fromInstanceName: instanceName, fromInstanceArn: instance.arn, sizeInGb: 60, isFromAutoSnapshot: false,
      });
    },
    addAutoSnapshot(instanceName) {
      const instance = instances.get(instanceName);
      if (instance === undefined) throw new Error("no such fake instance");
      snapshots.push({
        name: `${instanceName}-auto-2026-12-22`,
        arn: `arn:aws:lightsail:${FAKE_REGION}:${FAKE_ACCOUNT}:InstanceSnapshot/auto-0000`,
        fromInstanceName: instanceName, fromInstanceArn: instance.arn, sizeInGb: 60, isFromAutoSnapshot: true,
      });
    },
    disableAutoSnapshot() {
      for (const instance of instances.values()) {
        for (const addOn of instance.addOns) {
          if (addOn.name === "AutoSnapshot") addOn.status = "Disabled";
        }
      }
    },
    restoreInstance(name) {
      const instance = instances.get(name);
      if (instance === undefined) throw new Error("no such fake instance");
      // The restore keeps name, tags and creation time — they are the volume's identity — but everything the
      // boot decides fresh is fresh: the ARN, the host keys (they derive from the ARN), the firewall and the
      // issued credentials.
      instances.set(name, {
        ...instance,
        arn: `arn:aws:lightsail:${FAKE_REGION}:${FAKE_ACCOUNT}:Instance/restored-${randomUUID()}`,
        ports: defaultPorts(), issuances: [], keysWitnessedAt: undefined, witnessBaseAt: clock.now(),
      });
    },
  };

  function nextAddress(): string {
    staticIpCounter += 1;
    return `192.0.2.${staticIpCounter}`;
  }

  function defaultPorts(): AwsData[] {
    return [
      { fromPort: 80, toPort: 80, protocol: "tcp", accessDirection: "inbound", accessType: "public", accessFrom: "0.0.0.0/0", cidrs: ["0.0.0.0/0"], ipv6Cidrs: ["::/0"] },
      { fromPort: 22, toPort: 22, protocol: "tcp", accessDirection: "inbound", accessType: "public", accessFrom: "0.0.0.0/0", cidrs: ["0.0.0.0/0"], ipv6Cidrs: ["::/0"] },
    ];
  }

  // Writes that land apply their effect even when the reply is dropped; writes in refuse never land at all.
  // Service refusals from inside apply (AlreadyExists, NotFound, the addon gate) are answered errors, never lost.
  function write(action: string, input: AwsData, apply: () => void): { operations: object[] } {
    if (control.deny.has(action)) throw serviceError("AccessDeniedException", 403);
    if (control.refuse.has(action)) throw transportError();
    writes.push({ action, input });
    apply();
    if (control.lose.has(action)) throw transportError();
    return { operations: [{}] };
  }

  function instanceView(instance: FakeInstance): AwsData {
    const running = clock.now() - instance.createdAt >= control.bootMs;
    const attached = [...staticIps.values()].find((ip) => attachedToNow(ip) === instance.name);
    return {
      name: instance.name,
      arn: instance.arn,
      createdAt: new Date(instance.createdAt),
      location: { regionName: FAKE_REGION, availabilityZone: `${FAKE_REGION}a` },
      resourceType: "Instance",
      tags: instance.tags.map((tag) => ({ ...tag })),
      blueprintId: "ubuntu_24_04",
      bundleId: "small_3_0",
      state: { name: running ? "running" : "pending" },
      publicIpAddress: attached?.address ?? "203.0.113.9",
      networking: { ports: instance.ports },
      addOns: instance.addOns,
    };
  }

  function attachedToNow(ip: FakeStaticIp): string | undefined {
    const pending = (ip as { detachAt?: number }).detachAt;
    if (ip.attachedTo !== undefined && pending !== undefined && clock.now() >= pending) {
      delete ip.attachedTo;
      delete (ip as { detachAt?: number }).detachAt;
    }
    return ip.attachedTo;
  }

  function staticIpView(ip: FakeStaticIp): AwsData {
    const view: AwsData = {
      name: ip.name, arn: ip.arn,
      location: { regionName: FAKE_REGION }, resourceType: "StaticIp",
      ipAddress: ip.address, createdAt: new Date(ip.createdAt),
    };
    if (!control.omitAttachmentFields) {
      const attachedTo = attachedToNow(ip);
      Object.assign(view, attachedTo === undefined ? { isAttached: false } : { isAttached: true, attachedTo });
    }
    return view;
  }

  const api: AwsApi = {
    async assertScope() {},
    async read(action, input) {
      if (control.readOutage.has(action)) throw transportError();
      if (control.deny.has(action)) throw serviceError("AccessDeniedException", 403);
      reads.push(action);
      switch (action) {
        case "GetInstance": {
          const instance = instances.get(String(input.instanceName));
          if (instance === undefined) throw serviceError("NotFoundException", 400);
          return { instance: instanceView(instance) };
        }
        case "GetStaticIp": {
          const ip = staticIps.get(String(input.staticIpName));
          if (ip === undefined) throw serviceError("NotFoundException", 400);
          return { staticIp: staticIpView(ip) };
        }
        case "GetInstanceAccessDetails": {
          const instance = instances.get(String(input.instanceName));
          if (instance === undefined) throw serviceError("NotFoundException", 400);
          const material = `${instance.name}-key-${instance.issuances.length + 1}`;
          instance.issuances.push({ at: clock.now(), material });
          const attached = [...staticIps.values()].find((ip) => ip.attachedTo === instance.name);
          // Lightsail witnesses the host keys over port 22 itself: only while a port-22 rule covers the
          // lightsail-connect alias or the world, and only once sshd is up. Once witnessed the keys stay
          // witnessed for the volume's lifetime — a restore brings fresh keys that witness the same way.
          if (instance.keysWitnessedAt === undefined &&
              clock.now() - instance.witnessBaseAt >= control.sshdUpMs &&
              instance.ports.some((port) => {
                if (port.fromPort !== 22 || port.toPort !== 22) return false;
                const cidrs = port.cidrs as string[] | undefined;
                const aliases = port.cidrListAliases as string[] | undefined;
                return (Array.isArray(cidrs) && cidrs.includes("0.0.0.0/0")) ||
                  (Array.isArray(aliases) && aliases.includes("lightsail-connect"));
              })) {
            instance.keysWitnessedAt = clock.now();
          }
          const witnessed = instance.keysWitnessedAt;
          return {
            accessDetails: {
              instanceName: instance.name,
              username: "ubuntu",
              ipAddress: attached?.address,
              privateKey: `-----BEGIN PRIVATE KEY-----\nFAKE-KEY-MATERIAL ${material}\n-----END PRIVATE KEY-----\n`,
              certKey: `ecdsa-sha2-nistp256-cert-v01@openssh.com AAAACERTFAKE ${material}`,
              hostKeys: witnessed === undefined ? [] : hostKeysOf(instance.arn).map((key) => ({
                algorithm: key.algorithm, publicKey: key.publicKey,
                fingerprintSHA256: `SHA256:fake-${key.algorithm}`,
                witnessedAt: new Date(witnessed),
              })),
            },
          };
        }
        case "GetInstanceSnapshots": {
          return { instanceSnapshots: snapshots.map((snapshot) => ({ ...snapshot, createdAt: new Date() })) };
        }
        default:
          throw new Error(`the fake does not implement read ${action}`);
      }
    },
    async write(action, input) {
      switch (action) {
        case "CreateInstances":
          return write(action, input, () => {
            for (const name of input.instanceNames as string[]) {
              if (instances.has(name)) throw serviceError("AlreadyExistsException");
              const tags = [...(input.tags as { key: string; value: string }[] | undefined) ?? []];
              instances.set(name, {
                name,
                arn: `arn:aws:lightsail:${FAKE_REGION}:${FAKE_ACCOUNT}:Instance/${randomUUID()}`,
                tags, createdAt: clock.now(),
                ports: defaultPorts(), addOns: [], issuances: [], witnessBaseAt: clock.now(),
              });
            }
          });
        case "AllocateStaticIp":
          return write(action, input, () => {
            const name = String(input.staticIpName);
            if (staticIps.has(name)) throw serviceError("AlreadyExistsException");
            staticIps.set(name, {
              name, arn: `arn:aws:lightsail:${FAKE_REGION}:${FAKE_ACCOUNT}:StaticIp/${randomUUID()}`,
              address: nextAddress(), createdAt: clock.now(),
            });
          });
        case "AttachStaticIp":
          return write(action, input, () => {
            const ip = staticIps.get(String(input.staticIpName));
            const instance = instances.get(String(input.instanceName));
            if (ip === undefined || instance === undefined) throw serviceError("NotFoundException");
            ip.attachedTo = instance.name;
          });
        case "PutInstancePublicPorts":
          return write(action, input, () => {
            const instance = instances.get(String(input.instanceName));
            if (instance === undefined) throw serviceError("NotFoundException");
            instance.ports = (input.portInfos as AwsData[]).map((info) => ({
              ...info, accessDirection: "inbound", accessType: "public", accessFrom: (info.cidrs as string[])?.[0],
              // A v4-only rule reads back with an empty IPv6 list, never a ::/0 leak.
              ...(info.ipv6Cidrs === undefined ? { ipv6Cidrs: [] } : {}),
            }));
          });
        case "EnableAddOn":
          return write(action, input, () => {
            const instance = instances.get(String(input.resourceName));
            if (instance === undefined) throw serviceError("NotFoundException");
            const request = input.addOnRequest as AwsData;
            const existing = instance.addOns.find((addOn) => addOn.name === "AutoSnapshot");
            if (existing !== undefined) {
              existing.status = "Enabled";
            } else {
              instance.addOns.push({
                name: "AutoSnapshot", status: "Enabled",
                snapshotTimeOfDay: (request.autoSnapshotAddOnRequest as AwsData)?.snapshotTimeOfDay,
              });
            }
          });
        case "DeleteInstance":
          return write(action, input, () => {
            const instance = instances.get(String(input.instanceName));
            if (instance === undefined) throw serviceError("NotFoundException");
            if (input.forceDeleteAddOns !== true && instance.addOns.length > 0) {
              throw serviceError("InvalidInputException");
            }
            instances.delete(instance.name);
            const detachedAt = clock.now() + control.detachMs;
            for (const ip of staticIps.values()) {
              // The detach is asynchronous in the service: with detachMs it completes only once the clock passes it.
              if (ip.attachedTo === instance.name) (ip as { detachAt?: number }).detachAt = detachedAt;
            }
            // Automatic snapshots die with the instance; manual ones survive.
            for (let i = snapshots.length - 1; i >= 0; i--) {
              if (snapshots[i]!.isFromAutoSnapshot && snapshots[i]!.fromInstanceArn === instance.arn) snapshots.splice(i, 1);
            }
          });
        case "ReleaseStaticIp":
          return write(action, input, () => {
            const ip = staticIps.get(String(input.staticIpName));
            if (ip === undefined) throw serviceError("NotFoundException");
            staticIps.delete(ip.name);
          });
        default:
          throw new Error(`the fake does not implement write ${action}`);
      }
    },
  };

  return {
    api,
    control,
    writes,
    reads,
    instanceNames: () => [...instances.keys()],
    staticIpNames: () => [...staticIps.keys()],
    instance: (name) => instances.get(name),
    staticIp: (name) => staticIps.get(name),
    instanceBehindAddress: (address) => {
      for (const instance of instances.values()) {
        const attached = [...staticIps.values()].find((ip) => attachedToNow(ip) === instance.name);
        if (attached?.address === address) return instance;
        if (attached === undefined && address === "203.0.113.9") return instance;
      }
      return undefined;
    },
    snapshots: () => [...snapshots],
    ipAttachedTo: (ip) => attachedToNow(ip),
    validKeyMaterial: (instanceName, at) => (instances.get(instanceName)?.issuances ?? [])
      .filter((issuance) => at - issuance.at <= KEY_VALIDITY_MS)
      .map((issuance) => issuance.material),
  };
}

// The fake ssh client: honors the exact argument contract of eve-lightsail-access, reads the real files the
// session setup wrote, and enforces what the live test measured — a master only establishes when port 22 is open
// for the caller, key material only authenticates within 13 minutes of issuance, strict host key checking means the
// known_hosts line must carry the exact host, algorithm and key, and multiplexing over a dead master fails.
export function fakeSshRunner(
  aws: FakeAws, clock: AwsClock, log: string[],
  options: { firewallOpen?: (host: string) => boolean } = {},
): EveLightsailSshRunner {
  const masters = new Map<string, { host: string }>();
  // The honest gate: port 22 of the instance behind this address must cover the caller's IPv4, exactly as the
  // stateful firewall the live test measured behaves. An established master is unaffected — it never reopens.
  const open = options.firewallOpen ?? ((host: string) => {
    for (const name of aws.instanceNames()) {
      const instance = aws.instance(name);
      if (instance === undefined) continue;
      const covers = instance.ports.some((port) => {
        const cidrs = port.cidrs as string[] | undefined;
        return port.fromPort === 22 && port.toPort === 22 && Array.isArray(cidrs) &&
          (cidrs.includes("0.0.0.0/0") || cidrs.includes(`${CALLER_IPV4}/32`));
      });
      const attached = aws.staticIpNames().some((ipName) => {
        const ip = aws.staticIp(ipName);
        return ip !== undefined && aws.ipAttachedTo(ip) === name && ip.address === host;
      });
      if ((attached || host === "203.0.113.9") && covers) return true;
    }
    return false;
  });

  function option(argv: readonly string[], name: string): string | undefined {
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === "-o" && argv[i + 1]?.startsWith(`${name}=`)) return argv[i + 1]!.slice(name.length + 1);
    }
    return undefined;
  }

  async function authenticate(argv: readonly string[]): Promise<boolean> {
    const identityFile = option(argv, "IdentityFile");
    const knownHosts = option(argv, "UserKnownHostsFile");
    const host = argv.map((arg) => /@([^@\s]+)$/u.exec(arg)?.[1]).find((h) => h !== undefined) ?? "";
    if (identityFile === undefined || knownHosts === undefined || host === "") return false;
    let key: string;
    let cert: string;
    let hosts: string;
    try {
      [key, cert, hosts] = await Promise.all([
        readFile(identityFile, "utf8"), readFile(`${identityFile}-cert.pub`, "utf8"), readFile(knownHosts, "utf8"),
      ]);
    } catch {
      return false;
    }
    // Strict checking: the host's line must carry the exact algorithm and bare-base64 key of the instance that is
    // actually behind this address right now — never the keys of some other instance, however related by name.
    const behind = aws.instanceBehindAddress(host);
    if (behind === undefined) return false;
    const line = hosts.split("\n").find((entry) => entry.startsWith(`${host} `));
    if (line === undefined) return false;
    const [, algorithm, key64] = line.split(" ");
    if (!hostKeysOf(behind.arn).some((hostKey) => hostKey.algorithm === algorithm && hostKey.publicKey === key64)) return false;
    // Credentials authenticate only within 13 minutes of their issuance, and only on the instance they were issued
    // for — which must be the instance behind this address.
    const material = /FAKE-KEY-MATERIAL (\S+)/u.exec(key)?.[1];
    const certMaterial = /AAAACERTFAKE (\S+)/u.exec(cert)?.[1];
    if (material === undefined || material !== certMaterial) return false;
    const instanceName = material.replace(/-key-\d+$/u, "");
    if (instanceName !== behind.name) return false;
    return aws.validKeyMaterial(instanceName, clock.now()).includes(material);
  }

  return {
    async run(argv) {
      const controlPath = option(argv, "ControlPath") ?? "";
      const host = argv.map((arg) => /@([^@\s]+)$/u.exec(arg)?.[1]).find((h) => h !== undefined) ?? "";
      if (argv[0] === "-O") {
        const mode = argv[1];
        if (mode === "check") {
          return masters.has(controlPath) ? { code: 0, stderr: "" } : { code: 255, stderr: "Control socket connect: no such master" };
        }
        if (mode === "exit") {
          masters.delete(controlPath);
          log.push(`ssh-exit ${host}`);
          return { code: 0, stderr: "" };
        }
        return { code: 255, stderr: "unknown multiplex command" };
      }
      if (argv.includes("-M")) {
        // A master opens a fresh connection: it needs the firewall open for the caller, valid unexpired
        // credentials and pinned host keys. After 13 minutes the same material is refused.
        if (!open(host)) {
          log.push(`ssh-master-timeout ${host}`);
          return { code: 255, stderr: "Connection timed out" };
        }
        if (!await authenticate(argv)) {
          log.push(`ssh-master-refused ${host}`);
          return { code: 255, stderr: "Permission denied (publickey)" };
        }
        masters.set(controlPath, { host });
        log.push(`ssh-master ${host}`);
        return { code: 0, stderr: "" };
      }
      // A multiplexed command: succeeds only over a live master, never by direct connection.
      if (!masters.has(controlPath)) {
        return { code: 255, stderr: "Control socket connect: master is gone" };
      }
      log.push(`ssh-roundtrip ${host}`);
      return { code: 0, stderr: "" };
    },
  };
}
