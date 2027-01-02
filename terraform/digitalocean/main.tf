# DraftMesh on DigitalOcean: one Droplet, a separate block-storage volume for the data and a
# reserved IP. Changing the image or a setting leaves the Droplet (terraform_data.install). When it is replaced, the volume and the address stay.

locals {
  # The name in descriptions. A new description replaces some of the resources, so it never changes for DraftMesh.
  what = var.product == null ? "DraftMesh" : var.product.id

  # Everyone may connect, not only the ranges of a proxy in front of the site.
  web_open = contains(var.web_allowed_cidrs, "0.0.0.0/0")

  services = concat([for db in digitalocean_database_cluster.this : {
    env = var.database.env
    values = {
      engine   = "postgres"
      host     = db.private_host
      port     = tostring(db.port)
      name     = db.database
      username = db.user
      password = db.password
      tls      = "true"
      sslmode  = "require"
      url      = "postgres://${urlencode(db.user)}:${urlencode(db.password)}@${db.private_host}:${db.port}/${db.database}"
    }
  }], [for s in module.data_server : { env = var.data_server.env, values = s.values }])
}

resource "digitalocean_reserved_ip" "this" {
  region = var.region
}

resource "digitalocean_volume" "data" {
  name        = "${var.name}-data"
  region      = var.region
  size        = var.data_disk_gb
  description = var.product == null ? "DraftMesh documents, meta database and certificates" : "${local.what} data and certificates"
}

module "bootstrap" {
  source = "../modules/bootstrap"

  domain         = var.domain
  image          = var.image
  build_from_git = var.build_from_git
  build_target   = var.build_target
  build_branch   = var.build_branch
  product        = var.product
  git_token      = var.git_token
  extra_env      = var.extra_env
  services       = local.services
  wait_for       = one(concat([for m in digitalocean_droplet.data_server : "${m.ipv4_address_private}:${module.data_server[0].port}"], [for d in var.shared_data[*] : "${d.host}:${d.port}"]))
  data_device    = "/dev/disk/by-id/scsi-0DO_Volume_${digitalocean_volume.data.name}"
}

# --- Database (optional) ---------------------------------------------------

resource "digitalocean_tag" "database" {
  count = var.database == null && var.data_server == null ? 0 : 1

  name = "${var.name}-database"
}

resource "digitalocean_database_cluster" "this" {
  count = var.database == null ? 0 : 1

  name       = "${var.name}-db"
  engine     = "pg"
  version    = var.database.version
  size       = var.database.size
  region     = var.region
  node_count = 1
}

# Only the Droplet gets in, by its tag: a cluster without a rule takes connections from anywhere.
resource "digitalocean_database_firewall" "this" {
  count = var.database == null ? 0 : 1

  cluster_id = digitalocean_database_cluster.this[0].id
  rule {
    type  = "tag"
    value = digitalocean_tag.database[0].name
  }
}

# --- Data server (optional) ------------------------------------------------

# Made up once and kept in the state. uuid() is random, and gives another one in every plan: those are ignored.
resource "terraform_data" "data_password" {
  count = var.data_server == null ? 0 : 1

  input = replace("${uuid()}${uuid()}", "-", "")

  lifecycle {
    ignore_changes = [input]
  }
}

# What the passwords of other products that use this data server are made from: see modules/data-server. Kept like the one above.
resource "terraform_data" "data_shares" {
  count = var.data_server == null ? 0 : 1

  input = replace("${uuid()}${uuid()}", "-", "")

  lifecycle {
    ignore_changes = [input]
  }
}

module "data_server" {
  source = "../modules/data-server"
  count  = var.data_server == null ? 0 : 1

  engine      = var.data_server.engine
  password    = sensitive(terraform_data.data_password[0].output)
  shares_key  = sensitive(terraform_data.data_shares[0].output)
  host        = digitalocean_droplet.data_server[0].ipv4_address_private
  data_device = "/dev/disk/by-id/scsi-0DO_Volume_${digitalocean_volume.data_server[0].name}"
}

resource "digitalocean_volume" "data_server" {
  count = var.data_server == null ? 0 : 1

  name        = "${var.name}-db-data"
  region      = var.region
  size        = var.data_server.disk_gb
  description = "${local.what} database"
}

resource "digitalocean_tag" "data_server" {
  count = var.data_server == null ? 0 : 1

  name = "${var.name}-data-server"
}

