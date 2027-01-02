variable "domain" {
  description = "The public host name people open, such as docs.example.com."
  type        = string
}

variable "name" {
  description = "The name given to the resources this configuration creates."
  type        = string
  default     = "draftmesh"
}

variable "image" {
  description = "The DraftMesh container image to run. Pin a version tag for a server you keep."
  type        = string
  default     = "ghcr.io/gordolabs/draftmesh_oss:latest"
}

variable "build_from_git" {
  description = "Build the image on the server instead of pulling it: an https git URL with an optional #ref. Empty pulls var.image."
  type        = string
  default     = ""
}

variable "build_target" {
  description = "With build_from_git: the Dockerfile stage to build. Empty builds the DraftMesh server; \"deployer\" builds the Deployer as a server."
  type        = string
  default     = ""
}

variable "build_branch" {
  description = "With the Deployer: the branch its server may install newer versions from. Empty: it does not update itself."
  type        = string
  default     = ""
}

variable "product" {
  description = "Another product to install instead of DraftMesh, from the repository in build_from_git. The Deployer fills this in from the product's deployer.json (docs/products.md)."
  type = object({
    id      = string
    compose = string
    service = string
    port    = number
    prepare = string
    secrets = list(string)
    overlay = optional(string, "")
  })
  default = null
}

variable "database" {
  description = "A PostgreSQL database in Azure Database for PostgreSQL to make for the product: the PostgreSQL version, the size (such as B_Standard_B1ms), and the product's settings for it, with placeholders such as {host}. Null makes none."
  type = object({
    version = string
    size    = string
    env     = map(string)
  })
  default = null
}

variable "data_server" {
  description = "A second server to make for the product's database, which only the product's server reaches: postgres, mysql or mongodb, the size of the machine and of its data disk in GB, and the product's settings for it, with placeholders such as {host}. Null makes none."
  type = object({
    engine  = string
    size    = string
    disk_gb = number
    env     = map(string)
  })
  default = null
}

variable "shared_data" {
  description = "The data server of another deployment that holds the product's database, as that one's output `shared_data` describes it. The product's settings for it are in extra_env. The server joins its network, and the application security group that it lets in. Null uses none."
  type = object({
    host   = string
    port   = number
    subnet = string
    group  = string
  })
  default = null
}

variable "git_token" {
  description = "With build_from_git: an access token that may read a private repository. It is stored on the server, readable by root only."
  type        = string
  default     = ""
  sensitive   = true
}

variable "extra_env" {
  description = "Extra DRAFTMESH_* settings for the server, as documented in docs/configuration.md of draftmesh_oss (for example the oidc sign-in settings)."
  type        = map(string)
  default     = {}
  sensitive   = true
}

variable "subscription_id" {
  description = "The id of the Azure subscription that everything goes into."
  type        = string
}

variable "region" {
  description = "The Azure region."
  type        = string
  default     = "eastus2"
}

variable "size" {
  description = "The size of the virtual machine. It must be an x86-64 size that takes premium disks and attaches them over SCSI or NVMe (B2als_v2, D2as_v5, ...). Building the image on the server (build_from_git) wants 2 GB of memory or more."
  type        = string
  default     = "Standard_B2als_v2"
}

variable "data_disk_gb" {
  description = "The size of the data disk, in GB. It holds the documents, the meta database and the certificates, and outlives the machine."
  type        = number
  default     = 20
}

variable "ssh_public_key" {
  description = "The SSH public key allowed to sign in as the `deployer` user (the contents of a .pub file). You need SSH once, to read the setup link."
  type        = string
}

variable "ssh_allowed_cidrs" {
  description = "The address ranges allowed to reach SSH, such as [\"203.0.113.7/32\"]. An empty list closes SSH."
  type        = list(string)
}

variable "web_allowed_cidrs" {
  description = "The address ranges allowed to reach the site on ports 80 and 443. The default is everyone. Behind a proxy such as Cloudflare's, its ranges close the direct way in; Caddy also needs them to get its certificate. HTTP/3 is open only while everyone may connect."
  type        = list(string)
  default     = ["0.0.0.0/0"]

  validation {
    condition     = length(var.web_allowed_cidrs) > 0 && alltrue([for c in var.web_allowed_cidrs : can(cidrhost(c, 0))])
    error_message = "web_allowed_cidrs must name at least one address range, such as [\"203.0.113.0/24\"]."
  }
}

variable "dns_zone_name" {
  description = "The name of a zone in Azure DNS to create the DNS record for var.domain in. Empty leaves DNS to you."
  type        = string
  default     = ""
}

variable "dns_zone_resource_group" {
  description = "The resource group that var.dns_zone_name is in."
  type        = string
  default     = ""
}
