# DraftMesh on Azure: one virtual machine in a resource group and a small network of its own, a separate managed disk
# for the data and a static address. Changing the image or a setting leaves the machine (terraform_data.install). When it is replaced, the data disk and the
# address stay.
#
# Terraform detaches the data disk before it deletes the machine, also from one that runs. So before an apply that
# replaces the machine, stop it: the Deployer does.

locals {
  what = var.product == null ? "DraftMesh" : var.product.id

  # Everyone may connect, not only the ranges of a proxy in front of the site.
  web_open = contains(var.web_allowed_cidrs, "0.0.0.0/0")

  subnet_id   = var.shared_data == null ? one(azurerm_subnet.this[*].id) : var.shared_data.subnet
  db_password = one([for p in terraform_data.database_password : sensitive(p.output)])

  services = concat(
    [for db in azurerm_postgresql_flexible_server.this : {
      env = var.database.env
      values = {
        engine   = "postgres"
        host     = db.fqdn
        port     = "5432"
        name     = azurerm_postgresql_flexible_server_database.this[0].name
        username = db.administrator_login
        password = local.db_password
        tls      = "true"
        sslmode  = "require"
        url      = "postgres://${db.administrator_login}:${local.db_password}@${db.fqdn}:5432/${azurerm_postgresql_flexible_server_database.this[0].name}"
      }
    }],
    [for s in module.data_server : { env = var.data_server.env, values = s.values }],
  )

  # Where the one data disk shows up depends on the size of the machine and on the age of its Ubuntu image. Both
  # machines find it under this name, which the lines below make before the rest of the script runs.
  data_device = "/dev/disk/deployer-data"
  find_disk   = <<-EOT
    #!/usr/bin/env bash
    for _ in $(seq 1 120); do
      for disk in /dev/disk/azure/scsi1/lun0 /dev/disk/azure/data/by-lun/0; do
        if [ -b "$disk" ]; then ln -sfn "$disk" ${local.data_device}; break 2; fi
      done
      sleep 5
    done
  EOT
}

# Everything is in here, apart from an address record in a DNS zone of yours.
resource "azurerm_resource_group" "this" {
  name     = var.name
  location = var.region
}

# --- Network ---------------------------------------------------------------

# None of its own when the database is on the data server of another deployment: the server then joins that one's network.

resource "azurerm_virtual_network" "this" {
  count = var.shared_data == null ? 1 : 0

  name                = var.name
  resource_group_name = azurerm_resource_group.this.name
  location            = azurerm_resource_group.this.location
  address_space       = ["10.42.0.0/16"]
}

resource "azurerm_subnet" "this" {
  count = var.shared_data == null ? 1 : 0

  name                 = "servers"
  resource_group_name  = azurerm_resource_group.this.name
  virtual_network_name = azurerm_virtual_network.this[0].name
  address_prefixes     = ["10.42.0.0/24"]
}

resource "azurerm_public_ip" "this" {
  name                = var.name
  resource_group_name = azurerm_resource_group.this.name
  location            = azurerm_resource_group.this.location
  allocation_method   = "Static"
  sku                 = "Standard"
}

resource "azurerm_network_security_group" "this" {
  name                = var.name
  resource_group_name = azurerm_resource_group.this.name
  location            = azurerm_resource_group.this.location

  security_rule {
    name                       = "web"
    description                = "${local.what}: HTTP (redirect and certificate challenge) and HTTPS"
    priority                   = 100
    direction                  = "Inbound"
    access                     = "Allow"
    protocol                   = "Tcp"
    source_port_range          = "*"
    source_address_prefix      = length(var.web_allowed_cidrs) == 1 ? var.web_allowed_cidrs[0] : null
    source_address_prefixes    = length(var.web_allowed_cidrs) == 1 ? null : var.web_allowed_cidrs
    destination_port_ranges    = ["80", "443"]
    destination_address_prefix = "*"
  }
  dynamic "security_rule" {
    for_each = local.web_open ? [1] : []
    content {
      name                       = "http3"
      description                = "${local.what}: HTTP/3"
      priority                   = 110
      direction                  = "Inbound"
      access                     = "Allow"
      protocol                   = "Udp"
      source_port_range          = "*"
      source_address_prefix      = "0.0.0.0/0"
      destination_port_range     = "443"
      destination_address_prefix = "*"
    }
  }
  dynamic "security_rule" {
    for_each = length(var.ssh_allowed_cidrs) > 0 ? [1] : []
    content {
      name                       = "ssh"
      description                = "${local.what}: SSH from the allowed ranges"
      priority                   = 120
      direction                  = "Inbound"
      access                     = "Allow"
      protocol                   = "Tcp"
      source_port_range          = "*"
      source_address_prefix      = length(var.ssh_allowed_cidrs) == 1 ? var.ssh_allowed_cidrs[0] : null
      source_address_prefixes    = length(var.ssh_allowed_cidrs) == 1 ? null : var.ssh_allowed_cidrs
      destination_port_range     = "22"
      destination_address_prefix = "*"
    }
  }
  # Azure's own rules let in everything from the other machines of the network.
  security_rule {
    name                       = "deny-rest"
    description                = "${local.what}: nothing else"
    priority                   = 4000
    direction                  = "Inbound"
    access                     = "Deny"
    protocol                   = "*"
    source_port_range          = "*"
    source_address_prefix      = "*"
    destination_port_range     = "*"
    destination_address_prefix = "*"
  }
}

