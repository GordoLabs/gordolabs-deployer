# DraftMesh on Google Cloud: one Compute Engine VM, a separate persistent data disk and a static
# address. Changing the image or a setting leaves the VM (terraform_data.install). When it is replaced, the data disk and the address stay.

locals {
  # The name in descriptions. A new description replaces some of the resources, so it never changes for DraftMesh.
  what = var.product == null ? "DraftMesh" : var.product.id

  # Everyone may connect, not only the ranges of a proxy in front of the site.
  web_open = contains(var.web_allowed_cidrs, "0.0.0.0/0")

  db_password = one([for p in terraform_data.database_password : sensitive(p.output)])

  # Names of databases stay taken for a while after a delete, and those of buckets are for all of Google Cloud.
  ending = one([for e in terraform_data.ending : substr(e.output, 0, 8)])

  services = concat(
    [for db in google_sql_database.this : {
      env = var.database.env
      values = {
        engine   = "postgres"
        host     = google_compute_address.database[0].address
        port     = "5432"
        name     = db.name
        username = google_sql_user.this[0].name
        password = local.db_password
        tls      = "true"
        sslmode  = "require"
        url      = "postgres://${google_sql_user.this[0].name}:${local.db_password}@${google_compute_address.database[0].address}:5432/${db.name}"
      }
    }],
    [for key in google_storage_hmac_key.files : {
      env = var.storage.env
      values = {
        # Programs know Google by this very name, and then leave out what its S3 interface does not take.
        endpoint        = "https://storage.googleapis.com"
        region          = "auto"
        bucket          = google_storage_bucket.files[0].name
        accessKeyId     = key.access_id
        secretAccessKey = key.secret
        pathStyle       = "true"
      }
    }],
    [for s in module.data_server : { env = var.data_server.env, values = s.values }],
  )
}

resource "google_compute_address" "this" {
  name = var.name
}

resource "google_compute_disk" "data" {
  name = "${var.name}-data"
  type = "pd-balanced"
  size = var.data_disk_gb
}

resource "google_compute_firewall" "web" {
  name          = "${var.name}-web"
  network       = var.network
  description   = "${local.what}: HTTP (redirect and certificate challenge), HTTPS and HTTP/3 from anywhere"
  source_ranges = var.web_allowed_cidrs
  target_tags   = [var.name]
  # Always before the rule that refuses everyone else, which wins a tie: the two change in no fixed order.
  priority = 900

  allow {
    protocol = "tcp"
    ports    = ["80", "443"]
  }
  dynamic "allow" {
    for_each = local.web_open ? [1] : []
    content {
      protocol = "udp"
      ports    = ["443"]
    }
  }
}

# Another rule of the network may open the web ports of every VM.
resource "google_compute_firewall" "deny_web" {
  count = local.web_open ? 0 : 1

  name          = "${var.name}-deny-web"
  network       = var.network
  description   = "${local.what}: the site only from the allowed ranges, whatever the network's other rules allow"
  source_ranges = ["0.0.0.0/0"]
  target_tags   = [var.name]
  priority      = 1000

  deny {
    protocol = "tcp"
    ports    = ["80", "443"]
  }
  deny {
    protocol = "udp"
    ports    = ["443"]
  }
}

resource "google_compute_firewall" "ssh" {
  count = length(var.ssh_allowed_cidrs) > 0 ? 1 : 0

  name          = "${var.name}-ssh"
  network       = var.network
  description   = "${local.what}: SSH from the allowed ranges"
  source_ranges = var.ssh_allowed_cidrs
  target_tags   = [var.name]
  # The lower number wins, and a deny wins a tie. 1000 is the provider's default.
  priority = var.close_other_ssh ? 900 : 1000

  allow {
    protocol = "tcp"
    ports    = ["22"]
  }
}

# Google's "default" network comes with a rule that opens port 22 of every VM to everyone.
resource "google_compute_firewall" "deny_ssh" {
  count = var.close_other_ssh ? 1 : 0

  name          = "${var.name}-deny-ssh"
  network       = var.network
  description   = "${local.what}: no SSH from anywhere else, whatever the network's other rules allow"
  source_ranges = ["0.0.0.0/0"]
  target_tags   = [var.name]
  priority      = 1000

  deny {
    protocol = "tcp"
    ports    = ["22"]
  }
}

# --- Database (optional) ---------------------------------------------------

