# DraftMesh on AWS: one EC2 instance in its own small VPC, a separate encrypted EBS data disk and
# an Elastic IP. Changing the image or a setting leaves the instance (terraform_data.install). When it is replaced, the data disk and the
# address stay.

data "aws_availability_zones" "available" {
  state = "available"
}

data "aws_ami" "ubuntu" {
  most_recent = true
  owners      = ["099720109477"] # Canonical

  filter {
    name   = "name"
    values = ["ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*"]
  }
}

locals {
  # The name in descriptions. A new description replaces some of the resources, so it never changes for DraftMesh.
  what = var.product == null ? "DraftMesh" : var.product.id

  az = var.shared_data == null ? data.aws_availability_zones.available.names[0] : var.shared_data.zone

  # Everyone may connect, not only the ranges of a proxy in front of the site.
  web_open = contains(var.web_allowed_cidrs, "0.0.0.0/0")

  # RDS takes no two dashes in a row.
  db_name = "${replace(var.name, "/-+/", "-")}-db"

  services = concat(
    [for db in aws_db_instance.this : {
      env = var.database.env
      values = {
        engine   = "postgres"
        host     = db.address
        port     = tostring(db.port)
        name     = db.db_name
        username = db.username
        password = local.db_password
        tls      = "true"
        sslmode  = "require"
        url      = "postgres://${db.username}:${local.db_password}@${db.address}:${db.port}/${db.db_name}"
      }
    }],
    [for key in aws_iam_access_key.files : {
      env = var.storage.env
      values = {
        endpoint        = "https://s3.${var.region}.amazonaws.com"
        region          = var.region
        bucket          = aws_s3_bucket.files[0].bucket
        accessKeyId     = key.id
        secretAccessKey = key.secret
        pathStyle       = "false"
      }
    }],
    [for key in aws_iam_access_key.tables : {
      env = var.dynamodb.env
      values = {
        endpoint        = "https://dynamodb.${var.region}.amazonaws.com"
        region          = var.region
        prefix          = local.table_prefix
        accessKeyId     = key.id
        secretAccessKey = key.secret
      }
    }],
    [for s in module.data_server : { env = var.data_server.env, values = s.values }],
  )
  # Names of tables are for the whole account in a region.
  table_prefix = "${var.name}-"

  vpc_id      = var.shared_data == null ? one(aws_vpc.this[*].id) : var.shared_data.vpc
  subnet_id   = var.shared_data == null ? one(aws_subnet.public[*].id) : var.shared_data.subnet
  db_password = one([for p in terraform_data.database_password : sensitive(p.output)])
}

# --- Network ---------------------------------------------------------------

# None of its own when the database is on the data server of another deployment: the server then joins that one's network.

resource "aws_vpc" "this" {
  count = var.shared_data == null ? 1 : 0

  cidr_block           = "10.42.0.0/16"
  enable_dns_hostnames = true
  tags                 = { Name = var.name }
}

resource "aws_internet_gateway" "this" {
  count = var.shared_data == null ? 1 : 0

  vpc_id = aws_vpc.this[0].id
  tags   = { Name = var.name }
}

resource "aws_subnet" "public" {
  count = var.shared_data == null ? 1 : 0

  vpc_id                  = aws_vpc.this[0].id
  cidr_block              = "10.42.0.0/24"
  availability_zone       = local.az
  map_public_ip_on_launch = true
  tags                    = { Name = var.name }
}

resource "aws_route_table" "public" {
  count = var.shared_data == null ? 1 : 0

  vpc_id = aws_vpc.this[0].id
  tags   = { Name = var.name }

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.this[0].id
  }
}

resource "aws_route_table_association" "public" {
  count = var.shared_data == null ? 1 : 0

  subnet_id      = aws_subnet.public[0].id
  route_table_id = aws_route_table.public[0].id
}

