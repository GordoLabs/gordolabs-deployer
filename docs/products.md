# Deploying other products with the GordoLabs Deployer

The Deployer can set up any web app that runs in containers on one server. It creates the server in
[one of the clouds it knows](guide.md), or uses a Linux server you have, and takes care of the certificate, updates and
deletion. The product's repository says the rest in one file, `deployer.json`.

The Deployer comes with a list of products. Choose one under **Products** and set it up. To add one that is not in the list,
choose **Products**, then **Add a product**, and enter its repository, on GitHub or Forgejo, and the branch.

To put a product in the list for everybody, add its `id`, `name`, `summary`, `repository` and `branch` to
[`catalog.json`](../src/products/catalog.json). The repository has to be public and its branch has to hold a working
`deployer.json` with the same `id`, which the Deployer reads when somebody chooses the product.

**Only add software you trust.** Its developers decide what runs on the servers you set up for it, with full control over
those servers. Every update runs what the branch holds then.

## What the repository needs

1. `deployer.json` in its root, on the branch that people deploy.
2. A Docker Compose file that runs the product on a server.

```json
{
  "format": 1,
  "id": "tracker",
  "name": "Example Tracker",
  "summary": "Keeps a list of what is broken.",
  "data": "Your issues",
  "exampleDomain": "issues.example.com",
  "health": "/healthz",
  "install": {
    "compose": "deploy/compose.server.yaml",
    "service": "api",
    "port": 8080,
    "generate": ["DB_PASSWORD"]
  },
  "questions": [
    { "id": "email", "env": "OWNER_EMAIL", "label": "Your email address", "type": "email" },
    { "id": "password", "env": "OWNER_PASSWORD", "label": "Your password", "type": "password", "minLength": 12 }
  ]
}
```

A field the Deployer does not know is refused, so a spelling mistake shows when you add the product.

| Field | Meaning |
|---|---|
| `format` | `1`. |
| `id` | Small letters, digits and dashes, 30 at most. It names the folders on the server, so it can never change. |
| `name`, `summary` | What people see. |
| `data` | What the server holds, such as `Your issues`. `Your data` when left out. |
| `exampleDomain` | An example of its address. |
| `memoryGb` | The smallest server that can build and run it: 2 to 64. 4 when left out. |
| `health` | A path that answers with status 200 while the product works. |
| `install.compose` | The Compose file. |
| `install.service`, `install.port` | The service that answers web requests, and its port inside the container. |
| `install.prepare` | A bash script in the repository, run as root in its folder before every build. |
| `install.generate` | Secrets to make up on the server, such as a database password. |
| `env` | Fixed settings, by name. `{domain}`, `{repository}` and `{branch}` are filled in. |
| `questions` | What to ask during setup: see below. |
| `email` | How the product sends email: see below. |
| `database`, `storage` | How the product uses a database or file storage that is not on its server: see below. |
| `signIn` | Single sign-on the product supports: see below. |
| `ownerLink` | For a product that prints a one-time link for its first owner: `path` of the link, `signIn` (where it leads once there is an owner) and `started`, the text it prints after the link. |

### The Compose file

The Deployer puts Caddy in front, which gets the certificate and passes requests on. So the file:

- publishes no ports, and has no service called `caddy`. The service in `install.service` stays on the default network.
- keeps everything that must last under `${DEPLOYER_DATA_DIR}`, which is on the data disk. The Deployer can replace a cloud server;
  only that disk stays. Named volumes are lost.
- takes its values from these variables: `DEPLOYER_DOMAIN`, `DEPLOYER_DATA_DIR`, the answers, `env`, and the generated secrets.
  A service gets only what its `environment` names, such as `DB_PASSWORD: ${DB_PASSWORD:?}`.
- can run jobs first, such as migrations, with `depends_on` and `condition: service_completed_successfully`. They run again on
  every update and settings change, so they must be safe to repeat.
- starts quickly. An update builds or downloads the new version first, then stops the old containers and starts the new ones. Caddy holds requests for up to a minute meanwhile.
  Jobs that run before the product count towards that.
- stays the same between updates where the product does. Docker starts only containers anew whose image or settings changed, so a database beside the product keeps running.

Paths in the file are relative to the file, as usual. Requests carry the visitor's address in `X-Forwarded-For`.

### Questions

`type` is `text`, `email` or `password`. `hint`, `minLength` and `optional` may be left out. Answers reach the Compose file
under the name in `env`. A `password` is never shown again; the Deployer keeps it encrypted, and like every setting it is in
the record of the deployment, so ask only for what the product can't make up itself. Use `generate` for the others: generated
secrets never leave the server.

