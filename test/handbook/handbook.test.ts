import { readFileSync } from "node:fs";
import { unzipSync, strFromU8 } from "fflate";
import { describe, expect, it } from "vitest";
import { writeHandbook, type HandbookInput } from "../../src/handbook";
import { PLACES } from "../../src/handbook/places";
import { packDocumentation } from "../../src/renderer/save-documentation";
import type { DeploymentRecord } from "../../src/shared/internal";
import { LIBRARY } from "../../src/renderer/fake-api";
import { DNS_TOKEN, input, PRIVATE_KEY, record, setup, TOKEN, TRACKER, TRACKER_REPOSITORY, ZONE } from "../main/fakes";

const DOCS = record({
  id: "docs", environment: "production", privateRepository: true, webLimit: ["104.16.0.0/13"], sshCidr: "",
  settings: input({
    dnsHost: ZONE, onlyCloudflare: true, project: { id: "p", name: "Docs" },
    signIn: { kind: "oidc", issuer: "https://id.example.com", clientId: "client-1", name: "Example ID" },
    email: { kind: "ses", region: "us-east-1", username: "AKIAEXAMPLEUSER", from: "Docs <docs@example.com>" },
  }),
});
const ISSUES = record({
  id: "issues", product: "tracker", definition: TRACKER, target: "aws", repository: TRACKER_REPOSITORY, accountLabel: "Account 111122223333 (user/ada)", deployedDns: null,
  settings: input({ domain: "issues.example.com", name: "tracker", region: "eu-west-1", size: "t3.medium", dnsZone: "Z0EXAMPLE", answers: { email: "answer@example.com" } }),
  outputs: { publicIp: "203.0.113.51", url: "" },
});
const DEPLOYER = record({
  id: "deploy", product: "deployer", target: "gcp", accountId: "example-project", accountLabel: "Project example-project", deployedDns: null,
  settings: input({ domain: "deploy.example.com", name: "draftmesh-deployer", region: "us-central1", zone: "us-central1-b", size: "e2-medium", allowedNetworks: ["203.0.113.0/24"] }),
  outputs: { publicIp: "203.0.113.52", url: "" },
});
const OWN = record({
  id: "own", target: "server", server: { host: "server.example.com", port: 2222, user: "ada" }, deployedDns: null, settings: input({ domain: "wiki.example.com" }), sshCidr: "",
  outputs: { publicIp: "203.0.113.53", url: "" },
});

const write = (records: DeploymentRecord[], over: Partial<HandbookInput> = {}) => writeHandbook({
  now: new Date("2026-12-31T21:57:00.000Z"), edition: "app", version: "0.1.0", platform: "darwin", home: "/Users/ada",
  deployments: records.map((r) => ({ record: r, stage: "ready", folder: `/Users/ada/Library/Application Support/DraftMesh Deployer/deployments/${r.id}` })), ...over,
});

/** All pages in one text. */
const all = ({ pages }: ReturnType<typeof write>): string => pages.map(({ markdown }) => markdown).join("\n");

/** Words from outside may only be text: no tag appears that the drawing has not made. */
const onlyOurTags = (svg: string): boolean =>
  [...svg.matchAll(/<\/?([a-z]+)/gi)].every(([, tag]) => ["svg", "title", "defs", "marker", "path", "rect", "text", "polyline"].includes(tag!));

