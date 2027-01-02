# The GordoLabs Deployer guide

GordoLabs Deployer puts a web app on a server of your own. There are two ways to use it:
[the desktop app](#deploy-with-the-desktop-app), for one person on one computer, and
[a server](#deploy-the-deployer-as-a-server) that administrators open in a browser.

It comes with a list of products, and you can [add any web app](products.md) that runs in containers.

## What you get

One Linux machine running your product, and Caddy, which gets a TLS certificate for your domain by itself. What the
product keeps is on a separate data disk: at `/var/lib/deployer/<id>`, or at `/var/lib/draftmesh` for DraftMesh and
for a [Deployer server](#deploy-the-deployer-as-a-server).

Each product runs on one server, not a cluster. To handle more load, use a bigger machine.

## Deploy with the desktop app

GordoLabs Deployer is an app for macOS, Windows and Linux that sets up one server for you. It asks for
the settings in a window, shows what it is about to create, creates it, and stays with you until the site
answers. You never type a command into a server or install Terraform: the app fetches its own copy.

> **There is no installer to download yet.** Signed installers are not published. Until they are, someone
> with the source has to start the app or build it (see [Run it from source](#run-it-from-source)). Once it
> is open, nothing in it needs a command line.

It can set up:

| Where | What you need |
|---|---|
| DigitalOcean | An account, and an API token the app asks for |
| AWS | An account, and an access key or a profile already on this computer |
| Microsoft Azure | A subscription, and an app registration with a client secret and the role Contributor in the subscription. The app shows how to make it. The role goes to the app registration itself, so there is no user to create |
| Google Cloud | A project with billing on, and a service account: with a key file, or [without one](#google-cloud-without-a-key-file) |
| A Linux server you have | Its address, and a user name with a password or key file. The user must be root, or able to use `sudo` without a password. The server needs systemd (as Ubuntu and Debian have), 2 GB of memory (4 GB for some products), and ports 80 and 443 free and open to the internet |

You also need a **domain name** you can add a DNS record to. A cloud server costs money from the moment it
is created until you delete it. The app shows a monthly price when the provider gives one.

### The steps on screen

Before the steps, the app asks [how you will use the product](#getting-a-suggestion), and suggests a setup that fits. You can skip that.

1. **Where.** Pick one of the five. Here you can also choose
   [another repository or branch](#another-repository-or-branch-for-one-server), such as your own fork, and say what the server is for; see
   [Dev, staging and production](#dev-staging-and-production).
2. **Connect.** Paste the token or key, or pick the file. The app checks it with the provider. For a server
   you have, it shows the server's fingerprint, asks you to confirm it, and then installs a key of its own so
   that it does not need your password again.
3. **Address.** The name people will open, such as `docs.example.com`. When the domain's DNS is in the same
   cloud account, the app can add the record itself. It can also do that at Cloudflare, GoDaddy, Amazon
   Route 53, DigitalOcean, Hetzner or Porkbun, wherever the server is; see
   [Letting the app write the DNS record](#letting-the-app-write-the-dns-record).
4. **Server.** Region, size and disk. A server you already have skips this step. The app builds the
   product on the server, which needs at least 2 GB of memory, and more for some products. It preselects what suits your
   answers, or 4 GB if you skipped the questions: choose less then to save money on a test server or for a small team.
5. **Data.** Only for a product that leaves the choice: where its database and its files are. See
   [Keeping the data somewhere else](#keeping-the-data-somewhere-else).
6. **Sign-in.** What the product offers: email and password, your own identity provider (OpenID Connect), or
   [WorkOS](https://workos.com/docs/authkit/users-organizations). For WorkOS, the app adds the server's redirect addresses to your WorkOS
   environment when you deploy. It never removes one, also not when you change the address or delete the server.
   Here you also choose how the server sends email; see [Sending email](#sending-email).
7. **Review.** What will be created, changed or removed. No server has been created or changed up to here,
   and none is until you agree.
8. **Deploy.** The app creates the server.
9. **Finish.** If DNS is yours to set, the app shows the address to put in the A record. Then it waits for the
   installation and the certificate, which takes several minutes, and opens the page where you create the
   owner account.

Where a choice or a detail needs explaining, a question such as **Which one should I choose?** or **Which token do I need?** is next to it.
Open it to see the answer in place.

You can look at other pages while the app deploys, finishes or deletes. **Deployment in progress** (or **Deletion in progress**) then stays at the
left on every page: choose it to go back to the status page. If the work ends while you are elsewhere, it says so there until you have looked.

While the app checks the plan, deploys, finishes or deletes, each step has a **Show logs** button. It opens the step's
messages right below it, as they come in, and works on finished and failed steps too. Passwords, tokens, keys and setup links are
taken out first. Each step keeps its newest 200 lines, and only while the app is open: the logs are not saved.

Later, the same window can change the settings, open or close SSH on a cloud server, update the server to the
newest version in [the repository you chose](#choosing-where-a-product-comes-from), [switch it to another repository or branch](#another-repository-or-branch-for-one-server), [turn it off](#turn-off-a-deployment) to save money, [back it up](#back-up-a-deployment-delete-it-and-bring-it-back), or delete it. Deleting removes the product's data too, so the app asks you to type the domain
first. AWS keeps a last snapshot of the data disk, with that data in it, and charges for it until you
delete it in the AWS console. A database and a bucket that the app made in your cloud account are deleted as well, and AWS keeps a last
snapshot of the database too. A database or storage of your own stays as it is. On a server you already have, the app stops the product and leaves its data where it is.

### What an update does

An update, and most changes of settings, leave the server where it is:

1. The app signs in to the server and sends it the change. If remote access is closed, the app opens it for this computer first and closes it again at the end.
2. The server downloads or builds the new version while the old one keeps running. If that fails, the old one simply goes on.
3. The new version takes the place of the old one. The web server in front holds the requests that arrive meanwhile, for up to a minute, so people wait for some seconds instead of seeing an error.

- **Some things do break off** at that moment: uploads, downloads and live connections, such as an open chat. Most pages connect again by themselves.
- **It can take longer** when a new version has to convert its data first. Whoever waits for more than a minute then sees an error until it is done.
- **If the new version does not start,** the site is down, and the app says so. It does not go back by itself, because the new version may have converted the data already, and the old one could then not
  read it. Read the log, then try again or update to a repaired version.
- **Another size** means a restart of the server, and the site is down for a few minutes.
- **A new server is made** when you move the data to another place, or ask for one with **Plan a new server** in the plan. The data
  disk and the address stay, and the site is down for a few minutes. Do that when the app can't reach the server, when something on it is broken, and now and then to get a fresh operating system.
- **A server from an older version of the app** gets this with its next update. At Google Cloud, that one update still makes a new server. Elsewhere, people may see an error for a few seconds that one time.

### Getting a suggestion

After you choose a product, the app asks five questions: how many people will use it, whether AI agents or other programs will too, how bad it would be
to lose a day of work, what you will keep in it, and what you already have that it could run on. The first page of the setup then shows what
suits you, with a reason for each part, and the steps start with those choices. You can change every one of them, or choose **Skip the questions**.

| Your answer | What the app suggests |
|---|---|
| Just you, or up to 10 people | The smallest server the product runs on |
| 11 to 50 people | 4 GB of memory and 2 processors |
| 51 to 200 people | 8 GB and 4 processors, and your organization's own sign-in. The database and the files outside the server, where the app can make that |
| 201 to 500 people | 16 GB and 4 processors that are not shared, a bigger database, and otherwise the same. A data server of its own where there is no managed database |
| More than 500 people | 32 GB and 8 processors that are not shared, and a bigger database again. This is meant for up to about 2,000 people |
| Agents now and then | At least 4 GB |
| Many agents, or around the clock | At least 8 GB, and a processor that is not shared |
| Losing a day of work would really hurt | A copy of the data every day. For more than one person, a managed database where the app can make one |
| You are trying it out | The smallest server that will do, 4 GB at most, with everything on it |
| Many large files | A bigger disk, or a bucket at AWS |
| You have an AWS, Azure or Google Cloud account, or a server | That place. Otherwise DigitalOcean, which has the fewest steps |

- **These are starting points, not promises.** They follow what the makers of such products and the clouds recommend. How much a server can take depends
  on the product and on what people do with it. If it gets slow, choose a bigger size later.
- **Products differ a lot.** For 500 people, the makers of one product ask for 2 GB of memory and those of another for more than 8 GB. The
  suggestions go by the heavier ones, so a light product may do well with less.
- **Count the people you expect within a year,** not only those who start.
- **Each product runs on one server.** Well above 2,000 people, such products usually need several that share the work, which the app doesn't set up.
- **A new AWS account often allows only 5 processors at once.** For more than 500 people, ask for more in the AWS console first, under Service Quotas.
- **A new Azure subscription also allows few processors,** and none of some kinds. The app checks this before it creates anything. Ask for more in the Azure portal, under Quotas.
- **Not every Azure subscription can use every region,** above all a new one. The app lists only the sizes that yours may use in the region, and names regions that work when there are none. A free trial can often use none at all: then upgrade it to pay-as-you-go in the Azure portal.
- **The disk can't change later,** so look at that twice. The place of the data can, but [the product is offline while it moves](#moving-the-data-to-another-place).
- **The price** is next to each size where the provider gives one, and in the plan before you deploy.
- **The answers stay in the Deployer.** It fills them in when you set up the next product, which is handy for a set of tools with the same use.
- A [Deployer server](#deploy-the-deployer-as-a-server) is for a few administrators, so the app doesn't ask about it.

### Sending email

Some products send email, such as a link for people who forgot their password. Setup then has an **Email** part, which says what
the product sends. Choose:

- **Amazon SES** to send through an AWS account, wherever the server is. The app asks for the region, SMTP credentials and the
  address to send from. Amazon has the steps for credentials made with
  [an IAM user](https://docs.aws.amazon.com/ses/latest/dg/smtp-credentials.html) and with
  [Mail Manager](https://docs.aws.amazon.com/ses/latest/dg/smtp-credentials-mail-manager.html).
  Both kinds of SMTP credentials work. For the Mail Manager kind, whose user name starts with `inp-`, the app also asks for the SMTP
  endpoint that AWS shows next to it. That kind needs port 587, which DigitalOcean blocks: for a server there, create the credentials
  with an IAM user. AWS access keys don't work here: they are for Amazon's own interface, and the server sends over SMTP.
  **Which credentials do I need?** in the app says which kind suits your server and where to create it.
- **Another mail service** for any other SMTP server. DigitalOcean blocks the ports 25, 465 and 587, so a server there needs a
  service that takes another one, often 2525. For Amazon SES with an IAM user's credentials the app uses 2587.

If the product does not work without email, the app asks for a mail service before it deploys.

To add email to a server that runs, update it first, then change its settings. The app does not test the details: do
something in the product that sends an email, such as asking for a password link, to see whether it arrives. If none comes, the server's log says why.

### Keeping the data somewhere else

A product keeps its data on its own server, unless you choose something else. That is enough for most teams. Some products can also
use a database, or storage for files, that is somewhere else. Setup then has a **Data** step with these choices:

| | Database | Files |
|---|---|---|
| **On the server** | The product's own, on the data disk | On the data disk |
| **On a data server of its own, at any of the clouds** | PostgreSQL, MySQL or MongoDB, as far as the product knows it, on a second server | Not offered |
| **On the data server of another product** | A database of its own there, next to the one of that product | Not offered |
| **Made by the app, at DigitalOcean** | DigitalOcean Managed PostgreSQL | Not offered |
| **Made by the app, at AWS** | Amazon RDS for PostgreSQL | A private Amazon S3 bucket |
| **Made by the app, at Azure** | Azure Database for PostgreSQL | Not offered: Azure's storage has no S3 interface. Files stay on the data disk, or go to storage of your own |
| **Made by the app, at Google Cloud** | Google Cloud SQL for PostgreSQL | A private Google Cloud Storage bucket |
| **Amazon DynamoDB, for a server at AWS** | Tables that the app makes, for products that work with them. None in the list does yet | Not offered |
| **Your own, wherever the server is** | PostgreSQL, MySQL or MongoDB, as far as the product knows it | Anything with the S3 interface, such as Amazon S3, DigitalOcean Spaces or Garage |

- **You can change your mind later.** The app [moves the data](#moving-the-data-to-another-place), and the product is offline meanwhile. Passwords,
  sizes and the address of a database of your own can change without that.
- **What the app makes costs extra** every month. The price in the plan is for the server only.
- **A data server is yours to run.** It is a second server that holds the database of the product, and no site. You choose its size and disk. Security
  updates of the database install themselves in the night to Sunday, which stops it for a few seconds. Back up its disk as well as the one of the
  product: the app makes no backups by itself. The app can change its size later, but not its disk or the kind of database.
- **Several products can share a data server.** Give the first product a data server of its own. Products that you set up after it can choose it
  in their **Data** step, if they are in the same account and region and work with the same kind of database. Each gets its own database and
  password, and can't read the others. They share the memory, the disk and the quiet minutes of an update, so choose a size with room. One data
  server takes 15 more products. It belongs to the first one, which can't be deleted while others use it. When you delete one of the others, its
  database stays on the data server, and no other product gets to use it. At AWS and Azure, a product that shares a data server also joins its network.
- **Only the server gets in.** The database takes connections from the server alone, and from those of the products that share it, over the private network, and the key for the bucket opens
  nothing else. At Google Cloud, the other servers in the project's default network can also reach a managed database, but need its password. The app makes up the passwords. They are in its records and on the server.
- **Backups.** DigitalOcean, Amazon RDS, Azure and Google Cloud back their databases up every day and keep that for 7 days. Nobody makes copies of a bucket, but Google keeps a deleted file for 7 days unless your organization has changed that. The
  deployment's page in the [documentation](#documentation-for-your-team) says where each part is and how to back it up.
- **DynamoDB has no size to choose.** You pay for each read and write, for what is stored and for its backups. AWS can bring back any second of
  the last 35 days, into a new table. Deleting the deployment deletes the tables.
- **AWS needs more permissions** for these than for the server alone. Attach `AmazonRDSFullAccess` for the database, `AmazonDynamoDBFullAccess` and `IAMFullAccess` for DynamoDB, and `AmazonS3FullAccess`
  and `IAMFullAccess` for the bucket, to the user the app connects with. The free plan of an AWS account does not allow a database with these backups.
- **Google Cloud needs more for these, too.** The **Data** step has buttons that turn on the services in your project. Give the service account the roles Cloud SQL Admin and Compute
  Network Admin for the database, and Storage Admin, Storage HMAC Key Admin and Service Account Admin for the bucket. The app checks most of this before it creates anything. The database comes
  with a private address in your network, which is a small item of its own on the bill. Some organizations block the kind of key that the bucket needs (HMAC keys): then keep the files on the server.
- **Google keeps its name for itself.** With a bucket, the name of the deployment can't contain `google`.
- **Azure keeps some words for itself.** With a managed database, the name of the deployment can't contain words such as `microsoft`, `windows` or `azure`.
- **A database of your own** has to let the server in. Create an empty database, and a user that may create tables in it. The server's address is
  only known once it exists, so the first installation may fail until you let it in: then choose **Try again**. A server at DigitalOcean connects from
  another address than its fixed one. Use the private network there.

### Moving the data to another place

To move the database or the files of a product that runs, choose **Change settings**, edit the **Data** step and choose another place. The plan
then says what moves. After you deploy it, the app:

1. tries a database or a bucket of your own: the server has to reach it, the app needs the rights, and it has to be empty,
2. stops the product, copies all of its data to the app and checks the copy,
3. changes the server, and makes or deletes what the plan says,
4. puts the data in its new place and starts the product again.

If something fails in the first two steps, nothing has changed, and the product starts again where it was. After that, the app keeps the copy
and **Try again** goes on from it. You can also go back to the old place.

| | Can it move? |
|---|---|
| **PostgreSQL to PostgreSQL** | Yes, between the server, a data server, one that the app makes at your provider, and one of your own |
| **MySQL or MongoDB to the same kind** | Yes, between a data server and one of your own |
| **Into another kind of database** | No, such as from PostgreSQL to MySQL. Products store different things in each, and only their makers can say how to turn one into the other |
| **Into or out of Amazon DynamoDB** | No |
| **Files from the server to a bucket, and back** | If the product says where its files are. Some can't bring files back, and some leave the old files where they are and put only new ones in the bucket. The app says so before you choose |
| **Files from one bucket to another** | Yes, between one that the app makes and one of your own |

- **Plan for an interruption.** Everything goes from the server to the app and back, so it depends on how much there is and on the internet connection
  of both. Count on at least a quarter of an hour, and on hours for many gigabytes. Tell people first: what they enter on the way is lost. Keep the app open until it is done.
- **It needs room.** The Deployer needs space for the compressed copy, and the disk of the server for the dump of its database and for the files of a bucket.
- **The old place.** The app deletes a database or a bucket that it made, and the plan lists it. Amazon RDS and Google Cloud SQL keep a last copy of a database. One of your own stays as it is, and so does a database on
  the data server of another product. Delete those yourself when you are sure. The copy is among your [backups](#back-up-a-deployment-delete-it-and-bring-it-back) until you delete it.
- **From one of your own to another one of your own,** the app copies nothing when you change the address: move the data yourself first, then enter the new one.
- **Back to Google Cloud SQL within a week** can fail when the files have stayed in Cloud Storage, because Google keeps the name of a deleted database for a while. Choose another place until then.
- **A data server that others share** can't be given up while they use it. Move or delete those first.
- **Install updates first.** An older version of a product may not say yet how its data can be copied. The app then says so at the choice.
- **For what the app can't move,** set up a new deployment and bring the data over the way the makers describe. For Forgejo, see
  [its storage settings](https://forgejo.org/docs/latest/admin/setup/storage/) and [its command line](https://forgejo.org/docs/latest/admin/command-line/). For Documenso, see [its storage settings](https://docs.documenso.com/docs/self-hosting/configuration/storage).

### Google Cloud without a key file

Google blocks key files for service accounts by default in organizations created since May 2024. The **Connect** step therefore has a second way in, **Without a key file**,
which Google recommends for every organization (Workload Identity Federation). The app makes a key of its own and gives you its public half as a file. You upload that file to an
identity pool in your project, and let the pool use the service account. The steps on screen say what to enter where.

- **There is nothing secret in the file.** The private half stays with the app, and no step shows it. Google trusts it only for the service account that you let the pool use.
- **Remember it, or do it again.** If you don't let the app remember the sign-in, it forgets its key when you close it. You then download a new file and give it to Google before the next change.
- **Another Deployer has another key.** A deployment that you [move](#move-a-deployment-from-the-app) to a Deployer server has to be connected there, which makes a new key. Add a second provider to the same pool for it. A
  new JWK file in the old provider would lock out the key that is there. The same goes for a second deployment, unless you pick the saved account for it.
- **To take the access away,** delete the provider in the pool, or the pool.
- **Each run may take an hour.** Google's sign-in lasts that long, and the app asks for a new one before each run. A run that takes longer stops, and you can try again.

### Dev, staging and production

Set up the same product once for each server you want, and label each one **Dev**, **Staging** or **Production**. A label
changes nothing on a server. You can change it on the server's page at any time, and the list shows it. On a Deployer server, it also decides whether a deployment may
[update by itself after the tests pass](#update-after-the-tests-pass).

A production server can be updated to exactly what a staging server of the same product runs, with
**Update to what staging runs** on its page:

1. Update the staging server to the newest version, and try that version there.
2. Open the production server and choose **Update to what staging runs**. The app shows the plan before anything changes.

- Only the version is taken over (the repository, the branch and the commit), and with it [where later updates come from](#another-repository-or-branch-for-one-server). Settings, data and accounts stay apart.
- The app refuses when production has changes that staging does not have, or when it can't compare the two versions.
- Production can still be updated to the newest version directly. The page then says that staging has not run it.
- A new server always starts with the newest version, also when you label it Production.

### Choosing a project

A project groups what belongs together in your cloud account. It changes nothing about how the server works.

| Where | What the app does |
|---|---|
| DigitalOcean | At the top of the server step, choose one of your projects or **Create a new project**. The server, its disk and its fixed address go into it. Unless you choose, they go to your default project |
| AWS | AWS has no projects of its own. In the server step, choose a name other things in the region already use, or a new one. The app puts it on everything it creates, as a tag named `Project`. You can use that tag to make an AWS resource group, or to split the bill |
| Azure | Each deployment gets a resource group of its own, with the name of the deployment and everything in it. Deleting the deployment deletes the group |
| Google Cloud | The service account you connect with belongs to a project, and everything goes there. To use another one, or a new one, create the service account in that project. What exists can't be moved to another project |

- A new DigitalOcean project is created when you deploy, not before. Deleting the server never deletes the project.
- You can choose another project later: change the settings and deploy. The server keeps running. If you move a DigitalOcean server
  in DigitalOcean's own pages instead, the next deployment moves it back to the project chosen here.
- If the server works but can't be moved, the app says so and finishes the rest.
- A DigitalOcean token with custom scopes must allow everything under `project`. If the app can't see your projects, the server step says why and
  offers to connect with another token.
- An AWS server from an older version of the app needs an update in the app before it can have a project.

### Letting the app write the DNS record

In the address step, choose **Let the app write it**, pick the provider that runs your domain's name servers,
and paste what it asks for:

| Provider | What the app needs |
|---|---|
| Cloudflare | An API token with **Zone > DNS > Edit** and **Zone > Zone > Read** for the domain |
| GoDaddy | A personal access token with the scopes `domains.domain:read` and `domains.dns:update` |
| Amazon Route 53 | An access key of an IAM user that may change the hosted zone |
| DigitalOcean | A token that allows everything under `domain` |
| Hetzner | A **Read & Write** token of the project that has the domain |
| Porkbun | An API key and its secret key, with **API Access** turned on for the domain |

The app writes one A record, after the server exists. If the name already leads somewhere, the review shows
where, and nothing is replaced until you agree. It does not touch a name that has a CNAME, an IPv6 address or
several addresses: remove those first, or add the record yourself. When you change the address or delete the
deployment, the app deletes the record it made, unless somebody has changed it since.

The app corrects the record only when you deploy; it does not watch for a changed address in the background.
If it cannot delete a record, it says so and lets you try again.

For any other provider, choose **I add it myself**.

### Using Cloudflare's proxy

With Cloudflare's proxy on (the orange cloud), visitors connect to Cloudflare, which filters attacks and passes
the rest on to your server. It works with a record the app writes, where it is on unless you turn it off, and
with one you add yourself. In Cloudflare:

- Under **SSL/TLS**, set the encryption mode to **Full (strict)**. The server has its own certificate, and with
  **Flexible** the site redirects to itself without end.
- Use the domain itself or a name directly in front of it, such as `docs.example.com`. Cloudflare's free
  certificates do not cover `docs.team.example.com`, so the app leaves the proxy off for such a name.
- If the server does not get its first certificate through the proxy, turn the proxy off for the record, let
  the app try again, and turn it back on when the site is up.
- Cloudflare limits the size of an upload. On its free plan the limit is 100 MB.

A product that limits sign-ins counts each visitor by address. The server takes that address from Cloudflare only
when the request comes from [Cloudflare's own addresses](https://www.cloudflare.com/ips/), which are listed in
the `Caddyfile`. A server set up with an older version of the app gets this with its next update in the app.

#### Letting only Cloudflare connect

The proxy alone does not close the direct way in: somebody who knows the server's own address can still connect
to it without going through Cloudflare. On AWS, Azure, DigitalOcean and Google Cloud, **Only let Cloudflare connect to the
server** closes it. It needs a record the app writes at Cloudflare, with the proxy on, and is then on for a new
server unless you turn it off.

- **Closing.** The app waits until the site has opened through Cloudflare for five minutes, limits ports 80 and
  443 to Cloudflare's addresses, and checks that the site still opens. If it does not, the app opens the firewall
  again. Until then, everyone can connect. Keep the app open.
- **Your own computer.** While remote access is on, and while the app checks a deployment, the server also lets
  your computer's address in.
- **Opening.** Before you turn the proxy off in Cloudflare itself, choose **Open to everyone** on the server's
  page. Otherwise nobody can open the site; the app notices within minutes while it is open, and says so. A change you deploy in the app does this in the right order.
- **New addresses.** Cloudflare seldom adds addresses. While it is open, the app compares the list and offers to
  update it. Visitors who come through an address that is missing cannot open the site.
- **A server from an older version of the app** needs an update in the app first. One that runs a custom image
  cannot get it.
- **Your own server.** The app does not manage its firewall. Limit ports 80 and 443 to
  [Cloudflare's addresses](https://www.cloudflare.com/ips/) there yourself.

All Cloudflare customers share these addresses. The limit stops direct connections; it does not prove that a
connection came through your own Cloudflare account.

### Turn off a deployment

A deployment that nobody uses for a while does not have to cost its full price. **Turn off** on its page takes the site offline and keeps the
data disk, the address, the accounts and the settings. **Turn on** brings it back at the same address, with the same version. Nothing is backed up by this: the only
copy of the data is still the one on the disk. To pay nothing at all, [back it up and delete it](#back-up-a-deployment-delete-it-and-bring-it-back) instead.

| | What the app does | What still costs money | Turning it on |
|---|---|---|---|
| DigitalOcean | Shuts the server down, then **deletes it**, because a server that is only switched off costs the same there. The disk stays | The disk ($0.10 for each GB a month), and $5 a month for the address while no server uses it (January 2027) | Makes a new server with the disk. Up to 15 minutes |
| AWS | Stops the server | The disks and the address | Starts it. A few minutes |
| Azure | Stops the server and gives it back to Azure | The disks and the address | Starts it. A few minutes. Azure sometimes has no free server of that size for a while: then try again later |
| Google Cloud | Stops the server | The disks, and the address at a higher price than while the server runs | Starts it. A few minutes |

- **A database.** A data server that the app made is turned off and on with the product's own server. A managed database at AWS, Azure or Google Cloud is stopped too, and only its storage and
  backups cost money, and at Google Cloud its private address. AWS and Azure start such a database again after seven days; the Deployer then stops it again, as long as it is running and connected to your
  account. Turning it on can take 15 minutes or more. DigitalOcean can't pause a managed database, so that one **keeps its full price**.
- **A data server that other products use** keeps its deployment on: you can't turn that one off while they have their databases there. A product that only uses it can be turned off.
- **DynamoDB tables** and the key to them stay as they are. What is stored and its backups still cost money. Reads and writes stop with the server.
- **Files in a bucket** stay there and cost what they did. A database or storage of your own is not touched.
- **Small servers at DigitalOcean** save little, because the disk and the address cost at least $6 a month. The app shows the sum before you confirm.
- **While it is off**, you can't update it, move it or change who can connect. At DigitalOcean you can change its settings, such as the size: you then see the plan before the new server is made.
- **If it stops half-way**, such as when the connection is lost, the page says so, and you can go on in either direction.
- **Delete** works as before. At AWS, Azure and Google Cloud, the app first starts a managed database that is off: AWS and Google keep a last copy of it, and Azure can't delete it otherwise.
- **Not offered** for a server you already had, where it would save nothing, and for a Deployer server at DigitalOcean: one that
  [updated itself](#update-it) would come back as an older version than its data.

### Back up a deployment, delete it and bring it back

A backup holds a whole deployment: its data and its settings. With one you can delete a deployment that you don't need for a while, **pay nothing for it at all**,
and deploy it again later, at the same provider or another one. It also works as a copy to keep while the deployment runs.

1. Open the deployment and choose **Back up**. The product **is stopped while its data is copied**, because a copy of data that is changing could not be relied on.
2. Choose what happens then. **Keep it running** starts the product again. **Delete the deployment** deletes the server and everything on it, but only once the app has
   read the whole backup and found it complete. If anything goes wrong before that, nothing is deleted and the product starts again.
3. **Save a copy** of the backup somewhere else, on the **Backups** page. The app keeps backups with its records, on one computer, and that can break.

To bring it back, open **Backups**, choose **Deploy again**, and go through the usual steps with the earlier settings filled in. The app sets up a new server, then puts the
data on it. Everyone signs in as before. On another computer, or in a Deployer server, choose **Add a backup file** first.

| In the backup | Not in the backup |
|---|---|
| Everything in the product's data folder, with its accounts and its own secrets | Certificates: the new server gets its own |
| A copy of a database that the app made, on a data server or managed | A database of your own: it stays where it is, and you choose it again |
| A copy of the files in a bucket that the app made | A storage of your own: likewise |
| The settings, such as the address and the sign-in | Client secrets, passwords for email and for your own database, and keys for clouds and DNS. The app asks for them again |

- **Look after the file as you would after a password.** Whoever has it can read all the data and the product's secrets. A Deployer server encrypts the backups that it keeps. A copy
  that you save is not encrypted, and neither are the backups in the desktop app.
- **Only add files that you or your administrators saved.** What is in a backup runs on your server.
- **It takes time and room.** All of the data comes to the Deployer over the internet and goes back the same way, which can take hours for many gigabytes. Files from a bucket and the dump of a database are also
  put on the server's data disk for a while, so that needs room for them, when copying and when bringing them back. Providers may charge for data that leaves them.
- **The address.** A new server usually has another address on the internet. If you look after the DNS record yourself, remove it after deleting, and set it again in the **Finish** step.
- **The version.** The new server gets the newest version of the repository and branch. The app refuses one that lacks something the backup's version had, because it might not be able to read the data.
- **The kind of place stays the same.** Data that was on the server goes on the server again, and a database that the app made needs one that the app makes. This way a managed PostgreSQL can become one on a data server, for example.
- **Azure keeps nothing** when you delete a deployment there. Its resource group is deleted with the disks, the managed database and the backups of that. If you put something of your own in the group, Azure's part of the deletion stops until you move it.
- **AWS keeps one last snapshot** of the data disk and of a managed database when you delete a deployment there. They cost a little until you delete them in the AWS console.
- **Google Cloud keeps one last backup** of a managed database for 30 days, and deletes it after that. It costs a little. The disks are gone at once.
- **Your own server.** Deleting the deployment leaves the data on the server, as always.
- **If putting the data back fails,** the backup is unchanged: choose **Try again**. Until the data is there, you can't delete that backup.
- **No backup is made by itself,** and old ones stay until you delete them. For regular ones, use snapshots at your provider.
- **Not offered with DynamoDB.** The app can't copy tables from there, so they would be missing from the backup. Use the [backups of AWS](#keeping-the-data-somewhere-else) for them.
- **Not offered** for a deployment that is off (turn it on first), and for a Deployer server, whose data opens every server it manages. See [Protect it](#protect-it) for that one.

### Where it keeps its records

Each deployment has a folder on your computer, inside the app's data folder:

| System | Data folder |
|---|---|
| macOS | `~/Library/Application Support/DraftMesh Deployer` |
| Windows | `%APPDATA%\DraftMesh Deployer` |
| Linux | `~/.config/DraftMesh Deployer` |

The folder has the app's earlier name. It holds the settings, the Terraform state, an SSH key made for that server, and a copy of the Terraform
templates it was created with.

- **Keep the folder, and back it up.** Without it the app no longer knows the server. The server keeps
  running (and costing money), but you would have to change or delete it by hand at the provider.
- **Keep it private.** The state includes your sign-in secrets, such as an identity provider's client secret,
  and the SSH key opens the server.
- **One computer owns a deployment.** Nothing is synchronized. Don't run copies of the folder on two
  computers: each would undo what the other did. A Deployer server can [take a deployment over](#move-a-deployment-from-the-app).
- Provider credentials are held in memory while the app runs, unless you ask it to remember them. Then they
  are encrypted with the operating system's own store.
- **One key can serve several servers.** The app offers a cloud or DNS key it already has when you set up another
  server, of any product. When you replace such a key, it offers to replace it for every server that has the same one,
  as long as the new key reaches the same account. Cancel a shared key at the provider, and the app can't change any
  of those servers until you enter a new one; the sites keep running. To keep servers apart, use a separate account at
  the provider for each, or at least a key of its own. The app forgets a key when you delete the last deployment that uses it.

On a server you already had, Delete stops the product, keeps [its data folder](#what-you-get), and removes the
app's own key from `~/.ssh/authorized_keys`. A line ending in
`draftmesh-deployer` stays in that file if you never deployed to the server, if you removed the deployment from the
list without deleting it, or if the app could not safely change the file, for example because it is a link. Once
the deployment is gone from the app, so is the other half of that key, and you can remove the line.

The app does not back up your product's data by itself. [Make a backup](#back-up-a-deployment-delete-it-and-bring-it-back) when you want one. For regular ones, take snapshots of the data disk in your provider's console, or copy
[the data folder](#what-you-get). The product's own documentation may say how.

Backups that you made are in the folder `backups`, beside those of the deployments.

The app knows only the servers it made. Don't change one of those with Terraform by hand, or with a product's own
Terraform configurations: each would undo what the other did.

### Documentation for your team

Choose **Documentation** at the left of the start page, then **Save as a file**. You get a zip file with a folder of Markdown files. Start with `deployments.md`, the main
page about everything this Deployer manages. It leads to a page for each deployment, such as `deployments/docs.example.com.md`. The documentation is meant for the administrators in your organization, also for the day somebody has to do something by hand. The main page has:

- an overview of what runs where, with links to the details
- where the Deployer keeps its records, and what to do when it or they are lost
- a short list of what only your team knows, such as who is responsible, to fill in

The page of a deployment has:

- a picture of how visitors reach it, what runs there and where the data is
- the names of everything at the provider, with links, and the folders on the server
- how to get into the server, with and without the Deployer's key
- how to back up the data and restore it, with the commands
- what to look at when something is wrong

Keep the whole folder together, or the links and pictures stop working. GitHub, GitLab and most wikis and editors for Markdown show them.

- **It holds no passwords, keys or tokens,** and does not repeat the answers you gave to a product's own questions. But it says where your servers are and how to get in, so share it only inside your organization.
- **It is a snapshot.** Make it again after you add, change or delete a deployment, and copy over what your team filled in. In DraftMesh it stays.
- **It covers one Deployer.** If you use the app and a Deployer server, make it in both.
- **Try the steps once** on a server that does not matter. They follow the providers' own instructions, which can change.

#### Keeping it in DraftMesh

If your organization has a [DraftMesh](https://github.com/GordoLabs/draftmesh_oss), the Deployer can keep the documentation in a workspace there. On the
**Documentation** page, enter the address of your DraftMesh and choose **Sign in to DraftMesh**. Approve the Deployer in your browser, go back, name the workspace and choose
**Save to DraftMesh**. From then on that one button brings the workspace up to date. The Deployer does not save by itself: press it after you add, change or delete a deployment.

- **What your team did there stays.** Comments, answers and notes are kept, and what the Deployer wrote is renewed around them. Where somebody changed a line that is different now, the Deployer's version is used. The page says so, and DraftMesh's history has the earlier one.
  When you delete a deployment, its page goes as well, unless somebody wrote or commented in it: then it stays until you delete it in DraftMesh.
- **One document from an earlier version** becomes the main page, with a new page for each deployment. What your team wrote or commented about a deployment moves to its page.
- **It acts as you.** The Deployer can do in DraftMesh what your account can. It creates the workspace, saves the pages and their pictures, and deletes the ones it no longer needs. On a Deployer server, all administrators save to the same workspace, and each signs in with an account of their own.
- **The sign-in is stored encrypted,** like your cloud keys. Where a computer can't encrypt, it lasts until you close the app. **Use another DraftMesh** makes the Deployer forget it. To end it in DraftMesh as well, disconnect the GordoLabs Deployer there, under **Settings**, **Agents**, **Connected apps**.
- **An older DraftMesh** does not let apps create workspaces. Then create one there, and choose it in the Deployer.
- **DraftMesh has to be reachable** over https from the Deployer. If it signs people in with your identity provider, that provider has to let apps register themselves; DraftMesh's own sign-in can do that.
- **Everyone who can open the workspace can read it,** so check who that is.

### Choosing where a product comes from

The app builds a product on the server, from the newest commit on one branch of a repository on GitHub or Forgejo. For a product in the list
that is its public repository, until you choose another under **Products**, **Source**: your organization's own copy
on github.com, or one on your own GitHub Enterprise or Forgejo server. Then nothing is deployed that is not in that copy, and
updates come when you bring your copy up to date.

- The repository has to be a copy (a fork, or a mirror) of that product's own.
- **A private repository** needs an access token that may only read this one repository. On GitHub, create a fine-grained one that may read its **Contents**.
  On Forgejo, choose **Specific repositories** and the permission **repository: Read**. The app keeps it encrypted, and every server gets a copy, because the server downloads the source itself.
  When the token expires, enter a new one: the servers get it with their next update.
- **GitHub Enterprise and Forgejo** must be reachable from the app and from every server you deploy, over https, with a certificate that
  computers trust by default.
- A deployment stays on the commit it was deployed with. The app looks for a newer one when it starts and every hour, and
  **Check for updates** looks right away. It installs the newer one when you choose to update. Changing the source changes nothing on a server until then.

### Another repository or branch for one server

One server can follow a source of its own, such as your fork of the product, or a release branch that gets security fixes but no new
features, while others stay on `main`. This works for every product. New commits there show up as updates of that server.

**When you set a server up,** choose **Another repository or branch** on the first page. Until you deploy, you can go back there and change it.

**When it runs,** on its page, under **Repository and branch**, choose **Change repository or branch**:

1. [Take a backup](#back-up-a-deployment-delete-it-and-bring-it-back).
2. Enter the repository and the branch. For a private repository, enter an access token too, unless one is saved for it.
3. Read the plan, which names the old and the new place, and deploy it.

- **The server is deployed again** with the newest version from there, as with an update. Its data stays on the data disk, or on your own server, and the product
  brings it up to date when it starts.
- **Later updates come from there,** and **Check for updates** looks there. Other servers, and new ones, keep the source under **Products**.
- **An older branch may not read the data.** When the branch lacks something that the server runs now, or the app can't compare the two, it warns you and goes on only
  if you say that you have a backup. Products convert their data to newer versions, and the Deployer can't convert it back. It is safest to switch
  to a branch that was made from the version you run, or a later one.
- **To go back,** open the same window and choose **Use the same source as other servers again**. The same warning can come up.
- A server with a custom image has no repository. Choose the standard release in its settings first.

### Run it from source

With Node 24.11 or later and pnpm 10, from a clone of this repository:

```sh
pnpm install
pnpm start
```

The first start downloads Electron. [CONTRIBUTING.md](../CONTRIBUTING.md#package) explains how to build an installer.

### Deploying other products

The app can also set up other web apps, from their own repositories: see [products.md](products.md).

**Your own code and checks.** Forgejo, in the list, keeps your repositories, and Woodpecker tests every pull request, so that only those that pass can be merged. Deploy
each to a server of its own: checks run code that isn't merged yet. Woodpecker works with GitHub too. [Its page](https://github.com/GordoLabs/deployer-woodpecker)
has the steps.

## Deploy the Deployer as a server

The Deployer can also run as a server of its own. Administrators open it in a browser and sign in, and nobody needs
the app, a cloud key or a deployment folder on their own computer. Use it when more than one person looks after your servers, or when
the credentials that can change them have to stay inside your network. The app keeps working as before.

It has the same screens and does the same jobs, with a few additions:

- **People.** The first person creates the owner account from a one-time link. An owner invites administrators and takes their
  access away again. Every administrator can deploy, change and delete every server in it.
- **A second step.** Signing in with a password also takes a code from an authenticator app; see [Signing in](#signing-in).
- **Sign-in** with email and password, your identity provider (OpenID Connect) or WorkOS. There is no directory
  sync (SCIM) with Entra ID or Okta: an owner takes away the access of people who leave. With a WorkOS organization, its
  members can sign in without an invitation. They wait until an owner lets them in, unless you set the role for new people to
  administrator (`editor` in `DRAFTMESH_WORKOS_JOIN_ROLE`).
- **Allowed networks.** It can answer only to the networks you list, such as your office or VPN.
- **Activity.** Who signed in or changed something, when, and from which address. It is on the **Administrators** page, in `activity.log`,
  and in the container's output for your log system. Refused sign-ins are only in that output.

### Signing in

With **email and password**, everyone sets up an authenticator app (or a password manager that shows codes) right after creating their account, and
enters a code from it at each sign-in. This can't be turned off. Accounts from before this was added set one up at their next sign-in, so ask
everyone to sign in soon after the update.

- **Recovery codes.** Each person gets ten when they set up the authenticator. One works once, instead of a code.
- **A new password or a new phone.** On the **Administrators** or **Activity** page, choose **Change password or authenticator**.
- **Somebody can't sign in.** An owner chooses **Reset sign-in** next to their name and sends them the link. It works once, for 24 hours.
- **The only owner can't sign in.** Start the container with `DRAFTMESH_DEPLOYER_RESET_SIGN_IN` set to their email address. The link is in its output.
  Remove the setting afterwards. On a server the app made, nothing in the app does this, so have a second owner.
- **The server's clock has to be right**, or no code fits.

With **your identity provider or WorkOS**, the password and the second step are theirs to ask for. The Deployer can't see whether they do.

However people sign in, they have to do it again after 60 minutes without activity, and after 12 hours in any case. A deployment that is under way continues.

### Set one up with the app

Choose **Set up a Deployer server** on the start page. The steps are [the same](#the-steps-on-screen) as for any product; give it an
address of its own, such as `deploy.example.com`. The sign-in step also asks for the networks that may open it. The repository
it is built from is this one, or your own copy of it, which you choose under **Products**, **Deployer server**, **Source**.

The app keeps the record of the Deployer server. Change its settings or delete it from the app. New versions can come from either side; see
[Update it](#update-it).

A server set up this way gets its certificate from a public authority, so ports 80 and 443 have to be reachable from the internet. The allowed
networks are checked by the Deployer itself. If no port may be open to the internet, run the container as below.

### Let AI tools work with it

Claude and other AI tools that speak the Model Context Protocol (MCP) can look at your deployments and, if you allow it, change them. This is turned off until
an owner opens **AI tools** and chooses **Turn on AI tools**. The desktop app does not have it.

Then each administrator connects their own tools:

1. Copy the address from the **AI tools** page. It is the Deployer's own with `/mcp` at the end, such as `https://deploy.example.com/mcp`.
2. Add it in your AI tool as a custom connector, also called a remote MCP server.
3. The tool opens a page of the Deployer. Sign in as usual, check which tool asks and where your answer goes, and choose what it may do.

| | Only look | Look and make changes |
|---|---|---|
| See deployments, settings, plans, logs, prices, saved accounts by name, and the activity | Yes | Yes |
| Prepare a deployment with a saved cloud account, and changes to address, region, size, disk, project and DNS zone | No | Yes |
| Plan changes and updates, drop a plan, run the last checks of a deployment again | No | Yes |
| Deploy a plan, whether for a new server, changed settings or an update | No | After your click |
| Delete a server, turn one off or on, back one up or deploy a backup, connect a running one to an account, change sign-in, email, networks or where its code comes from, open remote access, replace a key, move a deployment, change products or administrators | No | No |
| See a password, a cloud key or a setup link | No | No |

**Nothing reaches a server or costs money before you click.** A tool prepares a plan and gives you a link to it. The link opens the plan in the Deployer, after you sign
in if you have to. Read there what will be created, changed and removed, then choose **Deploy**. The tool can't do that for you, and can follow the work afterwards.
Running the last checks again needs no click: it finishes a deployment that a person already started, which can write its address record again.

- **A connection ends** after 30 days, when its person loses access or gets a new password, and when somebody chooses **Disconnect**. Owners see and can end everyone's,
  administrators their own. **Turn off** ends all of them.
- **The activity** shows each change with the person and the name the tool gave itself, and when a tool asked for something to be deployed.
- **What a tool sees goes to its maker**, as with anything you show it. That includes settings, logs and the email addresses in the activity.
- **Allowed networks count for tools too.** A tool on a computer in your network can connect. One that runs at its maker, such as Claude on the web, connects
  from there, so it can't unless you allow those addresses as well. For Claude they are
  [published by Anthropic](https://platform.claude.com/docs/en/api/ip-addresses). Everyone who uses Claude connects from the same ones, so sign-in is then the lock.
- **An access proxy** that signs people in before they reach the Deployer stops tools as well.

### Update after the tests pass

The server edition can update a deployment as soon as the tests of a new version have passed, without anybody watching for it. Your CI server asks, and
the Deployer checks for itself. Any CI server works that can send a web request and reports its results to GitHub or Forgejo, such as
[Woodpecker](#deploying-other-products) or GitHub Actions. With [Forgejo](#deploying-other-products)
and Woodpecker, none of it needs GitHub.

1. Label the deployment **Dev** or **Staging** if it should update by itself.
2. On its page, under **Updates after the tests pass**, an owner chooses **Turn on** and then **Make the key**.
3. Save the key as a secret in the CI server, and let the CI server send it after the tests. Don't offer the secret to pull requests.

For Woodpecker, save the key as the secret `deployer_key`, and add this beside the workflow with your tests, here `test.yaml`:

```yaml
# .woodpecker/deploy.yaml
when:
  - event: push
    branch: main
depends_on: [test]
skip_clone: true
steps:
  - name: ask-for-update
    image: alpine:3
    environment:
      DEPLOYER_KEY:
        from_secret: deployer_key
    commands:
      - wget -q -O - --header "Authorization:Bearer $DEPLOYER_KEY" --post-data "" https://deploy.example.com/ci/deploy
```

What happens then depends on the label:

| Label | After the checks pass |
|---|---|
| Dev or Staging | The update is deployed |
| Production, or none | The plan waits on the deployment's page until somebody chooses **Deploy** |

- **The key can only ask.** The Deployer reads the newest commit of the deployment's branch and its checks from GitHub or Forgejo. It goes on only when at least one check passed, and none
  failed or is still running. It waits for them for half an hour. So whoever gets the key can't deploy anything that your repository does not already hold.
- **The branch decides what runs.** Protect it, and require the checks there. Otherwise whoever can push to it can change your dev and staging servers.
- **Some plans always wait for a person,** also for Dev and Staging: when the update changes or deletes anything but the product's own server, such as a database, a disk or an address
  record, when it comes from another repository or branch than before, and when it lacks something that the server runs now. The data stays on its disk, as with [every update](#what-an-update-does).
- **It stays out of your way.** Nothing happens while somebody's plan waits, while there are changed settings that nobody has deployed, or while the deployment is turned off.
- **A label changed later does not count.** A deployment that was Production when the key was made keeps waiting for a person until an owner makes a new key.
- **A private repository** needs an access token that may read its contents and commit statuses. With a fine-grained one on GitHub, also allow reading **Actions**. GitHub shows
  such a token no checks of other GitHub Apps, so the Deployer can't wait for those.
- **The activity** shows who made a key, each request, and what it led to. **Turn off** ends the key right away, and so does a new one.
- **Allowed networks count here too:** the CI server has to connect from one of them.

### Update it

An owner updates a server that the app made in the browser. When a newer version is out, **Update this Deployer** appears on the left. It leads to
**Version of this Deployer** on the **Administrators** page, with a link to what changes.

1. The server builds the new version while the old one keeps working. That takes a few minutes, and nobody can start to change a server meanwhile.
2. The Deployer restarts and is away for about a minute. Nobody is signed out, and the servers it manages keep running.
3. If the new version does not start, the server puts the old one back, with the accounts as they were, and the page says so.

How it works, and what it can't do:

- **The Deployer does not replace itself.** It leaves a note, and a small service on the machine, outside the container, does the work. The Deployer gets no
  access to Docker or to the machine. The service installs only the newest commit of the repository and branch that the server was set up with, whatever the note says.
- **It never updates by itself.** The machine looks for a newer version every hour, and installs it only when an owner says so. The activity log shows who did.
- **Protect that branch.** Whoever can write to it decides what runs here after the next update.
- **A server from an older version of the app** needs one update in the app first. That adds the service.
- **Update from the app now and then too.** Only that renews what is around the Deployer: the web server in front, the service itself, and an expired access
  token. For a fresh operating system, choose **Plan a new server** in [the plan of that update](#what-an-update-does). Let running deployments finish first. The app does not know what was updated in the browser, so it can offer a version that already runs.
- **A container you run yourself** has no such service. Build the image again and replace the container, with the same data folder.

### Move a deployment from the app

A deployment that you set up with the desktop app can move to a Deployer server, one at a time. The site keeps running. It is a move and not a copy:
from then on the server manages it, and the app can't.

1. Update the app and the Deployer server to the newest version. If the deployment runs a product that you added yourself, add its repository on the server too.
2. On the server, an owner opens **Move a deployment here** and creates a code. It works for one deployment, for 15 minutes.
3. In the app, open the deployment, choose **Move to a web Deployer**, and paste the code. The app locks the deployment and sends it.
4. On the server, the owner checks which deployment it is and accepts it. Until then, you can take it back in the app.
5. Still on the server, open the deployment, connect your cloud account, and choose **Replace the key**. The server gets a new SSH key and
   the old one is taken off it, so no copy of the old key opens it any more, not even one in a backup of your computer.

- **What is sent:** the settings, the Terraform state and templates, the sign-in secrets, the token of a private repository, and the SSH key. It is encrypted on your computer for this one
  server, so that nothing on the way can read it, a proxy that opens https included. **Keys for your cloud account and DNS provider are not sent.** Enter them again on the server.
- **Only paste a code that you got from the server yourself, or from an owner you trust.** Whoever made the code gets your deployment.
- **What the server checks:** it takes over only templates that this project has published, because Terraform runs what is in them. If it does not know the ones of
  your deployment, update the Deployer server first.
- **What stays in the app:** once the move is accepted, the app deletes its keys, state and secrets, and keeps an entry that says where the deployment went. You can remove that from the list.
- **If the connection breaks,** the deployment stays locked in the app until the server has said clearly whether it has it. The app lets you manage it again without an answer, but do
  that only when the server is gone for good. Two Deployers that manage the same server undo each other's work, and can delete it.
- **The app needs to reach the server directly.** From outside its allowed networks it is refused, and an access proxy that asks people to sign in first stops it too. Move the
  deployment from inside your network, or let requests to `/api/move/` through. They prove by themselves that they come from somebody with the code.
- **Backups don't move with it.** Save a copy in the app, and add it on the server if you need it there.
- **The Deployer server's own deployment stays in the app,** so that you can still repair it from there. There is no way to move a deployment back to the app.

### Run the container inside your network

Build the image from this repository or your copy of it, and run it on a machine that your administrators can reach:

```sh
docker build -t gordolabs-deployer .
docker run -d --name gordolabs-deployer --restart unless-stopped --stop-timeout 900 \
  -p 127.0.0.1:4400:4400 -v gordolabs-deployer:/data \
  -e DRAFTMESH_PUBLIC_ORIGIN=https://deploy.example.com \
  -e DRAFTMESH_TRUSTED_PROXY=true \
  gordolabs-deployer
docker logs gordolabs-deployer    # shows the link that creates the owner account
```

Put your own https proxy in front of port 4400. It has to pass on the `Host` header and add the visitor's address to
`X-Forwarded-For`. The Deployer believes the last address in that header, so there must be exactly one proxy, and nothing else may reach port 4400.

The Deployer needs outgoing https to your cloud and DNS providers, to `releases.hashicorp.com` and `registry.terraform.io` (Terraform and its
providers), and to GitHub or your own GitHub Enterprise or Forgejo server. It also needs outgoing SSH to the servers it sets up, and https to their addresses.

| Variable | Default | Meaning |
|---|---|---|
| `DRAFTMESH_PUBLIC_ORIGIN` | `http://localhost:4400` | The address people open. It must be https, except on localhost. |
| `DRAFTMESH_TRUSTED_PROXY` | `false` | `true` behind a proxy that sets `X-Forwarded-For`. Without it, a server with allowed networks refuses everything a proxy passes on. |
| `DRAFTMESH_DEPLOYER_ALLOWED_NETWORKS` | empty: all | Addresses and ranges that may open it, separated by commas, such as `10.0.0.0/8,203.0.113.7`. |
| `DRAFTMESH_AUTH_PROVIDER` | `builtin` | `builtin`, `oidc` or `workos`; see [the settings for the last two](#sign-in-settings). It never runs without sign-in. |
| `DRAFTMESH_DEPLOYER_SESSION_HOURS` | `12` | How long a sign-in lasts at most: 1 to 168 hours. |
| `DRAFTMESH_DEPLOYER_IDLE_MINUTES` | `60` | How long it lasts without activity: 5 to 1440 minutes. An open page alone is not activity. |
| `DRAFTMESH_DEPLOYER_RESET_SIGN_IN` | empty | The email address of someone who can't sign in any more. Each start prints a link that sets a new password. |
| `DRAFTMESH_DEPLOYER_REPOSITORY`, `DRAFTMESH_DEPLOYER_BRANCH` | `draftmesh_oss`, `main` | Where DraftMesh comes from until somebody chooses another source in the Deployer. |
| `DRAFTMESH_DEPLOYER_KEY_FILE` | `secret.key` in the data folder | A file with 32 random bytes in base64, which saved credentials, SSH keys and Terraform state are encrypted with. |
| `DRAFTMESH_DEPLOYER_NEW_KEY` | `false` | `true` starts the server with another key although records here were encrypted with an earlier one. Those stay unreadable. Only for a key that is [lost for good](#if-the-key-is-lost); remove it afterwards. |
| `DRAFTMESH_PORT` | `4400` | The port it listens on. |

#### Sign-in settings

At your provider, register `https://deploy.example.com/auth/callback` as the redirect address, with your own name in it.
With WorkOS, also allow `https://deploy.example.com/auth/login?signed_out=1` as a sign-out redirect.

| Variable | Default | Meaning |
|---|---|---|
| `DRAFTMESH_OIDC_ISSUER` | required for `oidc` | The provider's issuer address. It must be https. |
| `DRAFTMESH_OIDC_CLIENT_ID` | required for `oidc` | The client ID you got there. |
| `DRAFTMESH_OIDC_CLIENT_SECRET` | empty | The client secret, if the provider gave you one. |
| `DRAFTMESH_OIDC_NAME` | `single sign-on` | What the sign-in page calls the provider. |
| `DRAFTMESH_OIDC_SCOPES` | `openid email profile` | What to ask the provider for. |
| `DRAFTMESH_OIDC_REQUIRE_VERIFIED_EMAIL` | `true` | Refuse people whose email address the provider has not verified. |
| `DRAFTMESH_OIDC_END_SESSION_ON_LOGOUT` | `false` | `true` also signs people out at the provider. |
| `DRAFTMESH_WORKOS_CLIENT_ID` | required for `workos` | The client ID of your WorkOS environment. |
| `DRAFTMESH_WORKOS_API_KEY` | required for `workos` | Its API key. |
| `DRAFTMESH_WORKOS_ORGANIZATION_ID` | empty | The organization whose members can sign in without an invitation. It starts with `org_`. |
| `DRAFTMESH_WORKOS_JOIN_ROLE` | `commenter` | What those members are at first: `commenter` waits for an owner, `editor` is an administrator. |
| `DRAFTMESH_WORKOS_AUTHKIT_DOMAIN` | empty | Your AuthKit domain, such as `example.authkit.app`. |
| `DRAFTMESH_WORKOS_NAME` | `WorkOS` | What the sign-in page calls it. |
| `DRAFTMESH_WORKOS_END_SESSION_ON_LOGOUT` | `true` | Also signs people out at WorkOS. |

### Protect it

Whoever controls this server controls every server in it.

- **The data folder holds secrets.** Remembered cloud credentials, sign-in secrets, repository tokens, SSH keys and the Terraform state are encrypted.
  Keys and state are there unencrypted only while Terraform works on that deployment. Whoever has the key file as well can read all of it, and by default it is in the same folder. Restrict who can sign in to the machine, and encrypt its disk and its backups.
- **Back up the data folder** (`/data`, or `/var/lib/draftmesh/data` on a server the app made). Without it, nothing can update or delete your deployments for you.
  The [backups of your deployments](#back-up-a-deployment-delete-it-and-bring-it-back) are in it too, encrypted, and take as much room as their data. The Deployer leaves 512 MB of the disk free.
- **Keep the key elsewhere** if you can: mount it from your secret store and name it in `DRAFTMESH_DEPLOYER_KEY_FILE`. Then a backup of
  the data alone reveals none of this.
- **Save a recovery copy of the key, apart from the data.** Without the key, the SSH keys and the Terraform state can't be read, and nothing can update or delete your deployments for you.
  An owner finds it on the **Administrators** page under **Recovery copy of the key**: show it, save it in a password manager, and paste it back to confirm. The activity log
  shows who did. A key in a file of your own is not shown there; copy that file.
- **A server from before SSH keys and state were encrypted** encrypts them ten minutes after it starts with the new version, or when it next works on a deployment. Versions before that can't read them, so don't go back to one.
- **When an administrator leaves,** take their access away, which signs them out at once, and replace the cloud keys they knew.
- **Deployments are not shared** between the app and a server. Each one is managed in one place, and can [move from the app to a server](#move-a-deployment-from-the-app) once.

#### If the key is lost

If the Deployer still runs, don't restart it: it has the key in memory. An owner can still save a recovery copy.

A server whose key file is missing, or holds another key than its records were encrypted with, does not start, and its output says why. Your sites keep running. To get it back:

1. Put the recovery copy, one line of text, into the key file: `secret.key` in the data folder, or the file that `DRAFTMESH_DEPLOYER_KEY_FILE` names. A backup of the file does as well.
2. Start the server again.

If there is no copy, start it once with `DRAFTMESH_DEPLOYER_NEW_KEY` set to `true`, then remove the setting. The accounts and the list of deployments are still there. Sign in with a
recovery code, set up a new authenticator, and enter cloud keys and other secrets again. The SSH keys and the Terraform state of your deployments stay unreadable, so change or
delete those servers at the provider. Nothing in the app sets this for a server that it made.

### Harden it

Sign-in is one lock. For an organization, add these around it, the most useful first. The **Administrators** page shows an owner the state of the
ones that the Deployer can check itself.

1. **Keep it off the internet.** Best is [the container inside your network](#run-the-container-inside-your-network), reachable only over your VPN or
   through an access proxy that signs people in first, such as Cloudflare Access, Google's Identity-Aware Proxy or Entra application proxy.
2. **Allow only your networks.** Set the allowed networks to your office's and VPN's outgoing addresses, as narrow as you can: `203.0.113.7`, not
   `203.0.0.0/8`. If you control the firewall in front of it, set the same limit there, so that others can't even connect. On a server the app
   made, leave ports 80 and 443 open: it needs them for its certificate.
3. **Use your identity provider,** and require a second step there for this application. Passkeys and security keys are best, because a fake
   sign-in page can't pass them on; codes from an app can be. Allow only the group that needs it, and only managed devices if your provider can check that.
4. **Keep the circle small.** Every administrator can delete every server, and can connect AI tools while an owner has them [turned on](#let-ai-tools-work-with-it). Have two owners, not one and not ten, no shared accounts, and look
   through the list every few months.
5. **Give it narrow cloud keys.** Use a separate cloud account or project for what it manages, and a key that can do only what the Deployer needs. Then a
   break-in ends there. Replace the keys regularly, and set a budget alert at the provider.
6. **Watch it from outside.** Send the container's output to your log system. Alert on `"action":"signIn","ok":false` in numbers, on any
   `"action":"enterCode","ok":false` (somebody has the right password), and on `signInRecovery`, `resetSignIn`, `setAccess`, `invite`, `copyKey`, `saveBackup`, `setAiTools`, `connectApp`, `disconnectApp`, `makeCiKey`, `autoStop`, `makeMoveCode`, `acceptMove` and `destroy`. Turn on your
   cloud provider's own audit log too: whoever takes over this server can change its log, but not that one.
7. **Protect the machine.** Nothing else should run on it. Limit who can sign in to it, encrypt its disk, and install updates of the system, the container
   and the Deployer soon after they appear.
8. **Limit what it can reach.** Allow outgoing connections only to the addresses it needs, which are listed
   [above](#run-the-container-inside-your-network).
9. **Back up the data folder, encrypted,** and keep the key file somewhere else. Try once whether you can restore it.
10. **Know what to do after a break-in.** Stop the container, replace the cloud, DNS and repository keys at the providers, and check their audit logs. Replace
    the SSH keys and sign-in secrets of the servers it managed as well: they are in its data folder.
