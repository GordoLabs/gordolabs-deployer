// Documentation of everything a Deployer manages, for the administrators who share it: a main page in Markdown, one for each deployment, and pictures.
// It is written for the day the Deployer can't be used, so it names places, folders and commands. It never holds a secret: it is
// made from the records, which have none, and it leaves out what only a person can judge, such as the answers to a product's questions.
import { DEPLOYER, foldersOf, productOf, sentence } from "../products";
import { DNS_NAMES, ENVIRONMENT_NAMES, type AppInfo, type Documentation, type Stage } from "../shared/contract";
import { ENGINES, MANAGED_DATABASE, MANAGED_STORAGE } from "../shared/data-services";
import { smtpOf } from "../shared/email";
import type { DeploymentRecord } from "../shared/internal";
import { quote } from "../ssh/shell";
import { drawOverview, drawServer, type Group } from "./drawing";
import { PLACES } from "./places";

export interface HandbookInput {
  now: Date;
  edition: AppInfo["edition"];
  version: string;
  platform: AppInfo["platform"];
  /** What people see as their own folder is written as $HOME, so that it fits others too. */
  home: string;
  deployments: { record: DeploymentRecord; stage: Stage; folder: string }[];
}

type Entry = HandbookInput["deployments"][number];

/** Somebody else's words, as plain text wherever they stand: in a paragraph, a heading or a table. */
const text = (value: string): string =>
  value.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]+/g, " ").trim().replace(/[\\`*_{}[\]<>()#+!|~&]/g, "\\$&");
const code = (value: string): string => `\`${value.replace(/[\u0000-\u001f`]/g, " ").replace(/\|/g, "\\|")}\``;
const table = (head: string[], rows: string[][]): string =>
  [head, head.map(() => "---"), ...rows].map((cells) => `| ${cells.join(" | ")} |`).join("\n");
const commands = (...lines: string[]): string => ["```sh", ...lines, "```"].join("\n");
const numbered = (steps: string[]): string => steps.map((step, i) => `${i + 1}. ${step}`).join("\n");
const bullets = (items: string[]): string => items.map((item) => `- ${item}`).join("\n");
/** One word of a command line, in quotes only when it needs them. */
const word = (value: string): string => (/^[\w.:@/+-]+$/.test(value) ? value : quote(value.replace(/[\u0000-\u001f]/g, " ")));

const STATUS: Record<Stage, string> = {
  draft: "Not deployed", planning: "Ready, a change is being checked", review: "Ready, a change waits for review", applying: "Being changed", finishing: "Being finished",
  ready: "Ready", off: "Turned off to save money", failed: "Needs attention", removing: "Being deleted", moved: "Moving to another Deployer",
};

const stamp = (at: Date): string => `${at.toISOString().slice(0, 10)}, ${at.toISOString().slice(11, 16)} UTC`;
const domainOf = ({ record: { settings, deployedDns } }: Entry): string => deployedDns?.domain || settings.domain || settings.name;
const addressOf = ({ record: { outputs, server } }: Entry): string => outputs?.publicIp ?? server?.host ?? "unknown";
const placeOf = ({ record: { target, settings } }: Entry): string => {
  const where = settings.zone || settings.region;
  return target === "server" || !where ? PLACES[target].name : `${PLACES[target].name}, ${where}`;
};

const MAIN = "deployments.md";
const TITLE = "Our deployments";
const pathOf = (file: string): string => `deployments/${file}.md`;

/** Different for each deployment, also when two have the same address. */
function namesFor(deployments: Entry[]): Map<string, { heading: string; file: string }> {
  const used = new Set<string>();
  return new Map(deployments.map((entry) => {
    const domain = domainOf(entry);
    for (let n = 1; ; n += 1) {
      const heading = n === 1 ? domain : `${domain} (${n})`;
      const file = heading.replace(/[^A-Za-z0-9.-]+/g, "-").replace(/^[.-]+|-+$/g, "") || "server";
      // Some computers don't tell capitals apart.
      if (used.has(file.toLowerCase())) continue;
      used.add(file.toLowerCase());
      return [entry.record.id, { heading, file }];
    }
  }));
}