describe("the documentation", () => {
  it("describes every deployment, each with its picture", () => {
    const { name, pages, pictures } = write([ISSUES, OWN, DOCS, DEPLOYER]);
    expect(name).toBe("deployments-2026-12-31");
    expect(pictures.map((p) => p.name)).toEqual(["overview.png", "deploy.example.com.png", "docs.example.com.png", "issues.example.com.png", "wiki.example.com.png"]);
    expect(pages.map(({ path }) => path)).toEqual(["deployments.md", ...["deploy", "docs", "issues", "wiki"].map((domain) => `deployments/${domain}.example.com.md`)]);
    expect(pages[2]!.markdown).toMatch(/^# docs\.example\.com\n/);
    // By product, so that the deployments of one stand together.
    expect([...pages[0]!.markdown.matchAll(/^\| (.+?) \| \[(.+?)\]/gm)].map(([, product, domain]) => `${product}: ${domain}`)).toEqual(["DraftMesh: docs.example.com", "DraftMesh: wiki.example.com", "Example Tracker: issues.example.com", "The Deployer: deploy.example.com"]);
  });

  it("leads from the main page to every other one and back, and to each picture", () => {
    const { pages, pictures } = write([ISSUES, OWN, DOCS, DEPLOYER, { ...DOCS, id: "docs-2" }]);
    const there = new Set([...pages.map(({ path }) => path), ...pictures.map(({ name }) => `images/${name}`)]);
    const reached = new Set<string>();
    for (const { path, markdown } of pages) {
      const targets = [...markdown.matchAll(/\]\((?!https:)([^)]+)\)/g)].map(([, to]) => new URL(to!, `https://docs.example.com/${path}`).pathname.slice(1));
      for (const target of targets) expect(there).toContain(target);
      if (path !== "deployments.md") expect(targets).toContain("deployments.md");
      targets.forEach((target) => reached.add(target));
    }
    expect(reached).toEqual(there);
  });

  it("changes the page of a deployment only when the deployment does", () => {
    const [first, later] = ["2026-12-31", "2027-01-05"].map((day) => write([DOCS, ISSUES], { now: new Date(day) }).pages);
    expect(later!.slice(1)).toEqual(first!.slice(1));
    expect(later![0]).not.toEqual(first![0]);
  });

  it("says which data is not on the server, and that its backup is another one", () => {
    const library = (target: "aws" | "azure" | "digitalocean" | "gcp", over: Parameters<typeof input>[0]) =>
      all(write([record({ id: "library", product: "library", definition: LIBRARY, target, settings: input({ name: "library", region: "eu-west-1", ...over }) })]));
    const here = library("aws", {});
    expect(here).toContain("| **Database** | On this server |");
    expect(here).toContain("Everything worth a backup is in `/var/lib/deployer/library`.");
    const made = library("aws", { database: { kind: "managed", size: "db.t4g.small" }, storage: { kind: "managed" } });
    expect(made).toContain("| Database (RDS) | `library-db` |");
    expect(made).toContain("**That is not everything: the database and the files are somewhere else.**");
    expect(made).toContain("**Not here:** the database and the files");
    expect(made).not.toContain("Everything worth a backup");
    expect(library("digitalocean", { database: { kind: "managed", size: "db-s-1vcpu-1gb" } })).toContain("https://cloud.digitalocean.com/databases");
    const google = library("gcp", { database: { kind: "managed", size: "db-custom-1-3840" }, storage: { kind: "managed" } });
    for (const part of ["Database (Cloud SQL)", "its name starts with library-db-", "its name starts with library-files-", "https://docs.cloud.google.com/sql/docs/postgres/"]) expect(google).toContain(part);
    expect(google).not.toContain("AWS");
    const tables = library("aws", { database: { kind: "dynamodb" } });
    expect(tables).toContain("Amazon DynamoDB, in tables whose names start with `library-`");
    expect(tables).toContain("| Tables (DynamoDB) |");
    for (const target of ["digitalocean", "aws", "azure", "gcp"] as const) {
      const beside = library(target, { database: { kind: "machine", engine: "mysql", size: "s", diskGb: 30 } });
      expect(beside).toMatch(/MySQL on a server of its own, `[\w-]+-db`, size `s`, with a data disk of 30 GB/);
      expect(beside).toMatch(/is on the disk `[\w-]+-db-data`, and the Deployer makes no backups of it/);
    }
    const at = { host: "10.1.1.1", port: 5432, network: { vpc: "vpc-1" } };
    const joined = all(write([record({ product: "library", definition: LIBRARY, target: "aws", settings: input({ database: { kind: "shared", engine: "postgres", from: "x" } }), sharedData: { ...at, from: "x", name: "git.example.com", slot: 3 } })]));
    expect(joined).toContain("PostgreSQL on the data server of `git.example.com`, at `10.1.1.1:5432`, database and user `share3`");
    expect(joined).toContain("the one of the data server it uses, vpc-1");
    const host = all(write([record({ product: "library", definition: LIBRARY, settings: input({ database: { kind: "machine", engine: "postgres", size: "s", diskGb: 30 } }), share: { ...at, used: [{ slot: 1, id: "y", name: "wiki.example.com", gone: false }, { slot: 2, id: "z", name: "old.example.com", gone: true }] } })]));
    expect(host).toContain("It also holds the databases of `wiki.example.com`. Only the servers of these products");
    const own = library("digitalocean", { database: { kind: "own", engine: "mysql", host: "db.example.com", port: 3306, name: "library", username: "app", tls: true } });
    expect(own).toContain("MySQL at `db.example.com:3306`, database `library`, user `app`, with TLS");
    expect(all(write([DOCS]))).not.toContain("| **Database** |");
  });

  it("says where each one is, and how to get in and back it up", () => {
    const docs = all(write([DOCS]));
    expect(docs).toContain('KEY="$HOME/Library/Application Support/DraftMesh Deployer/deployments/docs/ssh/id_ed25519"');
    expect(docs).toContain('ssh -i "$KEY" root@203.0.113.50\n');
    expect(docs).toContain("| Data disk (volume) | `draftmesh-data` |");
    expect(docs).toContain("80 and 443: only Cloudflare; 22: closed");
    expect(docs).toContain("Example ID, issuer `https://id.example.com`, client ID `client-1`");
    const issues = all(write([ISSUES]));
    expect(issues).toContain("'sudo tar --numeric-owner --exclude=./lost+found -C /var/lib/deployer/tracker -cz .' > issues.example.com-backup.tar.gz");
    expect(issues).toContain("home?region=eu-west-1#Volumes:");
    expect(issues).toContain("/opt/deployer/tracker logs --tail 100 api");
    const own = all(write([OWN]));
    expect(own).toContain('ssh -i "$KEY" -p 2222 ada@server.example.com');
    expect(own).not.toMatch(/snapshot/i);
    expect(all(write([DEPLOYER]))).toContain("This backup opens other servers");
  });

  it("fits where the Deployer runs", () => {
    const server = all(write([DOCS], { edition: "server", home: "", platform: "linux", deployments: [{ record: DOCS, stage: "ready", folder: "/data/deployments/docs" }] }));
    expect(server).toContain("in `/data/deployments` inside its container");
    expect(server).toContain("recovery copy of that key");
    expect(server).not.toContain("$KEY");
    expect(server).not.toContain("Allow this computer");
    const windows = all(write([DOCS], { platform: "win32", home: "C:\\Users\\ada", deployments: [{ record: DOCS, stage: "ready", folder: "C:\\Users\\ada\\AppData\\Roaming\\DraftMesh Deployer\\deployments\\docs" }] }));
    expect(windows).toContain('KEY="$HOME/AppData/Roaming/DraftMesh Deployer/deployments/docs/ssh/id_ed25519"');
    expect(windows).toContain("Git Bash");
  });

  it("keeps two deployments with one address apart", () => {
    const { pages, pictures } = write([DOCS, { ...DOCS, id: "docs-2" }]);
    expect(pictures.map((p) => p.name)).toEqual(["overview.png", "docs.example.com.png", "docs.example.com-2.png"]);
    expect(pages[0]!.markdown).toContain("(deployments/docs.example.com-2.md)");
  });

  it("lets nobody else's words become links, markup or commands", () => {
    const evil = "x](https://evil.example.com) <img src=x> | `a` \n# Title";
    const definition = { ...TRACKER, name: evil, summary: evil };
    const written = write([
      { ...ISSUES, definition, accountLabel: evil, settings: { ...ISSUES.settings, project: { id: "", name: evil } } },
      { ...OWN, server: { host: "host;reboot", port: 22, user: "a'b" } },
    ]);
    const { pictures } = written;
    const markdown = all(written);
    // Between backticks nothing is markup.
    const live = markdown.replace(/(?<!\\)`[^`\n]*`/g, "");
    expect(live).toContain("evil");
    expect(live).not.toMatch(/(?<!\\)\]\(https:\/\/evil/);
    expect(live).not.toMatch(/^# Title/m);
    expect(live).not.toMatch(/(?<!\\)<img/);
    expect(markdown).toContain(`ssh -i "$KEY" 'a'\\''b@host;reboot'`);
    for (const { svg } of pictures) expect(onlyOurTags(svg)).toBe(true);
  });

  it("names the parts as Terraform does", () => {
    const main = (target: string) => readFileSync(new URL(`../../terraform/${target}/main.tf`, import.meta.url), "utf8");
    for (const target of ["digitalocean", "aws", "azure", "gcp"] as const) {
      const file = main(target);
      const names = PLACES[target].parts(record({ target, settings: input({ name: "NAME", database: { kind: "machine", engine: "postgres", size: "s", diskGb: 20 } }), webLimit: ["104.16.0.0/13"] })).map((part) => part.name).join(" ");
      for (const suffix of ["-data", "-db", "-db-data", ...(target === "gcp" ? ["-db-deny", "-web", "-deny-web", "-ssh", "-deny-ssh"] : [])]) {
        expect(file).toContain(`"\${var.name}${suffix}"`);
        expect(names).toContain(`NAME${suffix}`);
      }
    }
    expect(main("gcp")).toMatch(/priority = 900/);
  });
});

