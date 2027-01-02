# Renders the script that turns a fresh machine into a database server for one product: the database in a container, its
# files on a disk of their own. Beside the product's own database there are 15 empty ones for other products. Each has a user that reaches
# nothing else, and whose password is the SHA-256 of `<shares_key>:<number>`. So a product can join later without a change to this machine.
# It creates no resources. The firewall around the machine decides which servers get in.

terraform {
  required_version = ">= 1.5"
}

locals {
  engines = {
    postgres = { port = 5432, scheme = "postgres", tls = true }
    mysql    = { port = 3306, scheme = "mysql", tls = true }
    # It wants a certificate for the exact address, which is not known yet when this is written.
    mongodb = { port = 27017, scheme = "mongodb", tls = false }
  }
  engine      = local.engines[var.engine]
  install_dir = "/opt/deployer-data"

  files = {
    "compose.yaml" = file("${path.module}/files/${var.engine}.yaml")
    # The data disk and Docker are set up by the same lines as on a product's server.
    "bootstrap.sh" = join("\n", [split("\n# 3. ", file("${path.module}/../bootstrap/files/bootstrap.sh"))[0], file("${path.module}/files/install.sh")])
    # Read by bootstrap.sh and by Docker Compose.
    ".env" = "DRAFTMESH_DATA_DIR='/var/lib/deployer-data'\nDM_DATA_DEVICE='${var.data_device}'\nDB_PASSWORD='${var.password}'\nSHARES_KEY='${var.shares_key}'\n"
  }
}