function dnsText({ settings: { domain, dnsZone, dnsHost }, outputs }: DeploymentRecord): string {
  const leads = `an A record for ${code(domain)}${outputs ? ` that leads to ${code(outputs.publicIp)}` : ""}`;
  if (dnsZone) return `In the same cloud account, zone ${code(dnsZone)}: ${leads}. The Deployer made it`;
  if (!dnsHost) return `Added by hand where the domain is managed: ${leads}`;
  return `At ${DNS_NAMES[dnsHost.provider]}, domain ${code(dnsHost.zone.name)}: ${leads}. The Deployer writes it${dnsHost.proxied ? ". Cloudflare's proxy is on, so the name shows Cloudflare's addresses and not the server's" : ""}`;
}

function firewallLines({ target, webLimit, sshCidr }: DeploymentRecord): string[] {
  if (target === "server") return ["Yours: the Deployer does not manage it.", "Needs 80 and 443 open."];
  return [`80 and 443: ${webLimit.length > 0 ? "only Cloudflare" : "everyone"}`, sshCidr ? `22: only ${sshCidr}` : "22: closed"];
}

/** What is not on the server: where it is, and who backs it up. */
function elsewhere({ target, settings: { name, database, storage }, share, sharedData }: DeploymentRecord): { what: "database" | "files"; name: string; where: string; backup: string }[] {
  const place = PLACES[target];
  const others = (share?.used ?? []).filter((u) => !u.gone).map((u) => code(u.name));
  const link = target === "gcp" ? "https://docs.cloud.google.com/sql/docs/postgres/backup-recovery/restoring" : target === "aws" ? "https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_WorkingWithAutomatedBackups.html"
    : target === "azure" ? "https://learn.microsoft.com/azure/postgresql/flexible-server/concepts-backup-restore" : "https://docs.digitalocean.com/products/databases/postgresql/how-to/restore-from-backups/";
  return [
    ...(database?.kind === "managed" ? [{
      what: "database" as const, name: MANAGED_DATABASE[target] ?? "", where: `${MANAGED_DATABASE[target]}, size ${code(database.size)}`,
      backup: `**The database** is backed up by the provider every day, and the backups are kept for 7 days. To keep one for longer, take a snapshot or export it. A restore makes a new database, while the Deployer goes on using the one it made. So copy the data over from there, with \`pg_dump\` and \`pg_restore\`. [The provider's own steps](${link}).`,
    }] : database?.kind === "dynamodb" ? [{
      what: "database" as const, name: "Amazon DynamoDB", where: `Amazon DynamoDB, in tables whose names start with ${code(`${name}-`)}`,
      backup: "**The tables** can be brought back as they were at any second of the last 35 days. That makes new tables, while the Deployer goes on using the ones it made, so copy the data over from there. To keep a copy for longer, make a backup in the DynamoDB console. [The provider's own steps](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Point-in-time-recovery.html).",
    }] : database?.kind === "machine" ? [{
      what: "database" as const, name: `${ENGINES[database.engine].name}, server ${name}-db`,
      where: `${ENGINES[database.engine].name} on a server of its own, ${code(`${name}-db`)}, size ${code(database.size)}, with a data disk of ${database.diskGb} GB. ${others.length > 0 ? `It also holds the databases of ${others.join(", ")}. Only the servers of these products can connect to it` : "Only the product's server can connect to it"}`,
      backup: `**The database** is on the disk ${code(`${name}-db-data`)}, and the Deployer makes no backups of it by itself. Take a snapshot of that disk as well. ${place.snapshot.how} ${place.snapshot.schedule} [The provider's own steps](${place.snapshot.link}).`,
    }] : database?.kind === "shared" ? [{
      what: "database" as const, name: `${ENGINES[database.engine].name}, on the data server of ${sharedData?.name ?? "another product"}`,
      where: `${ENGINES[database.engine].name} on the data server of ${code(sharedData?.name ?? "another product")}${sharedData ? `, at ${code(`${sharedData.host}:${sharedData.port}`)}, database and user ${code(`share${sharedData.slot}`)}` : ""}`,
      backup: `**The database** is on the data server of ${code(sharedData?.name ?? "another product")}. A snapshot of that server's disk covers it, together with the databases of the other products there.`,
    }] : database ? [{
      what: "database" as const, name: `${ENGINES[database.engine].name}, ${database.host}`,
      where: `${ENGINES[database.engine].name} at ${code(`${database.host}:${database.port}`)}, database ${code(database.name)}, user ${code(database.username)}, ${database.tls ? "with" : "without"} TLS. Yours: the Deployer does not manage it`,
      backup: "**The database** is one of your own. Back it up where it runs.",
    }] : []),
    ...(storage?.kind === "managed" ? [{
      what: "files" as const, name: MANAGED_STORAGE[target] ?? "", where: `${MANAGED_STORAGE[target]}, in a bucket that the Deployer made`,
      backup: target === "gcp"
        ? "**The files** are in a bucket that nobody makes copies of. Google keeps them safe from broken hardware. One that was deleted can be [brought back for 7 days](https://docs.cloud.google.com/storage/docs/use-soft-deleted-objects), unless your organization has changed that. To keep them for longer, turn on versioning for the bucket."
        : "**The files** are in a bucket that nobody makes copies of. AWS keeps them safe from broken hardware, but not from being deleted. For that, turn on versioning for the bucket, or set up AWS Backup.",
    }] : storage ? [{
      what: "files" as const, name: `Bucket ${storage.bucket}`, where: `Bucket ${code(storage.bucket)} at ${code(storage.endpoint)}, access key ID ${code(storage.accessKeyId)}. Yours: the Deployer does not manage it`,
      backup: "**The files** are in a storage of your own. Back them up there.",
    }] : []),
  ];
}

