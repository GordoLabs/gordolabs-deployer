variable "engine" {
  description = "postgres, mysql or mongodb."
  type        = string

  validation {
    condition     = contains(["postgres", "mysql", "mongodb"], var.engine)
    error_message = "engine must be postgres, mysql or mongodb."
  }
}

variable "password" {
  description = "The password of the product's own user, `app`."
  type        = string
  sensitive   = true

  validation {
    condition     = can(regex("^[A-Za-z0-9]{32,}$", var.password))
    error_message = "password must be at least 32 letters and digits."
  }
}

variable "shares_key" {
  description = "What the passwords of the databases for other products are made from."
  type        = string
  sensitive   = true

  validation {
    condition     = can(regex("^[A-Za-z0-9]{32,}$", var.shares_key))
    error_message = "shares_key must be at least 32 letters and digits."
  }
}

variable "host" {
  description = "The private address of the machine, for the values that the product gets."
  type        = string
}

variable "data_device" {
  description = "The block device for the data disk. It is formatted only when it is empty."
  type        = string
}