# Made up once and kept in the state, like the password below.
resource "terraform_data" "ending" {
  count = var.database == null && var.storage == null ? 0 : 1

  input = replace(uuid(), "-", "")

  lifecycle {
    ignore_changes = [input]
  }
}

# Made up once and kept in the state. uuid() is random, and gives another one in every plan: those are ignored.
resource "terraform_data" "database_password" {
  count = var.database == null ? 0 : 1

  input = replace("${uuid()}${uuid()}", "-", "")

  lifecycle {
    ignore_changes = [input]
  }
}

resource "google_sql_database_instance" "this" {
  count = var.database == null ? 0 : 1

  name             = "${var.name}-db-${local.ending}"
  database_version = "POSTGRES_${var.database.version}"
  # The Deployer refuses a plan that deletes a database in use. This would stop its own delete as well.
  deletion_protection = false

  settings {
    # Without this, Google takes the bigger edition, which has other sizes.
    edition = "ENTERPRISE"
    tier    = var.database.size

    # It grows by itself.
    disk_size       = 10
    disk_type       = "PD_SSD"
    disk_autoresize = true

    # No address on the internet. The one in this network is below.
    ip_configuration {
      ipv4_enabled = false
      ssl_mode     = "ENCRYPTED_ONLY"
      psc_config {
        psc_enabled               = true
        allowed_consumer_projects = [var.project]
      }
    }

    backup_configuration {
      enabled = true
      backup_retention_settings {
        retained_backups = 7
      }
    }

    # `terraform destroy` leaves a last backup behind.
    final_backup_config {
      enabled        = true
      retention_days = 30
    }
  }
}

resource "google_sql_user" "this" {
  count = var.database == null ? 0 : 1

  instance = google_sql_database_instance.this[0].name
  name     = "app"
  password = local.db_password
  # PostgreSQL deletes no user that owns tables. It goes with the instance.
  deletion_policy = "ABANDON"
}

resource "google_sql_database" "this" {
  count = var.database == null ? 0 : 1

  instance        = google_sql_database_instance.this[0].name
  name            = "app"
  deletion_policy = "ABANDON"
}

resource "google_compute_address" "database" {
  count = var.database == null ? 0 : 1

  name         = "${var.name}-db"
  address_type = "INTERNAL"
  # A network with automatic subnets gives them its own name.
  subnetwork = var.network
}

# Private Service Connect: the database answers at this address, inside the network alone.
resource "google_compute_forwarding_rule" "database" {
  count = var.database == null ? 0 : 1

  name                  = "${var.name}-db"
  network               = var.network
  ip_address            = google_compute_address.database[0].id
  target                = google_sql_database_instance.this[0].psc_service_attachment_link
  load_balancing_scheme = ""
}

# --- Files (optional) ------------------------------------------------------

resource "google_storage_bucket" "files" {
  count = var.storage == null ? 0 : 1

  name                        = "${trimsuffix(substr(var.name, 0, 30), "-")}-files-${local.ending}"
  location                    = var.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  # Deleting the deployment deletes the files too, as the Deployer says before.
  force_destroy = true

  # A product may have browsers send and fetch files themselves, with addresses it signs.
  cors {
    origin          = ["https://${var.domain}"]
    method          = ["GET", "HEAD", "PUT"]
    response_header = ["Content-Type", "ETag"]
    max_age_seconds = 3600
  }
}

# The server's own account, for this bucket and nothing else.
resource "google_service_account" "files" {
  count = var.storage == null ? 0 : 1

  # Google takes 30 characters.
  account_id   = "${trimsuffix(substr(var.name, 0, 15), "-")}-files-${local.ending}"
  display_name = "${var.name}: files"
}

# The second role is for looking at the bucket itself, which some products do when they start.
resource "google_storage_bucket_iam_member" "files" {
  for_each = var.storage == null ? toset([]) : toset(["roles/storage.objectUser", "roles/storage.legacyBucketReader"])

  bucket = google_storage_bucket.files[0].name
  role   = each.value
  member = "serviceAccount:${google_service_account.files[0].email}"
}

# A key for the S3 interface of Cloud Storage.
resource "google_storage_hmac_key" "files" {
  count = var.storage == null ? 0 : 1

  service_account_email = google_service_account.files[0].email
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
  host        = google_compute_instance.data_server[0].network_interface[0].network_ip
  data_device = "/dev/disk/by-id/google-deployer-data"
}