/** The SSH user, and what makes a command run as root. */
function loginOf(entry: Entry) {
  const { record } = entry;
  const user = PLACES[record.target].user ?? record.server?.user ?? "root";
  const port = record.target === "server" ? record.server?.port ?? 22 : 22;
  const host = record.target === "server" ? record.server?.host ?? addressOf(entry) : addressOf(entry);
  return { user, port, host, root: user === "root" ? "" : "sudo " };
}

function page(entry: Entry, { heading, file }: { heading: string; file: string }, input: HandbookInput) {
  const { record, stage } = entry;
  const { settings, target, outputs } = record;
  const { signIn, email, image, dnsHost } = settings;
  const product = productOf(record);
  const { install, data } = foldersOf(product);
  const place = PLACES[target];
  const cloud = target !== "server";
  const own = product.install.compose !== undefined;
  const isDeployer = product.id === DEPLOYER.id;
  const { user, port, host, root } = loginOf(entry);
  const app = input.edition === "app";
  const proxied = dnsHost?.provider === "cloudflare" && dnsHost.proxied;
  const mail = email && smtpOf(email, undefined);
  const provider = signIn.kind === "builtin" ? null : signIn.kind === "workos" ? "WorkOS" : signIn.name.trim() || "OpenID Connect";
  const compose = `${root}docker compose --project-directory ${install}`;
  /** Named once, because it is long. */
  const setKey = app ? [`KEY="${short(entry.folder, input).replaceAll("\\", "/")}/ssh/id_ed25519"`] : [];
  const ssh = `ssh ${app ? '-i "$KEY" ' : ""}${port === 22 ? "" : `-p ${port} `}${word(`${user}@${host}`)}`;
  const release = image.kind === "release";
  const away = elsewhere(record);
  const awayText = away.map(({ what }) => what).join(" and the ");
  const whereIs = (what: string): string => away.find((part) => part.what === what)?.where ?? "On this server";
  const picture = drawServer({
    domain: settings.domain, proxied, firewall: firewallLines(record), place: placeOf(entry), address: addressOf(entry), product: sentence(product.name), service: product.install.service,
    data: [data, cloud ? `Separate disk ${settings.name}-data, ${settings.diskGb} GB` : "On the server's own disk"],
    sshPort: port, source: release ? [record.repository.replace(/^https:\/\/(github\.com\/)?/, ""), `${record.branch}, ${record.releaseCommit.slice(0, 7)}`] : [image.image, "Container image"],
    signIn: provider, mail: mail?.host ?? null, elsewhere: away.map(({ name }) => name),
  });

  const facts: [string, string][] = [
    ["Address", `<https://${settings.domain}>`],
    ["Product", `${text(sentence(product.name))}. ${text(product.summary)}`],
    ...(record.environment ? [["What it is for", ENVIRONMENT_NAMES[record.environment]] as [string, string]] : []),
    ["Status", STATUS[stage] + (record.installFailed ? ", the installation failed" : "")],
    ["Runs at", text(placeOf(entry))],
    ...(cloud ? [
      ["Account", record.accountLabel ? text(record.accountLabel) : "Unknown"], ["Size", `${code(settings.size)}, with a data disk of ${settings.diskGb} GB`],
    ] as [string, string][] : []),
    ["Internet address", code(addressOf(entry))],
    ["DNS", dnsText(record)],
    ["Version", release ? `Commit [${record.releaseCommit.slice(0, 7)}](${record.repository}/commit/${record.releaseCommit}) of the branch ${code(record.branch)} in <${record.repository}>${record.privateRepository ? ", a private repository" : ""}${record.ownSource ? ". This server has a source of its own: its updates come from there" : ""}${isDeployer ? ". An owner can have updated it in the browser since: its **Administrators** page shows what runs" : ""}` : `Container image ${code(image.image)}`],
    ["Sign-in", signIn.kind === "builtin" ? "In the product itself" : signIn.kind === "oidc"
      ? `${text(provider!)}, issuer ${code(signIn.issuer)}, client ID ${code(signIn.clientId)}`
      : `${text(signIn.name.trim() || "WorkOS")}, at WorkOS, client ID ${code(signIn.clientId)}${signIn.organizationId ? `, organization ${code(signIn.organizationId)}` : ""}`],
    ...(product.email || email ? [["Email", mail ? `Through ${code(`${mail.host}:${mail.port}`)}, from ${code(mail.from ?? "")}` : "None: this product sends no email here"] as [string, string]] : []),
    ...(product.database || settings.database ? [["Database", whereIs("database")] as [string, string]] : []),
    ...(product.storage || settings.storage ? [["Files", whereIs("files")] as [string, string]] : []),
    ...(settings.allowedNetworks.length > 0 ? [["Opens only from", settings.allowedNetworks.map(code).join(", ")] as [string, string]] : []),
    ["Set up", stamp(new Date(record.createdAt))],
  ];

  const files: [string, string][] = [
    [data, `**Everything that has to last:** what people put into ${text(product.name)}${own ? ", the generated secrets (`secrets.env`)" : " (in `data`)"} and the certificates (in \`caddy\`). Back this up${away.length > 0 ? `. **Not here:** the ${awayText}` : ""}`],
    [install, `The installation${own ? ", with the product's source in `source`" : ""}. The Deployer writes it again with every update: don't change it here`],
    [`${install}/docker-compose.yml`, "Which containers run"],
    [`${install}/${own ? "product.env" : "draftmesh.env"}`, "The product's settings. **Holds secrets**, such as the one for single sign-on or email"],
    ...(record.privateRepository ? [[`${install}/git-token`, "**A secret:** the token that reads the private repository"] as [string, string]] : []),
  ];

  const wayIn = place.wayIn(record);
  const access = [
    app
      ? `The Deployer app keeps an SSH key for this server. It is on the computer that runs the app, in the deployment's folder (${code(short(entry.folder, input))}), and works for whoever has the file.`
      : "The Deployer keeps the SSH key for this server encrypted, for itself only. To sign in, an administrator needs a key of their own on the server.",
    cloud
      ? app
        ? `Port 22 is ${record.sshCidr ? `open to ${code(record.sshCidr)} only` : "closed"}. To open it to that computer, choose **Allow this computer** under **Remote access** on the deployment's page. Then:`
        : `Port 22 is ${record.sshCidr ? `open to the Deployer's server (${code(record.sshCidr)}) only` : "closed"}. Once you have a way in, as described below:`
      : "From a computer that may reach the server:",
    ...(app && input.platform === "win32" ? ["On Windows, run this and the commands below in Git Bash. PowerShell does not understand them, and can damage a backup."] : []),
    commands(...setKey, ssh),
    record.hostKey ? `The server's fingerprint is ${code(record.hostKey)}. Compare it the first time.` : "",
    `**${app ? "Without that key" : "Getting in"}:**`,
    numbered(wayIn),
  ];

  const backup = [
    away.length > 0
      ? `What is on this server is in ${code(data)}, and the Deployer makes no backups of it by itself. **That is not everything: the ${awayText} ${away.length > 1 || away[0]!.what === "files" ? "are" : "is"} somewhere else.** Back up all of it at about the same time, because the parts belong together.`
      : `Everything worth a backup is in ${code(data)}. The Deployer makes no backups of it by itself.`,
    ...(away.length > 0 ? [bullets(away.map((part) => part.backup))] : []),
    isDeployer ? "\n**This backup opens other servers.** It holds the cloud keys, SSH keys and records of everything that this Deployer manages, and by default the key they are encrypted with (`data/secret.key`). Encrypt it, and keep the recovery copy of the key somewhere else." : "",
    ...(cloud ? [
      `**Snapshot of the data disk (the simplest).** ${place.snapshot.how} The disk is called ${code(`${settings.name}-data`)}. For a copy that is certain to be consistent, stop the product first and start it afterwards, with the commands below. ${place.snapshot.schedule} [The provider's own steps](${place.snapshot.link}).`,
    ] : []),
    "**A copy as a file.** The site is offline while this runs. The file holds everything, secrets included, so encrypt it.",
    commands(
      "# On your own computer",
      ...setKey,
      `${ssh} ${word(`${compose} stop`)}`,
      `${ssh} ${word(`${root}tar --numeric-owner --exclude=./lost+found -C ${data} -cz .`)} > ${word(`${file}-backup.tar.gz`)}`,
      `${ssh} ${word(`${compose} up -d`)}`,
      "# Reads the whole file, and shows an error if it is damaged",
      `tar -tzf ${word(`${file}-backup.tar.gz`)} > /dev/null && echo "The backup can be read"`,
    ),
  ].filter((part) => part !== "");

  const clear = `${root}find ${data} -mindepth 1 -maxdepth 1 ! -name lost+found -exec rm -rf {} +`;
  const restore = [
    ...(away.length > 0 ? [`**These steps are for what is on this server.** Restore the ${awayText} as well, from backups of the same time, while the product is stopped.`] : []),
    `Restore onto a server that the Deployer has set up for the same product: this one, or a new one at the same address. **This replaces what is there now**, so make a backup of that first. Then check that the backup you want to restore can be read:`,
    commands(`tar -tzf ${word(`${file}-backup.tar.gz`)} > /dev/null && echo "The backup can be read"`),
    "Go on only if it can:",
    commands(
      "# On your own computer",
      ...setKey,
      `${ssh} ${word(`${compose} stop`)}`,
      "# Deletes the data that is there now",
      `${ssh} ${word(clear)}`,
      `${ssh} ${word(`${root}tar --numeric-owner -C ${data} -xzp`)} < ${word(`${file}-backup.tar.gz`)}`,
      `${ssh} ${word(`${compose} up -d`)}`,
    ),
    ...(cloud ? [
      "A snapshot becomes a new disk, and the Deployer goes on using the disk it made. So copy the files over:",
      numbered([
        `Create a disk from the snapshot in ${code(settings.zone || settings.region)}${target === "aws" ? ", in the same availability zone as the server" : ""}, and attach it to the server.`,
        "On the server, find its name with `lsblk`, and put it in place of `DEVICE` here:",
      ]),
      commands(
        "# On the server",
        `${root}mount -o ro,noload /dev/DEVICE /mnt && ls /mnt`,
      ),
      "**Go on only if that listed your data.** The next commands delete what is there now:",
      commands(
        "# On the server",
        `${compose} stop`,
        clear,
        `${root}cp -a /mnt/. ${data}/`,
        `${compose} up -d`,
        `${root}umount /mnt`,
      ),
      "Then detach that disk and delete it, before the Deployer changes this server again.",
    ] : []),
  ];

  const checks = [
    commands(
      "# On the server: what runs",
      `${compose} ps`,
      "# What the product and the web server say",
      `${compose} logs --tail 100 ${product.install.service}`,
      `${compose} logs --tail 100 caddy`,
      "# Start the product again",
      `${compose} restart ${product.install.service}`,
      "# Is the data disk full?",
      `df -h ${data}`,
      ...(place.installLog ? ["# How the installation went", `${root}${place.installLog}`] : []),
    ),
    "The logs can hold addresses, names and one-time links. Look through them before you share them.",
    bullets([
      `**The name does not open, but the server runs:** check that ${code(settings.domain)} still leads to ${proxied ? `Cloudflare, and its record there to ${code(addressOf(entry))}` : code(addressOf(entry))}.`,
      "**The certificate is refused:** Caddy renews it by itself. It needs the name to lead here and ports 80 and 443 to be open. Its log says what fails.",
      ...(record.webLimit.length > 0 ? ["**Only Cloudflare can connect:** if the name stops going through Cloudflare's proxy, nobody can open the site. On the deployment's page, choose **Open to everyone**."] : []),
      `**Does the product itself answer?** <https://${settings.domain}${product.health}> answers while it works.`,
    ]),
  ];

  const waiting = record.move ? `\n> **This deployment is on its way to the Deployer at ${text(record.move.to)}.** Make this documentation again, there, once it is accepted.\n` : "";
  return {
    path: pathOf(file),
    picture: { name: `${file}.png`, ...picture },
    markdown: [
      `# ${text(heading)}`,
      // No date: a page changes only when its deployment does.
      `Part of [${TITLE}](../${MAIN}), which has the overview, what is true of every server, and when this was written.`, waiting,
      `![How visitors reach ${text(heading)}, what runs on its server, and where the data is](../images/${file}.png)`,
      table(["What", "Now"], facts.map(([name, value]) => [`**${name}**`, value])),
      "## Where things are",
      `At ${place.name}:`,
      table(["Part", "Name", "Where to find it"], place.parts(record).map(({ what, name, link }) => [what, code(name), link ? `[Open](${link})` : ""])),
      "On the server:",
      table(["Path", "What it holds"], files.map(([path, holds]) => [code(path), holds])),
      `Firewall: ${firewallLines(record).map(text).join("; ").replace(/\.;/g, ";").replace(/\.$/, "")}.`,
      ...(outputs ? [] : ["**The server has not finished its first deployment**, so parts of this may not exist yet."]),
      "## Getting into the server", ...access,
      "## Backing up", ...backup,
      "## Restoring", ...restore,
      "## When something is wrong", ...checks,
    ].filter((part) => part !== "").join("\n\n") + "\n",
  };
}

