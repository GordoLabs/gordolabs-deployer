// What an administrator needs at each provider when something has to be done without the Deployer. The names of the parts are the
// ones in terraform/<target>/main.tf: a test compares them.
import type { TargetId } from "../shared/contract";
import type { DeploymentRecord } from "../shared/internal";

export interface Part {
  what: string;
  /** As the provider's console shows it. Plain text. */
  name: string;
  link?: string;
}

export interface Place {
  name: string;
  /** Who the Deployer signs in to the server as. null: it is in the record. */
  user: string | null;
  parts(record: DeploymentRecord): Part[];
  snapshot: { how: string; schedule: string; link: string };
  /** How somebody without the Deployer's key gets in. Markdown, one step each. */
  wayIn(record: DeploymentRecord): string[];
  /** Prints how the installation went. */
  installLog: string | null;
}

const q = encodeURIComponent;
const BACK = "Remove your firewall rule when you are done. The Deployer also takes it away with its next deployment.";

export const PLACES: Record<TargetId, Place> = {
  digitalocean: {
    name: "DigitalOcean",
    user: "root",
    parts: ({ settings: { name, project, database }, outputs }) => [
      { what: "Server (Droplet)", name, link: "https://cloud.digitalocean.com/droplets" },
      { what: "Data disk (volume)", name: `${name}-data`, link: "https://cloud.digitalocean.com/volumes" },
      { what: "Fixed address (reserved IP)", name: outputs?.publicIp ?? "none yet", link: "https://cloud.digitalocean.com/networking/reserved_ips" },
      { what: "Firewall", name, link: "https://cloud.digitalocean.com/networking/firewalls" },
      ...(database?.kind === "managed" ? [{ what: "Database (managed PostgreSQL)", name: `${name}-db`, link: "https://cloud.digitalocean.com/databases" }] : []),
      ...(database?.kind === "machine" ? [
        { what: "Data server (Droplet)", name: `${name}-db`, link: "https://cloud.digitalocean.com/droplets" },
        { what: "Disk of the database (volume)", name: `${name}-db-data`, link: "https://cloud.digitalocean.com/volumes" },
        { what: "Firewall of the data server", name: `${name}-db`, link: "https://cloud.digitalocean.com/networking/firewalls" },
      ] : []),
      { what: "Project", name: project?.name ?? "the default project of the account" },
    ],
    snapshot: {
      how: "Open **Volumes**, then the menu of the data disk, and choose **Take Snapshot**.",
      schedule: "Do this regularly: the Deployer does not do it for you.",
      link: "https://docs.digitalocean.com/products/snapshots/how-to/snapshot-volumes",
    },
    wayIn: () => [
      "Open the Droplet, then **Settings**, and choose **Reset Root** under **Reset root password**. DigitalOcean sends a temporary password by email.",
      "On the same page, choose **Launch Console** under **Recovery console**, and sign in as `root`. It asks for a new password.",
      "To work from your own computer instead, add your public SSH key to `/root/.ssh/authorized_keys` in that console, and allow port 22 from your address in the firewall.",
      BACK,
      "DigitalOcean describes this under [I lost the SSH key for my Droplet](https://docs.digitalocean.com/support/i-lost-the-ssh-key-for-my-droplet/).",
    ],
    installLog: "tail -n 100 /var/log/cloud-init-output.log",
  },
  aws: {
    name: "Amazon Web Services",
    user: "ubuntu",
    parts({ settings: { name, region, project, database, storage }, sharedData, outputs }) {
      const ec2 = (page: string): string => `https://console.aws.amazon.com/ec2/home?region=${q(region)}#${page}:`;
      return [
        { what: "Server (EC2 instance)", name, link: ec2("Instances") },
        { what: "Data disk (EBS volume)", name: `${name}-data`, link: ec2("Volumes") },
        { what: "Fixed address (Elastic IP)", name: `${name}, ${outputs?.publicIp ?? "none yet"}`, link: ec2("Addresses") },
        { what: "Firewall (security group)", name: `${name}, its group name starts with ${name}-`, link: ec2("SecurityGroups") },
        { what: "Network (VPC)", name: sharedData ? `the one of the data server it uses, ${sharedData.network.vpc}` : name, link: `https://console.aws.amazon.com/vpcconsole/home?region=${q(region)}#vpcs:` },
        ...(database?.kind === "managed" ? [{ what: "Database (RDS)", name: `${name.replace(/-+/g, "-")}-db`, link: `https://console.aws.amazon.com/rds/home?region=${q(region)}#databases:` }] : []),
        ...(database?.kind === "machine" ? [
          { what: "Data server (EC2 instance)", name: `${name}-db`, link: ec2("Instances") },
          { what: "Disk of the database (EBS volume)", name: `${name}-db-data`, link: ec2("Volumes") },
          { what: "Firewall of the data server (security group)", name: `${name}-db, its group name starts with ${name}-db-`, link: ec2("SecurityGroups") },
        ] : []),
        ...(database?.kind === "dynamodb" ? [
          { what: "Tables (DynamoDB)", name: `their names start with ${name}-`, link: `https://console.aws.amazon.com/dynamodbv2/home?region=${q(region)}#tables` },
          { what: "The server's user for the tables (IAM)", name: `${name}-tables-${region}`, link: "https://console.aws.amazon.com/iam/home#/users" },
        ] : []),
        ...(storage?.kind === "managed" ? [
          { what: "Files (S3 bucket)", name: `its name starts with ${name.slice(0, 30).replace(/-$/, "")}-files-`, link: `https://s3.console.aws.amazon.com/s3/buckets?region=${q(region)}` },
          { what: "The server's user for the files (IAM)", name: `${name}-files-${region}`, link: "https://console.aws.amazon.com/iam/home#/users" },
        ] : []),
        ...(project ? [{ what: "Tag named Project", name: project.name }] : []),
      ];
    },
    snapshot: {
      how: "Open **Volumes**, select the data disk, then choose **Actions** and **Create snapshot**.",
      schedule: "For regular ones, set up Amazon Data Lifecycle Manager: the Deployer does not do it for you.",
      link: "https://docs.aws.amazon.com/ebs/latest/userguide/ebs-create-snapshot.html",
    },
    wayIn: ({ settings: { region } }) => [
      `In the security group, allow port 22 from the prefix list \`com.amazonaws.${region}.ec2-instance-connect\`.`,
      "Select the instance, choose **Connect**, then **EC2 Instance Connect**, and sign in as `ubuntu`. Your AWS user needs the permission to do so.",
      "To work from your own computer instead, add your public SSH key to `/home/ubuntu/.ssh/authorized_keys` there, and allow port 22 from your address in the security group.",
      BACK,
      "AWS lists [what this needs](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-instance-connect-prerequisites.html).",
    ],
    installLog: "tail -n 100 /var/log/cloud-init-output.log",
  },
  azure: {
    name: "Microsoft Azure",
    user: "deployer",
    parts({ settings: { name, database }, sharedData, outputs }) {
      const all = (type: string): string => `https://portal.azure.com/#browse/${q(type)}`;
      return [
        { what: "Resource group, which holds all the rest", name, link: "https://portal.azure.com/#browse/resourcegroups" },
        { what: "Server (virtual machine)", name, link: all("Microsoft.Compute/VirtualMachines") },
        { what: "Data disk (managed disk)", name: `${name}-data`, link: all("Microsoft.Compute/disks") },
        { what: "Fixed address (public IP address)", name: `${name}, ${outputs?.publicIp ?? "none yet"}`, link: all("Microsoft.Network/PublicIpAddresses") },
        { what: "Firewall (network security group)", name, link: all("Microsoft.Network/NetworkSecurityGroups") },
        { what: "Network (virtual network)", name: sharedData ? "the one of the data server it uses" : name, link: all("Microsoft.Network/virtualNetworks") },
        ...(database?.kind === "managed" ? [{ what: "Database (Azure Database for PostgreSQL)", name: `its name starts with ${name}-db-`, link: all("Microsoft.DBforPostgreSQL/flexibleServers") }] : []),
        ...(database?.kind === "machine" ? [
          { what: "Data server (virtual machine)", name: `${name}-db`, link: all("Microsoft.Compute/VirtualMachines") },
          { what: "Disk of the database (managed disk)", name: `${name}-db-data`, link: all("Microsoft.Compute/disks") },
          { what: "Firewall of the data server (network security group)", name: `${name}-db`, link: all("Microsoft.Network/NetworkSecurityGroups") },
        ] : []),
      ];
    },
    snapshot: {
      how: "Open the data disk under **Disks**, and choose **Create snapshot**. Put it in another resource group, because this one is deleted with the deployment.",
      schedule: "To do it on a schedule, use Azure Backup for disks. It is not set up until you do it.",
      link: "https://learn.microsoft.com/azure/backup/disk-backup-overview",
    },
    wayIn: () => [
      "In the Azure portal, open the virtual machine, then **Reset password** under **Help**. Choose **Add SSH public key**, enter the user name `deployer` and paste your public key.",
      "Open the network security group, and add an inbound security rule that allows port 22 from your address. Its priority has to be a number below 4000.",
      "Sign in as `deployer`. It can use `sudo` without a password.",
      BACK,
      "Azure describes this under [Reset access to a Linux virtual machine](https://learn.microsoft.com/troubleshoot/azure/virtual-machines/linux/reset-password).",
    ],
    installLog: "sudo tail -n 100 /var/log/cloud-init-output.log",
  },
  gcp: {
    name: "Google Cloud",
    user: "draftmesh",
    parts({ settings: { name, database, storage }, accountId, outputs, sshCidr, webLimit }) {
      const at = (page: string): string => `https://console.cloud.google.com/${page}${accountId ? `?project=${q(accountId)}` : ""}`;
      const rules = [`${name}-web`, ...(webLimit.length > 0 ? [`${name}-deny-web`] : []), ...(sshCidr ? [`${name}-ssh`] : []), `${name}-deny-ssh`];
      return [
        { what: "Server (VM instance)", name, link: at("compute/instances") },
        { what: "Data disk", name: `${name}-data`, link: at("compute/disks") },
        { what: "Fixed address", name: `${name}, ${outputs?.publicIp ?? "none yet"}`, link: at("networking/addresses/list") },
        ...(database?.kind === "machine" ? [
          { what: "Data server (VM instance)", name: `${name}-db`, link: at("compute/instances") },
          { what: "Disk of the database", name: `${name}-db-data`, link: at("compute/disks") },
          { what: "Firewall rules of the data server", name: `${name}-db, ${name}-db-deny`, link: at("networking/firewalls/list") },
        ] : []),
        ...(database?.kind === "managed" ? [
          { what: "Database (Cloud SQL)", name: `its name starts with ${name}-db-`, link: at("sql/instances") },
          { what: "Private address of the database", name: `${name}-db`, link: at("networking/addresses/list") },
          { what: "Way to the database (Private Service Connect endpoint)", name: `${name}-db`, link: at("net-services/psc/list") },
        ] : []),
        ...(storage?.kind === "managed" ? [
          { what: "Files (Cloud Storage bucket)", name: `its name starts with ${name.slice(0, 30).replace(/-$/, "")}-files-`, link: at("storage/browser") },
          { what: "The server's account for the files (service account)", name: `its name starts with ${name.slice(0, 15).replace(/-$/, "")}-files-`, link: at("iam-admin/serviceaccounts") },
        ] : []),
        { what: "Firewall rules", name: rules.join(", "), link: at("networking/firewalls/list") },
        { what: "Network", name: "default" },
      ];
    },
    snapshot: {
      how: "Open **Snapshots**, choose **Create snapshot**, and pick the data disk as the source.",
      schedule: "For regular ones, attach a snapshot schedule to the data disk: the Deployer does not do it for you.",
      link: "https://docs.cloud.google.com/compute/docs/disks/create-snapshots",
    },
    wayIn: ({ settings: { name } }) => [
      "Open the VM instance, choose **Edit**, and add your public SSH key under **SSH Keys**. Its last word is the user name: `draftmesh`.",
      `Add a firewall rule that allows port 22 from your address, for the target tag \`${name}\`. Give it a priority below 900: the Deployer has rules of its own, and the lower number wins.`,
      "Sign in from your computer as `draftmesh`.",
      "The Deployer does not know your firewall rule and leaves it there. Remove it when you are done, and your key as well.",
      "Google describes the keys under [Add SSH keys to VMs](https://docs.cloud.google.com/compute/docs/connect/add-ssh-keys).",
    ],
    installLog: "journalctl -u google-startup-scripts.service -n 100 --no-pager -o cat",
  },
  server: {
    name: "A Linux server of your own",
    user: null,
    parts: ({ server }) => [{ what: "Server", name: server ? `${server.host}, port ${server.port}` : "unknown" }],
    snapshot: { how: "", schedule: "", link: "" },
    wayIn: () => ["Sign in as you always do: the Deployer changed nothing about the ways in that this server had. Whoever looks after the server can add your key."],
    installLog: null,
  },
};