resource "aws_security_group" "this" {
  name_prefix = "${var.name}-"
  # Never change this text: AWS would replace the group, also of servers that run.
  description = "${local.what}: HTTP and HTTPS from anywhere, SSH from the allowed ranges"
  vpc_id      = local.vpc_id
  tags        = { Name = var.name }

  ingress {
    description = "HTTP (redirects to HTTPS, and the certificate challenge)"
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = var.web_allowed_cidrs
  }
  ingress {
    description = "HTTPS"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = var.web_allowed_cidrs
  }
  dynamic "ingress" {
    for_each = local.web_open ? [1] : []
    content {
      description = "HTTP/3"
      from_port   = 443
      to_port     = 443
      protocol    = "udp"
      cidr_blocks = ["0.0.0.0/0"]
    }
  }
  dynamic "ingress" {
    for_each = length(var.ssh_allowed_cidrs) > 0 ? [1] : []
    content {
      description = "SSH"
      from_port   = 22
      to_port     = 22
      protocol    = "tcp"
      cidr_blocks = var.ssh_allowed_cidrs
    }
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_eip" "this" {
  domain = "vpc"
  tags   = { Name = var.name }
}

# --- Data disk -------------------------------------------------------------

resource "aws_ebs_volume" "data" {
  availability_zone = local.az
  size              = var.data_disk_gb
  type              = "gp3"
  encrypted         = true
  # `terraform destroy` leaves a snapshot of the documents behind.
  final_snapshot = true
  tags           = { Name = "${var.name}-data" }
}

# --- Database (optional) ---------------------------------------------------

# Two zones, because RDS asks for them. No route leads from here to the internet.
resource "aws_subnet" "database" {
  count = var.database == null ? 0 : 2

  vpc_id            = local.vpc_id
  cidr_block        = "10.42.${10 + count.index}.0/24"
  availability_zone = data.aws_availability_zones.available.names[count.index]
  tags              = { Name = "${var.name}-database" }
}

resource "aws_db_subnet_group" "this" {
  count = var.database == null ? 0 : 1

  name       = local.db_name
  subnet_ids = aws_subnet.database[*].id
}

resource "aws_security_group" "database" {
  count = var.database == null ? 0 : 1

  name_prefix = "${var.name}-database-"
  description = "PostgreSQL, from the server only"
  vpc_id      = local.vpc_id
  tags        = { Name = "${var.name}-database" }

  ingress {
    description     = "PostgreSQL"
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [aws_security_group.this.id]
  }

  lifecycle {
    create_before_destroy = true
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

resource "aws_db_instance" "this" {
  count = var.database == null ? 0 : 1

  identifier             = local.db_name
  engine                 = "postgres"
  engine_version         = var.database.version
  instance_class         = var.database.size
  db_name                = "app"
  username               = "app"
  password               = local.db_password
  db_subnet_group_name   = aws_db_subnet_group.this[0].name
  vpc_security_group_ids = [aws_security_group.database[0].id]
  publicly_accessible    = false
  apply_immediately      = true

  # It grows by itself, up to the maximum.
  storage_type          = "gp3"
  storage_encrypted     = true
  allocated_storage     = 20
  max_allocated_storage = 200

  backup_retention_period = 7
  copy_tags_to_snapshot   = true
  # `terraform destroy` leaves a last snapshot behind. Its name must be new each time.
  skip_final_snapshot       = false
  final_snapshot_identifier = "${local.db_name}-final-${nonsensitive(substr(sha256(local.db_password), 0, 8))}"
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
  host        = aws_instance.data_server[0].private_ip
  data_device = "/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${replace(aws_ebs_volume.data_server[0].id, "-", "")}"
}

# The servers of other products that use the data server are in this group too. It opens nothing by itself.
resource "aws_security_group" "data_clients" {
  count = var.data_server == null ? 0 : 1

  name_prefix = "${var.name}-db-client-"
  description = "Servers that may connect to the database"
  vpc_id      = local.vpc_id
  tags        = { Name = "${var.name}-db-client" }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_security_group" "data_server" {
  count = var.data_server == null ? 0 : 1

  name_prefix = "${var.name}-db-"
  description = "The database, from the server of the product only"
  vpc_id      = local.vpc_id
  tags        = { Name = "${var.name}-db" }

  ingress {
    description     = "Database"
    from_port       = module.data_server[0].port
    to_port         = module.data_server[0].port
    protocol        = "tcp"
    security_groups = [aws_security_group.this.id, aws_security_group.data_clients[0].id]
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_ebs_volume" "data_server" {
  count = var.data_server == null ? 0 : 1

  availability_zone = local.az
  size              = var.data_server.disk_gb
  type              = "gp3"
  encrypted         = true
  # `terraform destroy` leaves a snapshot of the database behind.
  final_snapshot = true
  tags           = { Name = "${var.name}-db-data" }
}

# The address on the internet is for downloads: the security group lets nothing in from there.
resource "aws_instance" "data_server" {
  count = var.data_server == null ? 0 : 1

  ami                    = data.aws_ami.ubuntu.id
  instance_type          = var.data_server.size
  subnet_id              = local.subnet_id
  vpc_security_group_ids = [aws_security_group.data_server[0].id]
  tags                   = { Name = "${var.name}-db" }
  user_data              = module.data_server[0].script

  metadata_options {
    http_tokens = "required"
  }

  root_block_device {
    volume_type = "gp3"
    volume_size = 20
    encrypted   = true
  }

  # A newer script or Ubuntu image is for new servers. The database here keeps running, and updates itself.
  lifecycle {
    ignore_changes = [ami, user_data]
  }

  depends_on = [aws_route_table_association.public]
}

resource "aws_volume_attachment" "data_server" {
  count = var.data_server == null ? 0 : 1

  device_name                    = "/dev/sdf"
  volume_id                      = aws_ebs_volume.data_server[0].id
  instance_id                    = aws_instance.data_server[0].id
  stop_instance_before_detaching = true
}

# --- DynamoDB (optional) ---------------------------------------------------

resource "aws_dynamodb_table" "this" {
  for_each = { for t in try(var.dynamodb.tables, []) : t.name => t }

  name         = "${local.table_prefix}${each.key}"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = each.value.key.name
  range_key    = try(each.value.sort.name, null)

  # Only the attributes that some key uses, each once.
  dynamic "attribute" {
    for_each = { for a in concat([each.value.key], each.value.sort[*], flatten([for i in each.value.indexes : concat([i.key], i.sort[*])])) : a.name => a.type... }
    content {
      name = attribute.key
      type = attribute.value[0]
    }
  }
  dynamic "global_secondary_index" {
    for_each = { for i in each.value.indexes : i.name => i }
    content {
      name            = global_secondary_index.key
      projection_type = "ALL"
      dynamic "key_schema" {
        for_each = concat([global_secondary_index.value.key], global_secondary_index.value.sort[*])
        content {
          attribute_name = key_schema.value.name
          key_type       = key_schema.key == 0 ? "HASH" : "RANGE"
        }
      }
    }
  }
  dynamic "ttl" {
    for_each = each.value.expires[*]
    content {
      enabled        = true
      attribute_name = ttl.value
    }
  }

  # Any second of the last 35 days can be brought back, into a new table.
  point_in_time_recovery {
    enabled = true
  }
}

# The server's own key, for what is in these tables and nothing else.
resource "aws_iam_user" "tables" {
  count = var.dynamodb == null ? 0 : 1

  name = "${var.name}-tables-${var.region}"
}

resource "aws_iam_user_policy" "tables" {
  count = var.dynamodb == null ? 0 : 1

  name = "tables"
  user = aws_iam_user.tables[0].name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = [
        "dynamodb:BatchGetItem", "dynamodb:BatchWriteItem", "dynamodb:ConditionCheckItem", "dynamodb:DeleteItem", "dynamodb:DescribeTable",
        "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:Query", "dynamodb:Scan", "dynamodb:UpdateItem",
      ]
      Resource = flatten([for t in aws_dynamodb_table.this : [t.arn, "${t.arn}/index/*"]])
    }]
  })
}