When a new version asks something new, the Deployer asks it before the update.

### Single sign-on

Without `signIn`, the Deployer leaves signing in to the product. A product that supports OpenID Connect can say so, and the
Deployer then offers the choice and asks for the details:

```json
"signIn": {
  "builtin": true,
  "oidc": {
    "redirect": "/auth/callback",
    "env": { "OIDC_ISSUER": "{issuer}", "OIDC_CLIENT_ID": "{clientId}", "OIDC_CLIENT_SECRET": "{clientSecret}" }
  }
}
```

`builtin` is the product's own way. A setting whose value is empty is left out.

### Email

A product that sends email through an SMTP server can say so. The Deployer then offers Amazon SES and other mail services, and
asks for the details:

```json
"email": {
  "purpose": "Tracker tells people when an issue is assigned to them.",
  "required": true,
  "env": {
    "SMTP_HOST": "{host}", "SMTP_PORT": "{port}", "SMTP_SECURITY": "{security}",
    "SMTP_USERNAME": "{username}", "SMTP_PASSWORD": "{password}", "EMAIL_FROM": "{from}"
  }
}
```

`{security}` is `starttls` or `tls`. `{from}` is an address, or a name with one: `Docs <docs@example.com>`. A setting whose value
is empty is left out, and without a mail service all of them are. Such a product can't have a question with the id `emailPassword`.

`purpose` says what the product sends, on the page that asks. With `required`, nobody can deploy the product without a mail service;
use it only when the product does not work without email. Both may be left out. When a new version starts to require email, the Deployer
asks for it before the update.

### A database and file storage elsewhere

A product normally runs its own database in its Compose file and keeps files under `${DEPLOYER_DATA_DIR}`. One that can also use
a database or S3 storage somewhere else can say so. The Deployer then lets people choose: on the server, one that it makes in
their cloud account, or one they have.

```json
"database": {
  "engines": ["postgres", "mysql"],
  "compose": "deploy/compose.database.yaml",
  "env": {
    "DB_TYPE": "{engine}", "DB_HOST": "{host}", "DB_PORT": "{port}", "DB_NAME": "{name}",
    "DB_USER": "{username}", "DB_PASSWD": "{password}", "DB_SSL_MODE": "{sslmode}"
  }
},
"storage": {
  "purpose": "Attachments and avatars.",
  "env": {
    "S3_ENDPOINT": "{endpoint}", "S3_REGION": "{region}", "S3_BUCKET": "{bucket}",
    "S3_ACCESS_KEY_ID": "{accessKeyId}", "S3_SECRET_ACCESS_KEY": "{secretAccessKey}", "S3_PATH_STYLE": "{pathStyle}"
  }
}
```

**The settings in `env` are only there when somebody chose another place.** Without them the product uses its own, so give each one a
default in the Compose file, such as `DB_HOST: ${DB_HOST:-db}`. A name can't also be in `install.generate`.

| Field | Meaning |
|---|---|
| `database.engines` | What it works with: `postgres`, `mysql` or `mongodb`. The first one is preselected. On a data server, the Deployer runs PostgreSQL 17, MySQL 8.4 or MongoDB 8.0. A managed database is always PostgreSQL 17. |
| `database.compose` | A second Compose file, which Docker merges with the first when the database is elsewhere. Use it to take the product's own database away. May be left out. |
| `database.dynamodb` | For a product that works with Amazon DynamoDB: the tables to make, and the settings for them. See below. Without other databases, leave `engines` and `database.env` out. |
| `storage.purpose` | Which files these are, on the page that asks. May be left out. |

In `database.env`: `{engine}`, `{host}`, `{port}`, `{name}`, `{username}`, `{password}`, `{tls}` (`true` or `false`), `{sslmode}`
(`require` or `disable`; a MongoDB data server has no TLS, and is reached over the private network) and `{url}`, such as `postgres://user:password@host:5432/name`. The URL has no options, so add what the product needs:
`{url}?sslmode={sslmode}`. What a library makes of `require` differs: some then also check the certificate, which fails at DigitalOcean and
Amazon RDS, whose certificates come from an authority of their own.

In `storage.env`: `{endpoint}`, such as `https://s3.example.com`, `{region}`, `{bucket}`, `{accessKeyId}`, `{secretAccessKey}` and `{pathStyle}`:
`true` when the bucket belongs in the path of the address, and `false` at Amazon S3, where it belongs in the host name.

**Amazon DynamoDB** is offered for a server at AWS. The Deployer makes the tables, so the product must not:

