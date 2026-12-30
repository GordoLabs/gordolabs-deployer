# GordoLabs Deployer

Puts a web app on a server of your own, without a command line. You answer a few questions in a window, see what it is
about to create and what that costs, and it does the rest: the server, the firewall, the DNS record, the certificate
and the sign-in. Later it updates the server, changes its settings, or deletes it.

It is free and open source, for one person with one server and for an organization with many.

| | |
|---|---|
| **Where it deploys** | DigitalOcean, AWS, Google Cloud, or a Linux server you already have |
| **DNS it can write** | Cloudflare, GoDaddy, Amazon Route 53, DigitalOcean, Hetzner, Porkbun |
| **What it deploys** | [DraftMesh](https://github.com/GordoLabs/draftmesh_oss), the products in its list, and [any web app you add](docs/products.md) |
| **How you run it** | An app for macOS, Windows and Linux, or a server that your administrators open in a browser |

## Start it

There is no installer to download yet, so start it from source. You need Node.js 24.11 or later and pnpm 10:

```sh
git clone https://github.com/GordoLabs/gordolabs-deployer.git
cd gordolabs-deployer
pnpm install
pnpm start
```

The first start downloads Electron. To run it as a server inside your own network, see
[Run the container](docs/guide.md#run-the-container-inside-your-network).

## Read more

- [The guide](docs/guide.md): every step on screen, where the records are kept, and the Deployer as a server.
- [Deploying your own product](docs/products.md): the one file your repository needs.
- [Contributing](CONTRIBUTING.md): how the code is laid out, tests, and building installers.
- [Security](SECURITY.md): how to report a vulnerability.

## License

[Apache License 2.0](LICENSE).