const short = (folder: string, { home }: HandbookInput): string => (home && (folder.startsWith(`${home}/`) || folder.startsWith(`${home}\\`)) ? `$HOME${folder.slice(home.length)}` : folder);

function keeping(input: HandbookInput, folder: string | null): string[] {
  const where = folder ? short(folder.replace(/[\\/][^\\/]+$/, ""), input) : "";
  const records = ["The Terraform state, which is the only list of what was created", "SSH keys to the servers", "Sign-in secrets, the email password, the token for a private repository", "Keys for the cloud account and the DNS provider, if somebody chose to have them remembered"];
  if (input.edition === "app") {
    return [
      `These deployments are managed by the Deployer app on one computer. Its records are in ${code(where)} there, one folder for each deployment.`,
      bullets(records),
      "**Back up that folder, and encrypt the backup.** The state and the SSH keys in it can be read by whoever has it. The remembered keys can't: they are encrypted with that computer's own store, and are entered again on another one.",
      "Never run copies of the folder on two computers. Each would undo what the other did.",
    ];
  }
  return [
    `These deployments are managed by a Deployer server. Its records are in ${code(where)} inside its container. If the Deployer app set the server up, that is \`/var/lib/draftmesh/data/deployments\` on the machine.`,
    bullets(records),
    "**Back up its whole data folder, and encrypt the backup.** What opens or describes a server is encrypted with one key. It is in `secret.key` in the data folder, unless whoever runs the server keeps it elsewhere.",
    "**Keep a recovery copy of that key apart from the backup.** An owner finds it on the **Administrators** page. Without the key, the records can't be read.",
    "Who signed in and who changed something is on the same page, under the activity.",
  ];
}