```json
"database": {
  "compose": "deploy/compose.database.yaml",
  "dynamodb": {
    "tables": [
      {
        "name": "items",
        "key": { "name": "pk", "type": "S" }, "sort": { "name": "sk", "type": "N" },
        "indexes": [{ "name": "by-owner", "key": { "name": "owner", "type": "S" } }],
        "expires": "ttl"
      }
    ],
    "env": {
      "DYNAMODB_TABLE_PREFIX": "{prefix}", "AWS_REGION": "{region}",
      "AWS_ACCESS_KEY_ID": "{accessKeyId}", "AWS_SECRET_ACCESS_KEY": "{secretAccessKey}"
    }
  }
}
```

- A `type` is `S` (text), `N` (number) or `B` (binary). `sort`, `indexes` and `expires` may be left out. `expires` names the attribute with the time
  after which DynamoDB deletes an item.
- The name of a table starts with `{prefix}`, such as `crm-items`, because names count for the whole account. There is also `{endpoint}`.
- The key may read, write and describe these tables, also in transactions. It can't make or change tables, and can't read streams.
- A later version may add tables and indexes. It may not drop a table or change its keys: the Deployer stops such an update, because the data would be lost.

The second Compose file changes the first. `!reset` needs no other setting on the server:

```yaml
services:
  api:
    depends_on: !reset {}
  db: !reset null
```

A later version of the product may not drop `database` or `storage` again: the Deployer refuses such an update where somebody uses it.

People can [move the data](guide.md#moving-the-data-to-another-place) of a product that runs. From one place outside the server to another, that works as long as it is the same kind of database. For the server itself, the Deployer has to
know where things are:

```json
"database": {
  "engines": ["postgres"],
  "own": { "service": "db", "folder": "postgres" }
},
"storage": {
  "folders": { "attachments": "data/attachments", "lfs": "git/lfs" }
}
```

| | |
|---|---|
| `database.own` | The product's own database, which has to run the official `postgres` image or one that works the same: with `pg_dump`, and with `POSTGRES_USER`, `POSTGRES_PASSWORD` and `POSTGRES_DB` in its environment. `service` is its name in the Compose file, and `folder` is where its data is below `${DEPLOYER_DATA_DIR}`. `engines` has to include `postgres`. |
| `storage.folders` | For each folder at the top of the bucket, where the same files are on the server, below `${DEPLOYER_DATA_DIR}`. Name all of them: the Deployer does not bring files back when it finds one that is not here. |
| `storage.stay` | `true` for a product that remembers for each file where it is. What is on the server then stays there and goes on working, and only new files go to the bucket. They can't come back to the server. Not together with `folders`. |

Without them, the Deployer says that it can't move what is on the server. It brings a database back with `pg_restore`, as the user of the product and without the
owners and rights from before. Files that come back get the owner of the folder they go into.

Questions with the ids `databasePassword` and `storageSecret` are taken
for a product with these fields. Deployers from before these fields existed, `own`, `folders` and `stay` included, refuse the whole file, so people have to update theirs first.

## Backups

The Deployer can [back up a product](guide.md#back-up-a-deployment-delete-it-and-bring-it-back) and bring it back on a new server. It stops the product, copies `/var/lib/deployer/<id>`, and adds a dump of the
database and the files of the bucket if it made those. For this to work:

- **Keep everything under `${DEPLOYER_DATA_DIR}`.** What is in a Docker volume of its own is not in the backup, and is lost when the server is deleted.
- **DynamoDB is left out.** A deployment that keeps its data in DynamoDB can't be backed up this way, because the Deployer can't copy the tables.
- **Stop cleanly.** The containers get two minutes to write what they still have in memory.
- **Accept data that is already there.** The new server starts the product once, empty. Then its data and secrets are replaced with the ones from the backup, and the product starts again.
- **Pass the settings of a database or storage on as they are.** The Deployer reads `database.env` and `storage.env` back on the server to reach them. It needs `{host}`, `{port}`, `{name}`, `{username}` and `{password}`, or `{url}`, and `{bucket}`, `{accessKeyId}` and `{secretAccessKey}`.

## On the server

| Path | What it holds |
|---|---|
| `/opt/deployer/<id>` | The installation, with the repository in `source`. An update replaces it. |
| `/var/lib/deployer/<id>` | The data, the generated secrets (`secrets.env`) and the certificates. Back this up. |

## Limits

- One product on a server: each one needs ports 80 and 443.
- The product is built from its repository on the server. Compose services can also use ready-made images.
- Repositories on github.com, GitHub Enterprise and Forgejo only, of either kind: SHA-1 or SHA-256.
- Every administrator of a [Deployer server](guide.md#deploy-the-deployer-as-a-server) can add products and deploy them.
