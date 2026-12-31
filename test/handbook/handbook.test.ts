import { readFileSync } from "node:fs";
import { unzipSync, strFromU8 } from "fflate";
import { describe, expect, it } from "vitest";
import { writeHandbook, type HandbookInput } from "../../src/handbook";
import { PLACES } from "../../src/handbook/places";
import { packDocumentation } from "../../src/renderer/save-documentation";
import type { DeploymentRecord } from "../../src/shared/internal";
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

/** Words from outside may only be text: no tag appears that the drawing has not made. */
const onlyOurTags = (svg: string): boolean =>
  [...svg.matchAll(/<\/?([a-z]+)/gi)].every(([, tag]) => ["svg", "title", "defs", "marker", "path", "rect", "text", "polyline"].includes(tag!));

describe("the documentation", () => {
  it("describes every deployment, each with its picture", () => {
    const { name, markdown, pictures } = write([ISSUES, OWN, DOCS, DEPLOYER]);
    expect(name).toBe("deployments-2026-12-31");
    expect(pictures.map((p) => p.name)).toEqual(["overview.png", "deploy.example.com.png", "docs.example.com.png", "issues.example.com.png", "wiki.example.com.png"]);
    for (const picture of pictures) expect(markdown).toContain(`(images/${picture.name})`);
    expect(markdown).toContain("[docs.example.com](#docsexamplecom)");
    expect(markdown).toContain("## docs.example.com");
  });

  it("says where each one is, and how to get in and back it up", () => {
    const docs = write([DOCS]).markdown;
    expect(docs).toContain('KEY="$HOME/Library/Application Support/DraftMesh Deployer/deployments/docs/ssh/id_ed25519"');
    expect(docs).toContain('ssh -i "$KEY" root@203.0.113.50\n');
    expect(docs).toContain("| Data disk (volume) | `draftmesh-data` |");
    expect(docs).toContain("80 and 443: only Cloudflare; 22: closed");
    expect(docs).toContain("Example ID, issuer `https://id.example.com`, client ID `client-1`");
    const issues = write([ISSUES]).markdown;
    expect(issues).toContain("'sudo tar --numeric-owner --exclude=./lost+found -C /var/lib/deployer/tracker -cz .' > issues.example.com-backup.tar.gz");
    expect(issues).toContain("home?region=eu-west-1#Volumes:");
    expect(issues).toContain("/opt/deployer/tracker logs --tail 100 api");
    const own = write([OWN]).markdown;
    expect(own).toContain('ssh -i "$KEY" -p 2222 ada@server.example.com');
    expect(own).not.toMatch(/snapshot/i);
    expect(write([DEPLOYER]).markdown).toContain("This backup opens other servers");
  });

  it("fits where the Deployer runs", () => {
    const server = write([DOCS], { edition: "server", home: "", platform: "linux", deployments: [{ record: DOCS, stage: "ready", folder: "/data/deployments/docs" }] }).markdown;
    expect(server).toContain("in `/data/deployments` inside its container");
    expect(server).toContain("recovery copy of that key");
    expect(server).not.toContain("$KEY");
    expect(server).not.toContain("Allow this computer");
    const windows = write([DOCS], { platform: "win32", home: "C:\\Users\\ada", deployments: [{ record: DOCS, stage: "ready", folder: "C:\\Users\\ada\\AppData\\Roaming\\DraftMesh Deployer\\deployments\\docs" }] }).markdown;
    expect(windows).toContain('KEY="$HOME/AppData/Roaming/DraftMesh Deployer/deployments/docs/ssh/id_ed25519"');
    expect(windows).toContain("Git Bash");
  });

  it("keeps two deployments with one address apart", () => {
    const { markdown, pictures } = write([DOCS, { ...DOCS, id: "docs-2" }]);
    expect(pictures.map((p) => p.name)).toEqual(["overview.png", "docs.example.com.png", "docs.example.com-2.png"]);
    expect(markdown).toContain("(#docsexamplecom-2)");
  });

  it("lets nobody else's words become links, markup or commands", () => {
    const evil = "x](https://evil.example.com) <img src=x> | `a` \n# Title";
    const definition = { ...TRACKER, name: evil, summary: evil };
    const { markdown, pictures } = write([
      { ...ISSUES, definition, accountLabel: evil, settings: { ...ISSUES.settings, project: { id: "", name: evil } } },
      { ...OWN, server: { host: "host;reboot", port: 22, user: "a'b" } },
    ]);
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
    for (const target of ["digitalocean", "aws", "gcp"] as const) {
      const file = main(target);
      const names = PLACES[target].parts(record({ target, settings: input({ name: "NAME" }), webLimit: ["104.16.0.0/13"] })).map((part) => part.name).join(" ");
      for (const suffix of ["-data", ...(target === "gcp" ? ["-web", "-deny-web", "-ssh", "-deny-ssh"] : [])]) {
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
    const all = JSON.stringify(result.value);
    for (const value of [...Object.values(secret), TOKEN, DNS_TOKEN, PRIVATE_KEY, "talk-key-value", "answer@example.com", "AKIAEXAMPLEUSER"]) expect(all).not.toContain(value);
    expect(all).not.toContain("draft.example.com");
    expect(result.value.markdown).toContain("since they moved: moved.example.com at https://deploy.example.com");
    expect(result.value.markdown).toContain("It describes 2 deployments");
  });

  it("refuses while there is nothing to describe", async () => {
    expect(await setup([record({ hasResources: false, applied: false })]).manager.documentation()).toMatchObject({ ok: false, error: { title: "There is nothing to document yet." } });
  });
});

describe("the file people save", () => {
  it("is a folder with the Markdown and the pictures that it shows", async () => {
    const written = write([DOCS]);
    const files = unzipSync(await packDocumentation(written, async ({ name }) => new TextEncoder().encode(name)));
    expect(Object.keys(files)).toEqual(["deployments-2026-12-31/deployments.md", "deployments-2026-12-31/images/overview.png", "deployments-2026-12-31/images/docs.example.com.png"]);
    expect(strFromU8(files["deployments-2026-12-31/deployments.md"]!)).toBe(written.markdown);
  });
});
