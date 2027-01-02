# Security policy

Email **scott@gordolabs.com** with "security" in the subject line. Do not open a public issue, pull request or
discussion for a vulnerability.

Please include:

- the commit you are running, and whether it is the app or the server;
- where it deploys to, with every key, token and password left out;
- the steps to reproduce, and what you expected to happen instead.

We aim to acknowledge reports within 5 working days, and will tell you when a fix is released. There is no bug bounty.
Fixes land on `main`.

## How it is meant to behave

A way around any of these is in scope.

- The window never gets a secret back, never names a file path and never sends a command.
- Remembered credentials are encrypted. The SSH keys and the Terraform state in the data folder are not: see
  [Protect it](docs/guide.md#protect-it).
- The server edition never runs without sign-in, and checks who asks, from where and with which arguments on every call.
- With a password, nothing opens before a code from an authenticator or a recovery code. Each works once.
- AI tools reach the server edition only after an owner has turned them on and a signed-in administrator has approved the tool. One that may only look changes
  nothing. None can deploy: that takes a click of a signed-in administrator on the page with the plan. None can delete a server, change who gets in, or get a password, a cloud key or a setup link.
- A CI server's key can only ask for an update of one deployment. The Deployer reads from the code host what is new and whether its checks passed. It deploys
  by itself only where the label is Dev or Staging and was so when an owner made the key, and only what changes nothing but the product's own server.
- The link that creates the owner account is printed only in the server's own output, and works once. So does the one that
  `DRAFTMESH_DEPLOYER_RESET_SIGN_IN` asks for.

A product you add runs its developers' code on the servers you set up for it. That is by design, and not a vulnerability
in the Deployer.