resource "azurerm_network_interface" "this" {
  name                = var.name
  resource_group_name = azurerm_resource_group.this.name
  location            = azurerm_resource_group.this.location

  ip_configuration {
    name                          = "main"
    subnet_id                     = local.subnet_id
    private_ip_address_allocation = "Dynamic"
    public_ip_address_id          = azurerm_public_ip.this.id
  }
}

resource "azurerm_network_interface_security_group_association" "this" {
  network_interface_id      = azurerm_network_interface.this.id
  network_security_group_id = azurerm_network_security_group.this.id
}

# --- Data disk -------------------------------------------------------------

resource "azurerm_managed_disk" "data" {
  name                 = "${var.name}-data"
  resource_group_name  = azurerm_resource_group.this.name
  location             = azurerm_resource_group.this.location
  storage_account_type = "Premium_LRS"
  create_option        = "Empty"
  disk_size_gb         = var.data_disk_gb
}

# --- Database (optional) ---------------------------------------------------

# Azure puts the database into a part of the network that has nothing else in it. No way leads to it from the internet.
resource "azurerm_subnet" "database" {
  count = var.database == null ? 0 : 1

  name                 = "database"
  resource_group_name  = azurerm_resource_group.this.name
  virtual_network_name = azurerm_virtual_network.this[0].name
  address_prefixes     = ["10.42.10.0/24"]

  delegation {
    name = "postgresql"
    service_delegation {
      name    = "Microsoft.DBforPostgreSQL/flexibleServers"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }

  # Azure adds one for the database by itself.
  lifecycle {
    ignore_changes = [service_endpoint]
  }
}

# The server finds the database by its name in here.
resource "azurerm_private_dns_zone" "database" {
  count = var.database == null ? 0 : 1

  name                = "${var.name}.private.postgres.database.azure.com"
  resource_group_name = azurerm_resource_group.this.name
}

resource "azurerm_private_dns_zone_virtual_network_link" "database" {
  count = var.database == null ? 0 : 1

  name                = "database"
  private_dns_zone_id = azurerm_private_dns_zone.database[0].id
  virtual_network_id  = azurerm_virtual_network.this[0].id
}

# Made up once and kept in the state. uuid() is random, and gives another one in every plan: those are ignored.
# Azure wants three kinds of characters, so a capital letter comes first.
resource "terraform_data" "database_password" {
  count = var.database == null ? 0 : 1

  input = "A${replace("${uuid()}${uuid()}", "-", "")}"

  lifecycle {
    ignore_changes = [input]
  }
}

resource "azurerm_postgresql_flexible_server" "this" {
  count = var.database == null ? 0 : 1

  # Names of databases are for all of Azure, so this one gets an ending of its own.
  name                = "${var.name}-db-${nonsensitive(substr(sha256(local.db_password), 0, 8))}"
  resource_group_name = azurerm_resource_group.this.name
  location            = azurerm_resource_group.this.location
  version             = var.database.version
  sku_name            = var.database.size

  administrator_login    = "app"
  administrator_password = local.db_password

  delegated_subnet_id           = azurerm_subnet.database[0].id
  private_dns_zone_id           = azurerm_private_dns_zone.database[0].id
  public_network_access_enabled = false

  # It grows by itself.
  storage_mb            = 32768
  auto_grow_enabled     = true
  backup_retention_days = 7

  # Azure picks the zone. A disk that has grown must not be asked to shrink: that would make a new database.
  lifecycle {
    ignore_changes = [zone, storage_mb, storage_tier]
  }

  depends_on = [azurerm_private_dns_zone_virtual_network_link.database]
}

resource "azurerm_postgresql_flexible_server_database" "this" {
  count = var.database == null ? 0 : 1

  name      = "app"
  server_id = azurerm_postgresql_flexible_server.this[0].id
  charset   = "UTF8"
  collation = "en_US.utf8"
}

# Azure refuses every extension that is not on this list. These are common ones that products turn on by themselves.
resource "azurerm_postgresql_flexible_server_configuration" "extensions" {
  count = var.database == null ? 0 : 1

  name      = "azure.extensions"
  server_id = azurerm_postgresql_flexible_server.this[0].id
  value     = "BTREE_GIN,BTREE_GIST,CITEXT,FUZZYSTRMATCH,HSTORE,INTARRAY,LTREE,PG_TRGM,PGCRYPTO,UNACCENT,UUID-OSSP,VECTOR"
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
  host        = azurerm_network_interface.data_server[0].private_ip_address
  data_device = local.data_device
}

# The servers of other products that use the data server are in this group too. It opens nothing by itself.
resource "azurerm_application_security_group" "data_clients" {
  count = var.data_server == null ? 0 : 1

  name                = "${var.name}-db-client"
  resource_group_name = azurerm_resource_group.this.name
  location            = azurerm_resource_group.this.location
}

resource "azurerm_network_interface_application_security_group_association" "data_client" {
  count = var.data_server == null && var.shared_data == null ? 0 : 1

  network_interface_id          = azurerm_network_interface.this.id
  application_security_group_id = var.shared_data == null ? azurerm_application_security_group.data_clients[0].id : var.shared_data.group
}

resource "azurerm_network_security_group" "data_server" {
  count = var.data_server == null ? 0 : 1

  name                = "${var.name}-db"
  resource_group_name = azurerm_resource_group.this.name
  location            = azurerm_resource_group.this.location

  security_rule {
    name                                  = "database"
    description                           = "${local.what}: the database, from the servers that use it"
    priority                              = 100
    direction                             = "Inbound"
    access                                = "Allow"
    protocol                              = "Tcp"
    source_port_range                     = "*"
    source_application_security_group_ids = [azurerm_application_security_group.data_clients[0].id]
    destination_port_range                = tostring(module.data_server[0].port)
    destination_address_prefix            = "*"
  }
  security_rule {
    name                       = "deny-rest"
    description                = "${local.what}: nothing else, also not from the other machines of the network"
    priority                   = 4000
    direction                  = "Inbound"
    access                     = "Deny"
    protocol                   = "*"
    source_port_range          = "*"
    source_address_prefix      = "*"
    destination_port_range     = "*"
    destination_address_prefix = "*"
  }
}

# The address on the internet is for downloads: the security group lets nothing in from there.
resource "azurerm_public_ip" "data_server" {
  count = var.data_server == null ? 0 : 1

  name                = "${var.name}-db"
  resource_group_name = azurerm_resource_group.this.name
  location            = azurerm_resource_group.this.location
  allocation_method   = "Static"
  sku                 = "Standard"
}

resource "azurerm_network_interface" "data_server" {
  count = var.data_server == null ? 0 : 1

  name                = "${var.name}-db"
  resource_group_name = azurerm_resource_group.this.name
  location            = azurerm_resource_group.this.location

  ip_configuration {
    name                          = "main"
    subnet_id                     = local.subnet_id
    private_ip_address_allocation = "Dynamic"
    public_ip_address_id          = azurerm_public_ip.data_server[0].id
  }
}

resource "azurerm_network_interface_security_group_association" "data_server" {
  count = var.data_server == null ? 0 : 1

  network_interface_id      = azurerm_network_interface.data_server[0].id
  network_security_group_id = azurerm_network_security_group.data_server[0].id
}

resource "azurerm_managed_disk" "data_server" {
  count = var.data_server == null ? 0 : 1

  name                 = "${var.name}-db-data"
  resource_group_name  = azurerm_resource_group.this.name
  location             = azurerm_resource_group.this.location
  storage_account_type = "Premium_LRS"
  create_option        = "Empty"
  disk_size_gb         = var.data_server.disk_gb
}

resource "azurerm_linux_virtual_machine" "data_server" {
  count = var.data_server == null ? 0 : 1

  name                  = "${var.name}-db"
  resource_group_name   = azurerm_resource_group.this.name
  location              = azurerm_resource_group.this.location
  size                  = var.data_server.size
  network_interface_ids = [azurerm_network_interface.data_server[0].id]
  custom_data           = base64encode("${local.find_disk}${module.data_server[0].script}")
  secure_boot_enabled   = true
  vtpm_enabled          = true

  admin_username = "deployer"
  admin_ssh_key {
    username   = "deployer"
    public_key = var.ssh_public_key
  }

  os_disk {
    name                 = "${var.name}-db-system"
    caching              = "ReadWrite"
    storage_account_type = "Premium_LRS"
  }

  source_image_reference {
    publisher = "Canonical"
    offer     = "ubuntu-24_04-lts"
    sku       = "server"
    version   = "latest"
  }

  # A newer script is for new servers. The database here keeps running, and updates itself.
  lifecycle {
    ignore_changes = [custom_data, admin_ssh_key]
  }

  depends_on = [azurerm_network_interface_security_group_association.data_server]
}

resource "azurerm_virtual_machine_data_disk_attachment" "data_server" {
  count = var.data_server == null ? 0 : 1

  managed_disk_id    = azurerm_managed_disk.data_server[0].id
  virtual_machine_id = azurerm_linux_virtual_machine.data_server[0].id
  lun                = 0
  caching            = "None"
}

# --- Server ----------------------------------------------------------------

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
  wait_for       = one(concat([for n in azurerm_network_interface.data_server : "${n.private_ip_address}:${module.data_server[0].port}"], [for d in var.shared_data[*] : "${d.host}:${d.port}"]))
  data_device    = local.data_device
}

