import { homedir } from "node:os";
import { join } from "node:path";
import {
  DescribeAvailabilityZonesCommand, DescribeInstancesCommand, DescribeInstanceTypeOfferingsCommand, DescribeRegionsCommand, DescribeTagsCommand, EC2Client,
  StartInstancesCommand, StopInstancesCommand, type _InstanceType,
} from "@aws-sdk/client-ec2";
import { DescribeDBInstancesCommand, RDSClient, StartDBInstanceCommand, StopDBInstanceCommand } from "@aws-sdk/client-rds";
import { GetHostedZoneCommand, ListHostedZonesCommand, ListResourceRecordSetsCommand, Route53Client, type HostedZone } from "@aws-sdk/client-route-53";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import { fromIni } from "@aws-sdk/credential-providers";
import type { Choice } from "../shared/contract";
import { DeployError, type PowerContext, type StoredCredentials, type TargetAdapter } from "../shared/internal";
import { BOOT_LINES } from "../ssh/boot-log";
import {
  ADDRESS_RECORDS, cloudVars, credentialsFor, fail, inZone, machinesOf, mustCheckRecord, noSuitableRegion, recordTaken, sshAt, unnamedAccount, unreachable,
  zoneMismatch,
} from "./common";
import { addressesOf, reach, vanished } from "./power";
import { projectError, validateCloud } from "./validate";

type AwsCredentials = Extract<StoredCredentials, { target: "aws" }>;

/** The seam for tests: nothing outside the default reads a profile or reaches AWS. */
export interface AwsClients {
  ec2(credentials: AwsCredentials, region: string): Pick<EC2Client, "send">;
  rds(credentials: AwsCredentials, region: string): Pick<RDSClient, "send">;
  route53(credentials: AwsCredentials): Pick<Route53Client, "send">;
  sts(credentials: AwsCredentials): Pick<STSClient, "send">;
}

const DEFAULT_REGION = "us-east-1";

function keysOf(c: Extract<AwsCredentials, { kind: "keys" }>) {
  const sessionToken = c.sessionToken?.trim();
  return { accessKeyId: c.accessKeyId.trim(), secretAccessKey: c.secretAccessKey.trim(), ...(sessionToken ? { sessionToken } : {}) };
}

/**
 * A saved sign-in, always from ~/.aws: the files listAwsProfiles offers and the ones Terraform reads,
 * whose process gets no AWS_* variable of the user's. Otherwise the app could check one account and
 * deploy to another.
 */
export function profileCredentials(profile: string, region: string): ReturnType<typeof fromIni> {
  // The SDK drops the paths below when the profile, or the one it builds on, uses single sign-on.
  delete process.env.AWS_SHARED_CREDENTIALS_FILE;
  delete process.env.AWS_CONFIG_FILE;
  const folder = join(homedir(), ".aws");
  return fromIni({
    profile, filepath: join(folder, "credentials"), configFilepath: join(folder, "config"), clientConfig: { region },
    // The SDK would remember the files for as long as the app runs; Terraform reads them each time.
    ignoreCache: true,
  });
}

function clientConfig(c: AwsCredentials, region: string) {
  return {
    region,
    credentials: c.kind === "keys" ? keysOf(c) : profileCredentials(c.profile, region),
    maxAttempts: 3,
    requestHandler: { connectionTimeout: 10_000, requestTimeout: 30_000 },
  };
}

const realClients: AwsClients = {
  ec2: (c, region) => new EC2Client(clientConfig(c, region)),
  rds: (c, region) => new RDSClient(clientConfig(c, region)),
  route53: (c) => new Route53Client(clientConfig(c, DEFAULT_REGION)),
  sts: (c) => new STSClient(clientConfig(c, DEFAULT_REGION)),
};

/** x86-64 types on Nitro (the data disk is found by its NVMe id), with memory enough to build an image. */
const SIZES: Choice[] = [
  { value: "t3.small", label: "Smallest (t3.small)", detail: "2 vCPU, 2 GB memory", memoryMb: 2048, vcpus: 2 },
  { value: "t3.medium", label: "Small (t3.medium)", detail: "2 vCPU, 4 GB memory", memoryMb: 4096, vcpus: 2 },
  { value: "t3.large", label: "Medium (t3.large)", detail: "2 vCPU, 8 GB memory", memoryMb: 8192, vcpus: 2 },
  { value: "t3.xlarge", label: "Large (t3.xlarge)", detail: "4 vCPU, 16 GB memory", memoryMb: 16384, vcpus: 4 },
  { value: "m6i.large", label: "Steady (m6i.large)", detail: "2 vCPU, 8 GB memory", memoryMb: 8192, vcpus: 2, steady: true },
  { value: "m6i.xlarge", label: "Steady, large (m6i.xlarge)", detail: "4 vCPU, 16 GB memory", memoryMb: 16384, vcpus: 4, steady: true },
  { value: "m6i.2xlarge", label: "Steady, largest (m6i.2xlarge)", detail: "8 vCPU, 32 GB memory", memoryMb: 32768, vcpus: 8, steady: true },
  { value: "c7i.large", label: "Fast processor (c7i.large)", detail: "2 vCPU, 4 GB memory", memoryMb: 4096, vcpus: 2, steady: true },
];

