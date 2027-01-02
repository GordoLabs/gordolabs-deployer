terraform {
  required_version = ">= 1.5"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = ">= 5.0"
    }
  }
}

# Credentials come from the azurerm provider's usual sources (ARM_CLIENT_ID, ARM_CLIENT_SECRET and
# ARM_TENANT_ID, `az login`, ...).
provider "azurerm" {
  subscription_id = var.subscription_id

  # A subscription starts with most services turned off. Only the ones used here are turned on.
  resource_provider_registrations = "none"
  resource_providers_to_register  = concat(["Microsoft.Compute", "Microsoft.Network"], var.database == null ? [] : ["Microsoft.DBforPostgreSQL"])

  features {}
}