resource "aws_iam_access_key" "tables" {
  count = var.dynamodb == null ? 0 : 1

  user = aws_iam_user.tables[0].name
}

# --- Files (optional) ------------------------------------------------------

resource "aws_s3_bucket" "files" {
  count = var.storage == null ? 0 : 1

  # AWS adds 26 characters, and takes 63 in all.
  bucket_prefix = "${trimsuffix(substr(var.name, 0, 30), "-")}-files-"
  # Deleting the deployment deletes the files too, as the Deployer says before.
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "files" {
  count = var.storage == null ? 0 : 1

  bucket                  = aws_s3_bucket.files[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# A product may have browsers send and fetch files themselves, with addresses it signs.
resource "aws_s3_bucket_cors_configuration" "files" {
  count = var.storage == null ? 0 : 1

  bucket = aws_s3_bucket.files[0].id
  cors_rule {
    allowed_origins = ["https://${var.domain}"]
    allowed_methods = ["GET", "HEAD", "PUT"]
    allowed_headers = ["*"]
    expose_headers  = ["ETag"]
  }
}

# The server's own key, for this bucket and nothing else.
resource "aws_iam_user" "files" {
  count = var.storage == null ? 0 : 1

  # Names in IAM are for all regions.
  name = "${var.name}-files-${var.region}"
}

resource "aws_iam_user_policy" "files" {
  count = var.storage == null ? 0 : 1

  name = "files"
  user = aws_iam_user.files[0].name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["s3:ListBucket", "s3:GetBucketLocation", "s3:ListBucketMultipartUploads"], Resource = aws_s3_bucket.files[0].arn },
      { Effect = "Allow", Action = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"], Resource = "${aws_s3_bucket.files[0].arn}/*" },
    ]
  })
}

resource "aws_iam_access_key" "files" {
  count = var.storage == null ? 0 : 1

  user = aws_iam_user.files[0].name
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
  wait_for       = one(concat([for m in aws_instance.data_server : "${m.private_ip}:${module.data_server[0].port}"], [for d in var.shared_data[*] : "${d.host}:${d.port}"]))
  # A Nitro instance shows an EBS volume as an NVMe disk named after the volume id.
  data_device = "/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${replace(aws_ebs_volume.data.id, "-", "")}"
}

resource "aws_key_pair" "this" {
  key_name_prefix = "${var.name}-"
  public_key      = var.ssh_public_key
}

resource "aws_instance" "this" {
  ami                    = data.aws_ami.ubuntu.id
  instance_type          = var.instance_type
  subnet_id              = local.subnet_id
  vpc_security_group_ids = concat([aws_security_group.this.id], var.shared_data[*].group)
  key_name               = aws_key_pair.this.key_name
  tags                   = { Name = var.name }

  # cloud-init runs it once per instance, so a changed script is for new ones. terraform_data.install brings it to this one.
  user_data                   = module.bootstrap.script
  user_data_replace_on_change = true

  metadata_options {
    http_tokens = "required"
  }

  root_block_device {
    volume_type = "gp3"
    volume_size = 20
    encrypted   = true
  }

  lifecycle {
    # Neither a newer Ubuntu image nor a newer script replaces a running server.
    ignore_changes = [ami, user_data]
  }

  depends_on = [aws_route_table_association.public]
}

# What the server should run. When this changes and the server stays, the Deployer runs the script on it: see docs/guide.md, "What an update does".
resource "terraform_data" "install" {
  input = sha256(module.bootstrap.script)
}

resource "aws_volume_attachment" "data" {
  device_name = "/dev/sdf"
  volume_id   = aws_ebs_volume.data.id
  instance_id = aws_instance.this.id
  # Detaching a mounted disk from a running instance hangs; stop the old instance first.
  stop_instance_before_detaching = true
}

resource "aws_eip_association" "this" {
  allocation_id = aws_eip.this.id
  instance_id   = aws_instance.this.id
}

# --- DNS (optional) --------------------------------------------------------

resource "aws_route53_record" "this" {
  count = var.route53_zone_id == "" ? 0 : 1

  zone_id = var.route53_zone_id
  name    = var.domain
  type    = "A"
  ttl     = 300
  records = [aws_eip.this.public_ip]
}
