# The Deployer's Terraform

What the Deployer applies when it sets up or changes a server. People don't run these by hand: the Deployer writes the
settings, keeps the state and brings its own Terraform. To run DraftMesh with Terraform yourself, use the
[configurations in draftmesh_oss](https://github.com/GordoLabs/draftmesh_oss/tree/main/deploy/terraform) instead.

| Folder | What it creates |
|---|---|
| [`aws/`](aws) | An EC2 instance in its own small VPC, an encrypted EBS data disk, an Elastic IP. |
| [`gcp/`](gcp) | A Compute Engine VM, a persistent data disk, a static address, firewall rules. |
| [`digitalocean/`](digitalocean) | A Droplet, a block-storage volume, a reserved IP, a firewall. |
| [`server/`](server) | Nothing new: it signs in to a Linux server over SSH and sets it up. |
| [`modules/bootstrap/`](modules/bootstrap) | The script all of them run on the server. It mounts the data disk, installs Docker, and builds and starts the product behind Caddy. On a Deployer server it also adds [`self-update.sh`](modules/bootstrap/files/self-update.sh), which replaces the Deployer when an owner asks. |

## Before you change anything here

- **Without a `product`, the script must stay the same to the byte,** apart from what the change is about. It installs DraftMesh and the
  Deployer itself. Another script means another machine: every such server is replaced with its next deployment.
- **Each deployment keeps a frozen copy** of these files. It gets the new ones with an update, not before.
- **The adapters set these variables** (`src/targets/`). `test/targets/drift.test.ts` fails when the two disagree.
- **DraftMesh's stack has a twin** in draftmesh_oss: `docker-compose.yml`, `Caddyfile` and `bootstrap.sh` in
  `modules/bootstrap/files`. A fix to one usually belongs in both.
- **AWS takes a script of at most 16 KB.** The one for a Deployer server is close to 13 KB before its settings, so its files go in without comments.
- **Tests don't run `self-update.sh`.** After a change, try it with Docker: a good version, one that does not start, and one cut off halfway.
- After a change to a `versions.tf`, [update `locks/`](../CONTRIBUTING.md#bump-terraform-and-the-providers).
