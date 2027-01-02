# Renders the script that turns a fresh machine into a database server for one product: the database in a container, its
# files on a disk of their own. It creates no resources. The firewall around the machine lets only the product's server in.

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
    ".env" = "DRAFTMESH_DATA_DIR='/var/lib/deployer-data'\nDM_DATA_DEVICE='${var.data_device}'\nDB_PASSWORD='${var.password}'\n"
  }
}