/** PostgreSQL in Amazon RDS, in one zone. Every region with these has them in two zones at least. */
const DATABASE_SIZES: Choice[] = [
  { value: "db.t4g.micro", label: "Small (db.t4g.micro)", detail: "2 vCPU, 1 GB memory", memoryMb: 1024 },
  { value: "db.t4g.small", label: "Medium (db.t4g.small)", detail: "2 vCPU, 2 GB memory", memoryMb: 2048 },
  { value: "db.t4g.medium", label: "Large (db.t4g.medium)", detail: "2 vCPU, 4 GB memory", memoryMb: 4096 },
  { value: "db.t4g.large", label: "Larger (db.t4g.large)", detail: "2 vCPU, 8 GB memory", memoryMb: 8192 },
  { value: "db.t4g.xlarge", label: "Largest (db.t4g.xlarge)", detail: "4 vCPU, 16 GB memory", memoryMb: 16384 },
];

const DEFAULT_SIZE = "t3.medium";

const REGION_NAMES: Record<string, string> = {
  "af-south-1": "Africa (Cape Town)", "ap-east-1": "Asia Pacific (Hong Kong)", "ap-east-2": "Asia Pacific (Taipei)",
  "ap-northeast-1": "Asia Pacific (Tokyo)", "ap-northeast-2": "Asia Pacific (Seoul)", "ap-northeast-3": "Asia Pacific (Osaka)",
  "ap-south-1": "Asia Pacific (Mumbai)", "ap-south-2": "Asia Pacific (Hyderabad)", "ap-southeast-1": "Asia Pacific (Singapore)",
  "ap-southeast-2": "Asia Pacific (Sydney)", "ap-southeast-3": "Asia Pacific (Jakarta)", "ap-southeast-4": "Asia Pacific (Melbourne)",
  "ap-southeast-5": "Asia Pacific (Malaysia)", "ap-southeast-7": "Asia Pacific (Thailand)", "ca-central-1": "Canada (Central)",
  "ca-west-1": "Canada West (Calgary)", "eu-central-1": "Europe (Frankfurt)", "eu-central-2": "Europe (Zurich)",
  "eu-north-1": "Europe (Stockholm)", "eu-south-1": "Europe (Milan)", "eu-south-2": "Europe (Spain)", "eu-west-1": "Europe (Ireland)",
  "eu-west-2": "Europe (London)", "eu-west-3": "Europe (Paris)", "il-central-1": "Israel (Tel Aviv)", "me-central-1": "Middle East (UAE)",
  "me-south-1": "Middle East (Bahrain)", "mx-central-1": "Mexico (Central)", "sa-east-1": "South America (São Paulo)",
  "us-east-1": "US East (N. Virginia)", "us-east-2": "US East (Ohio)", "us-west-1": "US West (N. California)", "us-west-2": "US West (Oregon)",
};

const REFUSED_KEY = new Set([
  "InvalidClientTokenId", "UnrecognizedClientException", "AuthFailure", "SignatureDoesNotMatch", "InvalidAccessKeyId",
  "IncompleteSignature", "MissingAuthenticationToken", "InvalidSignatureException",
]);
const EXPIRED = new Set(["ExpiredToken", "ExpiredTokenException", "RequestExpired", "TokenRefreshRequired"]);
const DENIED = new Set(["AccessDenied", "AccessDeniedException", "UnauthorizedOperation"]);