resource "azurerm_linux_virtual_machine" "this" {
  name                  = var.name
  resource_group_name   = azurerm_resource_group.this.name
  location              = azurerm_resource_group.this.location
  size                  = var.size
  network_interface_ids = [azurerm_network_interface.this.id]
  # cloud-init runs it once per machine, so a changed script is for new ones. terraform_data.install brings it to this one.
  custom_data         = base64encode("${local.find_disk}${module.bootstrap.script}")
  secure_boot_enabled = true
  vtpm_enabled        = true

  admin_username = "deployer"
  admin_ssh_key {
    username   = "deployer"
    public_key = var.ssh_public_key
  }

  os_disk {
    name                 = "${var.name}-system"
    caching              = "ReadWrite"
    storage_account_type = "Premium_LRS"
  }

  # A newer Ubuntu image alone does not replace a running server: this stays "latest".
  source_image_reference {
    publisher = "Canonical"
    offer     = "ubuntu-24_04-lts"
    sku       = "server"
    version   = "latest"
  }

  depends_on = [
    azurerm_network_interface_security_group_association.this,
    azurerm_network_interface_application_security_group_association.data_client,
    azurerm_postgresql_flexible_server_configuration.extensions,
  ]

  lifecycle {
    ignore_changes = [custom_data]
  }
}

# What the server should run. When this changes and the server stays, the Deployer runs the script on it: see docs/guide.md, "What an update does".
resource "terraform_data" "install" {
  input = sha256("${local.find_disk}${module.bootstrap.script}")
}

resource "azurerm_virtual_machine_data_disk_attachment" "data" {
  managed_disk_id    = azurerm_managed_disk.data.id
  virtual_machine_id = azurerm_linux_virtual_machine.this.id
  lun                = 0
  caching            = "None"
}

# --- DNS (optional) --------------------------------------------------------

resource "azurerm_dns_a_record" "this" {
  count = var.dns_zone_name == "" ? 0 : 1

  zone_name           = var.dns_zone_name
  resource_group_name = var.dns_zone_resource_group
  name                = var.domain == var.dns_zone_name ? "@" : trimsuffix(var.domain, ".${var.dns_zone_name}")
  ttl                 = 300
  records             = [azurerm_public_ip.this.ip_address]
}
