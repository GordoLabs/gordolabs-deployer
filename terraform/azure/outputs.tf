output "public_ip" {
  description = "The server's address. Point an A record for var.domain at it (unless dns_zone_name did)."
  value       = azurerm_public_ip.this.ip_address
}

output "url" {
  description = "The address people open, once DNS points at public_ip."
  value       = module.bootstrap.url
}

output "ssh" {
  description = "Sign in to the server."
  value       = "ssh deployer@${azurerm_public_ip.this.ip_address}"
}

output "setup_link_command" {
  description = "Prints the one-time setup link from the server's log. Open the link to create the owner account."
  value       = "ssh deployer@${azurerm_public_ip.this.ip_address} ${module.bootstrap.setup_link_command}"
}

output "shared_data" {
  description = "Where the data server is and how another deployment gets in: that one's variable `shared_data`. Null without a data server."
  value = one([for m in azurerm_linux_virtual_machine.data_server : {
    host   = m.private_ip_address
    port   = module.data_server[0].port
    subnet = local.subnet_id
    group  = azurerm_application_security_group.data_clients[0].id
  }])
}

output "data_shares_key" {
  description = "What the passwords of the databases for other products are made from: see modules/data-server."
  value       = one(terraform_data.data_shares[*].output)
  sensitive   = true
}

output "install_script" {
  description = "What the server should run, for the Deployer to run on a server that stays. It holds the product's settings."
  value       = "${local.find_disk}${module.bootstrap.script}"
  sensitive   = true
}
