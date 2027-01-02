output "script" {
  description = "Installs and starts the database. It tries again until it has worked, because cloud-init runs it only once."
  sensitive   = true
  value = join("\n", concat(
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "umask 077",
      "install -d -m 0700 ${local.install_dir}",
    ],
    [for name, content in local.files : "echo '${base64encode(content)}' | base64 -d > ${local.install_dir}/${name}"],
    ["until bash ${local.install_dir}/bootstrap.sh; do sleep 30; done", ""],
  ))
}

output "port" {
  value = local.engine.port
}

output "values" {
  description = "What the product needs to connect, under the same names as for a managed database."
  sensitive   = true
  value = {
    engine   = var.engine
    host     = var.host
    port     = tostring(local.engine.port)
    name     = "app"
    username = "app"
    password = var.password
    tls      = tostring(local.engine.tls)
    sslmode  = local.engine.tls ? "require" : "disable"
    url      = "${local.engine.scheme}://app:${var.password}@${var.host}:${local.engine.port}/app"
  }
}