# By tag, so that it is there before the Droplet is. Nothing else gets in, also not over SSH.
resource "digitalocean_firewall" "data_server" {
  count = var.data_server == null ? 0 : 1

  name = "${var.name}-db"
  tags = [digitalocean_tag.data_server[0].name]

  inbound_rule {
    protocol    = "tcp"
    port_range  = tostring(module.data_server[0].port)
    source_tags = [digitalocean_tag.database[0].name]
  }
  outbound_rule {
    protocol              = "tcp"
    port_range            = "1-65535"
    destination_addresses = ["0.0.0.0/0", "::/0"]
  }
  outbound_rule {
    protocol              = "udp"
    port_range            = "1-65535"
    destination_addresses = ["0.0.0.0/0", "::/0"]
  }
}

resource "digitalocean_droplet" "data_server" {
  count = var.data_server == null ? 0 : 1

  name        = "${var.name}-db"
  region      = var.region
  size        = var.data_server.size
  image       = "ubuntu-24-04-x64"
  ssh_keys    = var.ssh_key_fingerprints
  volume_ids  = [digitalocean_volume.data_server[0].id]
  tags        = [digitalocean_tag.data_server[0].name]
  user_data   = module.data_server[0].script
  resize_disk = false

  # A newer script is for new servers. The database here keeps running, and updates itself.
  lifecycle {
    ignore_changes = [user_data, ssh_keys]
  }

  depends_on = [digitalocean_firewall.data_server]
}

# --- Server ----------------------------------------------------------------

resource "digitalocean_droplet" "this" {
  name       = var.name
  region     = var.region
  size       = var.size
  image      = "ubuntu-24-04-x64"
  ssh_keys   = var.ssh_key_fingerprints
  volume_ids = [digitalocean_volume.data.id]
  vpc_uuid   = one(var.shared_data[*].vpc)
  tags       = var.database == null && var.data_server == null && var.shared_data == null ? null : concat(digitalocean_tag.database[*].name, var.shared_data[*].tag)
  # cloud-init runs it once per Droplet, so a changed script is for new ones. terraform_data.install brings it to this one.
  user_data = module.bootstrap.script

  # Growing the system disk cannot be undone, and would rule out every size with a smaller one. The
  # documents are on the volume.
  resize_disk = false

  lifecycle {
    ignore_changes = [user_data]
  }
}

# What the server should run. When this changes and the server stays, the Deployer runs the script on it: see docs/guide.md, "What an update does".
resource "terraform_data" "install" {
  input = sha256(module.bootstrap.script)
}

resource "digitalocean_reserved_ip_assignment" "this" {
  ip_address = digitalocean_reserved_ip.this.ip_address
  droplet_id = digitalocean_droplet.this.id
}

resource "digitalocean_firewall" "this" {
  name        = var.name
  droplet_ids = [digitalocean_droplet.this.id]

  # HTTP (redirect and certificate challenge), HTTPS and HTTP/3 from var.web_allowed_cidrs.
  inbound_rule {
    protocol         = "tcp"
    port_range       = "80"
    source_addresses = var.web_allowed_cidrs
  }
  inbound_rule {
    protocol         = "tcp"
    port_range       = "443"
    source_addresses = var.web_allowed_cidrs
  }
  dynamic "inbound_rule" {
    for_each = local.web_open ? [1] : []
    content {
      protocol         = "udp"
      port_range       = "443"
      source_addresses = var.web_allowed_cidrs
    }
  }
  dynamic "inbound_rule" {
    for_each = length(var.ssh_allowed_cidrs) > 0 ? [1] : []
    content {
      protocol         = "tcp"
      port_range       = "22"
      source_addresses = var.ssh_allowed_cidrs
    }
  }

  outbound_rule {
    protocol              = "tcp"
    port_range            = "1-65535"
    destination_addresses = ["0.0.0.0/0", "::/0"]
  }
  outbound_rule {
    protocol              = "udp"
    port_range            = "1-65535"
    destination_addresses = ["0.0.0.0/0", "::/0"]
  }
  outbound_rule {
    protocol              = "icmp"
    destination_addresses = ["0.0.0.0/0", "::/0"]
  }
}

# --- DNS (optional) --------------------------------------------------------

resource "digitalocean_record" "this" {
  count = var.dns_zone == "" ? 0 : 1

  domain = var.dns_zone
  type   = "A"
  name   = var.domain == var.dns_zone ? "@" : trimsuffix(var.domain, ".${var.dns_zone}")
  value  = digitalocean_reserved_ip.this.ip_address
  ttl    = 300
}
