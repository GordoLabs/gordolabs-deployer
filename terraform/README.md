# The Deployer's Terraform

What the Deployer applies when it sets up or changes a server. People don't run these by hand: the Deployer writes the
settings, keeps the state and brings its own Terraform.

| Folder | What it creates |
|---|---|
| [`aws/`](aws) | An EC2 instance in its own small VPC, an encrypted EBS data disk, an Elastic IP. With `database`, PostgreSQL in Amazon RDS, with `data_server`, a second instance that runs the database, and with `storage`, a private S3 bucket. |
| [`azure/`](azure) | A resource group with a virtual machine in its own virtual network, a managed disk, a static public address, a network security group. With `database`, Azure Database for PostgreSQL, and with `data_server`, a second machine that runs the database. Azure Blob Storage has no S3 interface, so there is no `storage`. |
| [`gcp/`](gcp) | A Compute Engine VM, a persistent data disk, a static address, firewall rules. With `database`, PostgreSQL in Cloud SQL with a private address, with `data_server`, a second VM that runs the database, and with `storage`, a private Cloud Storage bucket. |
| [`digitalocean/`](digitalocean) | A Droplet, a block-storage volume, a reserved IP, a firewall. With `database`, a managed PostgreSQL cluster, and with `data_server`, a second Droplet that runs the database. |
| [`server/`](server) | Nothing new: it signs in to a Linux server over SSH and sets it up. |
| [`modules/bootstrap/`](modules/bootstrap) | The script all of them run on the server. It mounts the data disk, installs Docker, and builds and starts the product behind Caddy. On a Deployer server it also adds [`self-update.sh`](modules/bootstrap/files/self-update.sh), which replaces the Deployer when an owner asks. |
| [`modules/data-server/`](modules/data-server) | The script of a data server: PostgreSQL, MySQL or MongoDB in a container, for one product, with empty databases for 15 more that can join later through `shared_data`. A running one never gets a newer script. |

## Before you change anything here

- **Without a `product`, the script must stay the same to the byte,** apart from what the change is about. It installs the
  products whose settings files come with the app (`src/products/`), such as the Deployer itself. Every running server of
  those products runs a changed script once more, with its next deployment.
- **A changed script does not replace a machine.** `terraform_data.install` changes instead, and the Deployer then runs `install_script` on the server over SSH. So the script has to
  work on a server where an older one ran, be safe to repeat and to cut off at any point, and prepare everything before it stops what runs.
- **Keep the names `terraform_data.install`, `install_script` and those of the machines.** The Deployer looks for them (`src/main/view.ts`).
- **Each deployment keeps a frozen copy** of these files. It gets the new ones with an update, not before.
- **The adapters set these variables** (`src/targets/`). `test/targets/drift.test.ts` fails when the two disagree.
- **Databases and buckets hold data.** A change that makes Terraform replace one loses it. The Deployer stops such a plan, and then nobody can update.
- **Three files have a twin** in another repository: `docker-compose.yml`, `Caddyfile` and `bootstrap.sh` in
  `modules/bootstrap/files`. A fix to one usually belongs in both; [AGENTS.md](../AGENTS.md#traps) says where.
- **AWS takes a script of at most 16 KB.** The one for a Deployer server is close to 13 KB before its settings, so its files go in without comments.
- **Tests don't run `self-update.sh`.** After a change, try it with Docker: a good version, one that does not start, and one cut off halfway.
- After a change to a `versions.tf`, [update `locks/`](../CONTRIBUTING.md#bump-terraform-and-the-providers).