/** By name only: the SDK's own text can carry request data, and tells people to run a command. */
function errorFor(error: unknown, credentials: AwsCredentials): DeployError {
  if (error instanceof DeployError) return error;
  const { name = "", $metadata } = (error ?? {}) as { name?: string; $metadata?: { httpStatusCode?: number } };
  const refused = REFUSED_KEY.has(name);
  if (credentials.kind === "profile" && (refused || EXPIRED.has(name) || /^(CredentialsProviderError|TokenProviderError|UnauthorizedException|ForbiddenException|ProviderError|InvalidGrantException)$/.test(name))) {
    return fail(
      `The saved AWS sign-in "${credentials.profile}" is not working.`,
      "Its session may have expired or never started. Choose to connect with an access key instead, or sign in to AWS again the way you usually do and retry.",
    );
  }
  if (EXPIRED.has(name)) {
    return fail("These AWS credentials have expired.", "Create a new access key in AWS and connect with it. If the key is new, check that this computer's clock is right.");
  }
  if (refused) {
    return fail("AWS did not accept this access key.", "Check that you copied all of the access key ID and the secret access key, and that the key is active.");
  }
  if (DENIED.has(name)) {
    return fail(
      "This AWS user is not allowed to do what a deployment needs.",
      "Ask whoever manages the AWS account to give the user full access to EC2, and to Route 53 if the app should create the DNS record.",
    );
  }
  if (name === "InsufficientInstanceCapacity") {
    return fail("AWS has no free server of this size right now.", "Try again in a few minutes. This is at AWS and not about your account, and it usually passes.");
  }
  if (name === "OptInRequired" || name === "PendingVerification") {
    return fail("AWS has not finished setting up this account.", "Sign in to the AWS console and complete the sign-up steps, or wait for AWS to confirm the account, then try again.");
  }
  if ($metadata?.httpStatusCode) return fail("AWS answered with an error.", "Wait a minute, then try again.", name || undefined);
  return unreachable("AWS");
}

const bareName = (zone: HostedZone | undefined): string => (zone?.Name ?? "").replace(/\.$/, "");