resource "google_compute_disk" "data_server" {
  count = var.data_server == null ? 0 : 1

  name = "${var.name}-db-data"
  type = "pd-balanced"
  size = var.data_server.disk_gb
}

resource "google_compute_firewall" "data_server" {
  count = var.data_server == null ? 0 : 1

  name        = "${var.name}-db"
  network     = var.network
  description = "${local.what}: the database, from the product's server"
  source_tags = [var.name, "${var.name}-db-client"]
  target_tags = ["${var.name}-db"]
  priority    = 900

  allow {
    protocol = "tcp"
    ports    = [tostring(module.data_server[0].port)]
  }
}

# Google's "default" network lets in SSH from everywhere, and everything from its other VMs.
resource "google_compute_firewall" "deny_data_server" {
  count = var.data_server == null ? 0 : 1

  name          = "${var.name}-db-deny"
  network       = var.network
  description   = "${local.what}: nothing else reaches the database, whatever the network's other rules allow"
  source_ranges = ["0.0.0.0/0"]
  target_tags   = ["${var.name}-db"]
  priority      = 1000

  deny {
    protocol = "all"
  }
}

resource "google_compute_instance" "data_server" {
  count = var.data_server == null ? 0 : 1

  name                      = "${var.name}-db"
  machine_type              = var.data_server.size
  allow_stopping_for_update = true
  tags                      = ["${var.name}-db"]

  boot_disk {
    initialize_params {
      image = "ubuntu-os-cloud/ubuntu-2404-lts-amd64"
      size  = 20
    }
  }

  attached_disk {
    source      = google_compute_disk.data_server[0].id
    device_name = "deployer-data"
  }

  # The address on the internet is for downloads: the firewall lets nothing in from there.
  network_interface {
    network = var.network
    access_config {}
  }

  metadata_startup_script = module.data_server[0].script

  shielded_instance_config {
    enable_secure_boot = true
  }

  # A newer script is for new servers. The database here keeps running, and updates itself.
  lifecycle {
    ignore_changes = [metadata_startup_script]
  }

  depends_on = [google_compute_firewall.data_server, google_compute_firewall.deny_data_server]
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
  wait_for       = one(concat([for m in google_compute_instance.data_server : "${m.network_interface[0].network_ip}:${module.data_server[0].port}"], [for d in var.shared_data[*] : "${d.host}:${d.port}"]))
  data_device    = "/dev/disk/by-id/google-draftmesh-data"
}

resource "google_compute_instance" "this" {
  name         = var.name
  machine_type = var.machine_type
  # A new machine_type needs a stopped VM. The script and the containers start again by themselves.
  allow_stopping_for_update = true

  tags = concat([var.name], var.shared_data[*].tag)

  boot_disk {
    initialize_params {
      image = "ubuntu-os-cloud/ubuntu-2404-lts-amd64"
      size  = 20
    }
  }

  attached_disk {
    source      = google_compute_disk.data.id
    device_name = "draftmesh-data"
  }

  network_interface {
    network = var.network
    access_config {
      nat_ip = google_compute_address.this.address
    }
  }

  # Without a key, signing in is left to the project (`gcloud compute ssh`, OS Login). OS Login
  # ignores keys in metadata, so naming a key turns it off for this VM.
  #
  # The startup script runs on every boot (it is safe to repeat), so the VM always has the newest one. In
  # metadata_startup_script, a changed one would replace the VM. terraform_data.install runs it without a reboot.
  metadata = merge({ startup-script = module.bootstrap.script }, var.ssh_public_key == "" ? {} : {
    ssh-keys       = "draftmesh:${var.ssh_public_key}"
    enable-oslogin = "FALSE"
  })

  shielded_instance_config {
    enable_secure_boot = true
  }

  # What the product reaches from its first start on.
  depends_on = [google_compute_forwarding_rule.database, google_storage_bucket_iam_member.files]
}

# What the server should run. When this changes and the server stays, the Deployer runs the script on it: see docs/guide.md, "What an update does".
resource "terraform_data" "install" {
  input = sha256(module.bootstrap.script)
}

# --- DNS (optional) --------------------------------------------------------

resource "google_dns_record_set" "this" {
  count = var.dns_managed_zone == "" ? 0 : 1

  managed_zone = var.dns_managed_zone
  name         = "${var.domain}."
  type         = "A"
  ttl          = 300
  rrdatas      = [google_compute_address.this.address]
}