const FILL_IN = ["Who looks after these servers, and who stands in for them", "Who can sign in to each cloud account, and to the place where the domains are managed", "Where the backups are, how often they are made, and when somebody last restored one", "Where the backup of the Deployer's records is", "Where the passwords, keys and recovery codes are kept"];

/** Everything with something to look after: also what is only half there, because it can cost money. */
export const isDocumented = ({ hasResources, move }: DeploymentRecord): boolean => hasResources && move?.state !== "done";

export function writeHandbook(input: HandbookInput): Documentation {
  const sorted = [...input.deployments].sort((a, b) => domainOf(a).localeCompare(domainOf(b)) || a.record.id.localeCompare(b.record.id));
  const here = sorted.filter(({ record }) => isDocumented(record));
  const gone = sorted.filter(({ record }) => record.move?.state === "done");
  const names = namesFor(here);
  const details = here.map((entry) => page(entry, names.get(entry.record.id)!, input));

  const groups = new Map<string, Group>();
  for (const entry of here) {
    const { record, stage } = entry;
    const title = record.target === "server" ? "Servers of your own" : `${PLACES[record.target].name}${record.accountLabel ? `: ${record.accountLabel}` : ""}`;
    const group = groups.get(title) ?? { title, servers: [] };
    const about = [sentence(productOf(record).name), record.environment && ENVIRONMENT_NAMES[record.environment], addressOf(entry), STATUS[stage]];
    group.servers.push({ title: names.get(record.id)!.heading, line: about.filter(Boolean).join(", ") });
    groups.set(title, group);
  }
  const app = input.edition === "app";
  const overview = drawOverview(app ? "App on one computer" : "Server with a web page", [...groups.values()]);
  const count = here.length === 1 ? "1 deployment" : `${here.length} deployments`;

  const productName = ({ record }: Entry): string => sentence(productOf(record).name);
  const byProduct = [...here].sort((a, b) => productName(a).localeCompare(productName(b)));

  const markdown = [
    `# ${TITLE}`,
    `Made by GordoLabs Deployer ${input.version} on ${stamp(input.now)}. It describes ${count} as they were then. Make it again after a change.`,
    "> **Share this only inside your organization.** It holds no passwords, keys or tokens, but it says where everything is and how to get in.",
    "![Who manages the deployments, and where each one runs](images/overview.png)",
    "Each deployment has a page of its own: how it is set up, where everything is, how to get into the server, how to back it up and restore it, and what to look at when something is wrong.",
    table(["Product", "Details", "For", "Runs at", "Internet address", "Status"], byProduct.map((entry) => {
      const { record, stage } = entry;
      const { heading, file } = names.get(record.id)!;
      return [text(productName(entry)), `[${text(heading)}](${pathOf(file)})`, record.environment ? ENVIRONMENT_NAMES[record.environment] : "", text(placeOf(entry)), code(addressOf(entry)), STATUS[stage]];
    })),
    ...(gone.length > 0 ? [`Managed by another Deployer since they moved: ${gone.map((entry) => `${text(domainOf(entry))} at ${text(entry.record.move!.to)}`).join("; ")}.`] : []),
    "## To fill in",
    "The Deployer can't know these. Write them down where your team finds them, and never the passwords themselves.",
    table(["Question", "Answer"], FILL_IN.map((question) => [question, ""])),
    "## How it all works",
    bullets([
      "Each product runs on one Linux server, in Docker containers. A web server, Caddy, stands in front, gets the certificate and passes requests on.",
      "The Deployer creates the server and everything around it with Terraform. **The sites do not need the Deployer to run.** If it is gone, they go on working, and only changes, updates and deletion are missing.",
      "**In a cloud, the Deployer can replace the whole server,** such as when its data moves to another place. The data disk and the internet address stay. Anything else you changed on the server by hand is lost.",
      "**Use the Deployer for changes whenever you can.** What you change by hand at the provider, it can undo the next time it deploys. Don't run Terraform yourself beside it, and don't delete or rename what it made.",
    ]),
    "## Where the Deployer keeps its records",
    ...keeping(input, here[0]?.folder ?? null),
    "## If the Deployer or its records are lost",
    numbered([
      "Leave the servers alone. The sites keep running, and nothing is lost on them.",
      app ? "Restore the records folder from its backup on a computer with the Deployer app, and use it only there. Enter the cloud and DNS keys again." : "Restore the Deployer server's data folder from its backup, with the key it was encrypted with, and start it again.",
      "If there is no backup, back up each server's data as described on its page, first of all.",
      "The Deployer can't take a server in a cloud back without its records. Set the product up again as a new deployment, restore the data there, let the name lead to the new server, and delete the old one at the provider once everything works. Until then you pay for both.",
      "On a server of your own, remove what is left in the Deployer's list, then deploy the same product to the same server and address. The data folder stays. Enter the settings and secrets again.",
    ]),
    "These steps, and the ways into a server without the Deployer's key, follow from how the Deployer works and from the providers' instructions. **Try them once on a server that does not matter**, before you need them.",
  ].join("\n\n");

  return {
    name: `deployments-${input.now.toISOString().slice(0, 10)}`,
    pages: [{ path: MAIN, markdown: `${markdown}\n` }, ...details.map(({ path, markdown: part }) => ({ path, markdown: part }))],
    pictures: [{ name: "overview.png", ...overview }, ...details.map(({ picture }) => picture)],
  };
}