export function awsTarget(clients: AwsClients = realClients): TargetAdapter {
  const run = async <T>(credentials: AwsCredentials, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      throw errorFor(error, credentials);
    }
  };

  async function publicZones(c: AwsCredentials): Promise<Choice[]> {
    const route53 = clients.route53(c);
    const zones: Choice[] = [];
    let Marker: string | undefined;
    do {
      const page = await route53.send(new ListHostedZonesCommand({ Marker }));
      for (const zone of page.HostedZones ?? []) {
        const id = zone.Id?.replace(/^\/hostedzone\//, "");
        if (id && !zone.Config?.PrivateZone) zones.push({ value: id, label: bareName(zone), detail: id });
      }
      Marker = page.IsTruncated ? page.NextMarker : undefined;
    } while (Marker);
    return zones.sort((a, b) => a.label.localeCompare(b.label));
  }

  /** AWS has no projects of its own. By custom, a tag named Project groups what belongs together, also on the bill. */
  async function projectTags(c: AwsCredentials, region: string): Promise<Choice[]> {
    const ec2 = clients.ec2(c, region);
    const names = new Set<string>();
    let NextToken: string | undefined;
    do {
      const page = await ec2.send(new DescribeTagsCommand({ Filters: [{ Name: "key", Values: ["Project"] }], NextToken }));
      for (const { Value } of page.Tags ?? []) if (Value) names.add(Value);
      NextToken = page.NextToken || undefined;
    } while (NextToken);
    return [...names].sort((a, b) => a.localeCompare(b)).map((name) => ({ value: name, label: name }));
  }

  async function checkZone(c: AwsCredentials, Id: string, domain: string, mustBeFree: boolean): Promise<void> {
    const route53 = clients.route53(c);
    const { HostedZone: zone } = await route53.send(new GetHostedZoneCommand({ Id })).catch((error: unknown) => {
      if ((error as { name?: string } | null)?.name !== "NoSuchHostedZone") throw error;
      throw fail("The chosen DNS zone no longer exists in this AWS account.", "Choose another zone in the settings, or choose to add the DNS record yourself.");
    });
    if (!inZone(domain, bareName(zone))) throw zoneMismatch(domain, bareName(zone));
    if (!mustBeFree) return;
    const records = await route53.send(new ListResourceRecordSetsCommand({ HostedZoneId: Id, StartRecordName: domain, MaxItems: 20 }));
    if (records.ResourceRecordSets?.some((r) => r.Name === `${domain}.` && ADDRESS_RECORDS.includes(r.Type ?? ""))) throw recordTaken(domain);
  }

  const MACHINES = addressesOf("aws_instance");

  async function turnMachines(ctx: PowerContext, on: boolean): Promise<void> {
    const ec2 = clients.ec2(credentialsFor(ctx.credentials, "aws"), ctx.record.settings.region);
    for (const address of on ? [...MACHINES].reverse() : MACHINES) {
      const machine = ctx.resources[address];
      if (!machine) continue;
      const what = address === MACHINES[0] ? "The server" : "The database server";
      const InstanceIds = [machine.id];
      ctx.note(`${on ? "Starting" : "Shutting down"} ${what.toLowerCase()} ${machine.id}.`);
      await reach(ctx, what, {
        state: async () => {
          const found = await ec2.send(new DescribeInstancesCommand({ InstanceIds })).catch((error: unknown) => {
            if ((error as { name?: string } | null)?.name === "InvalidInstanceID.NotFound") return null;
            throw error;
          });
          const state = found?.Reservations?.[0]?.Instances?.[0]?.State?.Name;
          if (!state || state === "terminated" || state === "shutting-down") throw vanished("AWS", what);
          return state;
        },
        done: [on ? "running" : "stopped"], from: on ? "stopped" : "running",
        act: () => (on ? ec2.send(new StartInstancesCommand({ InstanceIds })) : ec2.send(new StopInstancesCommand({ InstanceIds }))),
      });
    }
  }

  async function turnDatabase(ctx: PowerContext, on: boolean): Promise<void> {
    const database = ctx.resources["aws_db_instance.this[0]"];
    if (!database) return;
    const rds = clients.rds(credentialsFor(ctx.credentials, "aws"), ctx.record.settings.region);
    const DBInstanceIdentifier = database.name;
    ctx.note(`${on ? "Starting" : "Stopping"} the database ${database.name}. ${on ? "This can take 10 minutes or more." : "AWS finishes this by itself."}`);
    await reach(ctx, "The database", {
      state: async () => {
        const found = await rds.send(new DescribeDBInstancesCommand({ DBInstanceIdentifier })).catch((error: unknown) => {
          if (/^DBInstanceNotFound/.test((error as { name?: string } | null)?.name ?? "")) return null;
          throw error;
        });
        const state = found?.DBInstances?.[0]?.DBInstanceStatus;
        if (!state || state === "deleting") throw vanished("AWS", "The database");
        return state;
      },
      // Nothing waits for the end of a stop: keepOff() looks again later.
      done: on ? ["available"] : ["stopping", "stopped"], from: on ? "stopped" : "available",
      act: () => (on ? rds.send(new StartDBInstanceCommand({ DBInstanceIdentifier })) : rds.send(new StopDBInstanceCommand({ DBInstanceIdentifier }))),
    });
  }

  const powered = (work: (ctx: PowerContext) => Promise<void>) => (ctx: PowerContext): Promise<void> => run(credentialsFor(ctx.credentials, "aws"), () => work(ctx));

  return {
    id: "aws",
    power: {
      off: powered(async (ctx) => { await turnMachines(ctx, false); await turnDatabase(ctx, false); }),
      deletes: [],
      on: powered(async (ctx) => { await turnDatabase(ctx, true); await turnMachines(ctx, true); }),
      // Amazon RDS starts a stopped database again after seven days.
      keepOff: powered((ctx) => turnDatabase(ctx, false)),
      beforeDelete: powered((ctx) => turnDatabase(ctx, true)),
    },

    async verify(credentials) {
      const c = credentialsFor(credentials, "aws");
      const who = await run(c, () => clients.sts(c).send(new GetCallerIdentityCommand({})));
      if (!who.Account) throw unnamedAccount("AWS");
      // The rest of the ARN is the user or the session, which differs between sign-ins to one account.
      const tail = who.Arn?.split(":").slice(5).join(":");
      return { accountId: who.Account, accountLabel: `Account ${who.Account}${tail ? ` (${tail})` : ""}` };
    },

    async options(credentials, region) {
      const c = credentialsFor(credentials, "aws");
      const notices: string[] = [];
      const [described, dnsZones] = await Promise.all([
        // Without AllRegions, AWS lists only the regions this account has turned on.
        run(c, () => clients.ec2(c, DEFAULT_REGION).send(new DescribeRegionsCommand({}))),
        publicZones(c).catch((): Choice[] => {
          notices.push("Could not list the DNS zones in your AWS account, so you will need to add the DNS record yourself.");
          return [];
        }),
      ]);
      const regions = (described.Regions ?? [])
        .flatMap((r) => (r.RegionName && r.OptInStatus !== "not-opted-in" ? [r.RegionName] : []))
        .sort()
        .map((value): Choice => ({ value, label: REGION_NAMES[value] ?? value, detail: value }));
      const picked = regions.find((r) => r.value === region) ?? regions.find((r) => r.value === DEFAULT_REGION) ?? regions[0];
      if (!picked) throw noSuitableRegion("AWS");
      return {
        regions,
        // Without the list, a name can still be typed in.
        projects: { choices: await projectTags(c, picked.value).catch((): Choice[] => []), usual: null },
        zones: [],
        sizes: SIZES,
        databases: DATABASE_SIZES,
        dnsZones,
        defaults: { region: picked.value, zone: "", size: DEFAULT_SIZE },
        notices,
      };
    },

    // The zone value is an id, so prepare() checks that the zone holds the domain.
    validate: (s) => ({
      ...validateCloud(s),
      ...projectError(s.project, 256, /^[\p{L}\p{N}\p{Zs}_.:/=+\-@]*$/u),
      // The security group's name starts with this one, and AWS keeps "sg-" for its own ids.
      ...(/^sg(-|$)/.test(s.name) ? { name: 'Choose a name that does not start with "sg-".' } : {}),
      ...(/^[A-Za-z0-9]*$/.test(s.dnsZone) ? {} : { dnsZone: "Choose a zone from the list." }),
    }),

    async prepare({ credentials, record }) {
      const c = credentialsFor(credentials, "aws");
      const { region, dnsZone, domain } = record.settings;
      await run(c, async () => {
        const ec2 = clients.ec2(c, region);
        // The configuration puts the machine in the first available zone by name, or beside the data server that it uses; not every zone has every type.
        const { AvailabilityZones } = await ec2.send(
          new DescribeAvailabilityZonesCommand({ Filters: [{ Name: "state", Values: ["available"] }] }),
        );
        const zone = record.sharedData?.network.zone ?? (AvailabilityZones ?? []).flatMap((z) => z.ZoneName ?? []).sort()[0];
        for (const size of new Set(machinesOf(record).map((m) => m.size))) {
          const offered = zone && (await ec2.send(
            new DescribeInstanceTypeOfferingsCommand({
              LocationType: "availability-zone",
              Filters: [{ Name: "instance-type", Values: [size as _InstanceType] }, { Name: "location", Values: [zone] }],
            }),
          ));
          if (!offered || !offered.InstanceTypeOfferings?.length) {
            throw fail(`AWS does not offer the size ${size} in ${REGION_NAMES[region] ?? region}.`, "Choose another size or another region in the settings.");
          }
        }
        if (dnsZone) await checkZone(c, dnsZone, domain, mustCheckRecord(record));
      });
      return {};
    },

    vars: ({ record, keyPair }, prepared) => ({
      ...cloudVars(record),
      instance_type: record.settings.size,
      ssh_public_key: keyPair.publicKey.trim(),
      route53_zone_id: record.settings.dnsZone,
      // Left out without one: an older copy of the configuration does not know the variable.
      ...(record.settings.project ? { project: record.settings.project.name } : {}),
      ...prepared,
    }),

    env(credentials): Record<string, string> {
      const c = credentialsFor(credentials, "aws");
      if (c.kind === "profile") return { AWS_PROFILE: c.profile, AWS_SDK_LOAD_CONFIG: "1" };
      const { accessKeyId, secretAccessKey, sessionToken } = keysOf(c);
      return {
        AWS_ACCESS_KEY_ID: accessKeyId,
        AWS_SECRET_ACCESS_KEY: secretAccessKey,
        ...(sessionToken ? { AWS_SESSION_TOKEN: sessionToken } : {}),
      };
    },

    secretsOf(credentials) {
      const c = credentialsFor(credentials, "aws");
      return c.kind === "profile" ? [] : Object.values(keysOf(c));
    },

    async cleanup() {},
    ssh: (record) => sshAt(record, "ubuntu"),
    resourceLabels: {
      aws_instance: "Server",
      aws_ebs_volume: "Documents disk",
      aws_volume_attachment: "Documents disk connection",
      aws_eip: "Fixed address",
      aws_eip_association: "Fixed address connection",
      aws_security_group: "Firewall",
      aws_vpc: "Network",
      aws_subnet: "Network section",
      aws_internet_gateway: "Internet connection",
      aws_route_table: "Network routes",
      aws_route_table_association: "Network routes connection",
      aws_key_pair: "Remote access key",
      aws_route53_record: "DNS record",
      aws_db_instance: "Database",
      aws_db_subnet_group: "Database network",
      terraform_data: "Database password",
      aws_dynamodb_table: "DynamoDB table",
      aws_s3_bucket: "File storage (S3 bucket)",
      aws_s3_bucket_public_access_block: "File storage protection",
      aws_s3_bucket_cors_configuration: "File storage access from the site",
      aws_iam_user: "User for the file storage or the tables",
      aws_iam_user_policy: "Permissions for the file storage or the tables",
      aws_iam_access_key: "Access key for the file storage",
    },
    pricingUrl: "https://aws.amazon.com/ec2/pricing/on-demand/",
    bootLogCommand: `sudo -n tail -n ${BOOT_LINES} /var/log/cloud-init-output.log`,
  };
}