describe("asking the manager for it", () => {
  it("leaves out every secret, what is not deployed, and what has moved away", async () => {
    const secret = { client: "client-secret-value", answer: "owner-password-value", git: "git-token-value", mail: "mail-password-value" };
    const draft = record({ id: "draft", hasResources: false, applied: false, deployedDns: null, settings: input({ domain: "draft.example.com" }) });
    const moved = record({ id: "moved", deployedDns: null, settings: input({ domain: "moved.example.com" }), move: { state: "done", to: "https://deploy.example.com", id: "m", talk: "talk-key-value" } });
    const s = setup([DOCS, ISSUES, draft, moved]);
    s.secrets.set("docs", { credentials: { target: "digitalocean", token: TOKEN }, oidcClientSecret: secret.client, gitToken: secret.git, answers: { emailPassword: secret.mail }, dns: { cloudflare: { provider: "cloudflare", token: DNS_TOKEN } } });
    s.secrets.set("issues", { answers: { password: secret.answer } });
    const result = await s.manager.documentation();
    if (!result.ok) throw new Error(result.error.title);
    const everything = JSON.stringify(result.value);
    for (const value of [...Object.values(secret), TOKEN, DNS_TOKEN, PRIVATE_KEY, "talk-key-value", "answer@example.com", "AKIAEXAMPLEUSER"]) expect(everything).not.toContain(value);
    expect(everything).not.toContain("draft.example.com");
    expect(result.value.pages[0]!.markdown).toContain("since they moved: moved.example.com at https://deploy.example.com");
    expect(result.value.pages[0]!.markdown).toContain("It describes 2 deployments");
  });

  it("refuses while there is nothing to describe", async () => {
    expect(await setup([record({ hasResources: false, applied: false })]).manager.documentation()).toMatchObject({ ok: false, error: { title: "There is nothing to document yet." } });
  });
});

describe("the file people save", () => {
  it("is a folder with the pages and the pictures that they show", async () => {
    const written = write([DOCS]);
    const files = unzipSync(await packDocumentation(written, async ({ name }) => new TextEncoder().encode(name)));
    expect(Object.keys(files)).toEqual(["deployments-2026-12-31/deployments.md", "deployments-2026-12-31/deployments/docs.example.com.md", "deployments-2026-12-31/images/overview.png", "deployments-2026-12-31/images/docs.example.com.png"]);
    expect(strFromU8(files["deployments-2026-12-31/deployments.md"]!)).toBe(written.pages[0]!.markdown);
  });
});
