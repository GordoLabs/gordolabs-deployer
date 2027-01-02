// The Terraform configurations, read as text and YAML: no Docker, no Terraform.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { MACHINE_AT } from "../../src/main/view";

const REPO_ROOT = resolve(__dirname, "../..");
const readRepoFile = (file: string) => readFileSync(join(REPO_ROOT, file), "utf8");

interface Service {
  image?: string;
  ports?: unknown[];
  volumes?: string[];
  env_file?: string[];
  environment?: Record<string, string>;
}
interface Compose {
  services: Record<string, Service>;
  volumes?: Record<string, unknown>;
}

const TF = "terraform";
const FILES = `${TF}/modules/bootstrap/files`;
/** The runnable configurations: every folder beside the shared module. */
const ROOTS = readdirSync(join(REPO_ROOT, TF), { withFileTypes: true })
  .filter((e) => e.isDirectory() && e.name !== "modules")
  .map((e) => e.name);

const compose = parse(readRepoFile(`${FILES}/docker-compose.yml`)) as Compose;
const bootstrap = readRepoFile(`${FILES}/bootstrap.sh`);
const moduleMain = readRepoFile(`${TF}/modules/bootstrap/main.tf`);

describe("the bootstrap module", () => {
  it("runs DraftMesh behind Caddy, which has the only open ports", () => {
    expect(Object.keys(compose.services).sort()).toEqual(["caddy", "draftmesh"]);
    expect(compose.services.caddy!.ports).toEqual(["80:80", "443:443", "443:443/udp"]);
  });

  it("draftmesh: no ports, the https public origin, the trusted proxy, set after the env file", () => {
    const dm = compose.services.draftmesh!;
    expect(dm.ports).toBeUndefined();
    expect(dm.environment!.DRAFTMESH_PUBLIC_ORIGIN).toMatch(/^https:\/\/\$\{DRAFTMESH_DOMAIN[^}]*\}$/);
    expect(dm.environment!.DRAFTMESH_TRUSTED_PROXY).toBe("true");
    expect(dm.env_file).toEqual(["draftmesh.env"]);
  });

  it("keeps every container's state under DRAFTMESH_DATA_DIR, so it sits on the data disk", () => {
    const state = Object.values(compose.services)
      .flatMap((s) => s.volumes ?? [])
      .filter((v) => !v.startsWith("./"));
    expect(state.length).toBe(3);
    for (const v of state) expect(v).toMatch(/^\$\{DRAFTMESH_DATA_DIR:\?\}\//);
    expect(compose.volumes).toBeUndefined();
  });

  it("the module refuses the settings the deployment owns, and writes the env files owner-only", () => {
    const variables = readRepoFile(`${TF}/modules/bootstrap/variables.tf`);
    for (const key of Object.keys(compose.services.draftmesh!.environment!)) expect(variables).toContain(`"${key}"`);
    expect(moduleMain).toMatch(/name = "\.env", mode = "0600"/);
    expect(moduleMain).toMatch(/name = "draftmesh\.env", mode = "0600"/);
  });

  it("bootstrap.sh formats the data disk only when the probe finds it empty", () => {
    expect(bootstrap.match(/mkfs/g)).toHaveLength(1);
    expect(bootstrap).toMatch(/blkid -p "\$DM_DATA_DEVICE"[^\n]*\|\| probe=\$\?/);
    expect(bootstrap).toMatch(/^\s*2\) [^\n]*\n\s*mkfs\.ext4 /m);
  });
});

describe("another product than DraftMesh", () => {
  const install = readRepoFile(`${FILES}/install-product.sh`);

  it("shares the disk and Docker steps, which main.tf cuts out of bootstrap.sh", () => {
    const shared = bootstrap.split("\n# 3. ")[0]!;
    expect(shared).toContain("mkfs.ext4");
    expect(shared).toContain("get.docker.com");
    expect(shared).not.toContain("docker compose up");
    expect(moduleMain).toContain('split("\\n# 3. ", file(');
    expect(moduleMain).toContain('"reverse_proxy draftmesh:4400"');
    expect(readRepoFile(`${FILES}/Caddyfile`).match(/reverse_proxy draftmesh:4400/g)).toHaveLength(1);
  });

  it("keeps the repository's token away from the product's own script", () => {
    const [download, rest] = install.split('if [ -n "${DEPLOYER_PREPARE:-}" ]');
    expect(download).toMatch(/\n\(\n[\s\S]*GIT_CONFIG_VALUE_0[\s\S]*\n\) \|\| die/);
    expect(rest).not.toMatch(/GIT_CONFIG|git-token/);
  });

  it("downloads from a SHA-256 repository into one of the same kind", () => {
    const download = install.split("git init")[0]!;
    expect(download).toContain('git ls-remote "$repository" HEAD');
    expect(download).toContain("--object-format=sha256");
    // Older versions of Git do not know the option, so an ordinary repository goes without it.
    expect(download).not.toContain("--object-format=sha1");
  });

  it.each([["DraftMesh", bootstrap], ["another product", install]])("%s: a new version is ready before the old one stops, and Caddy knows the change", (_, script) => {
    const at = ["docker compose build", "caddy reload", "docker compose up -d", "docker image rm"].map((step) => script.lastIndexOf(step));
    expect(at.every((position, i) => position > (at[i - 1] ?? 0) || (i === 0 && script === bootstrap))).toBe(true);
    expect(readRepoFile(`${FILES}/Caddyfile`)).toMatch(/^\t\tlb_try_duration 60s$/m);
  });

  it("keeps the secrets it generates on the data disk, for root only, and never replaces one", () => {
    expect(install).toContain('secrets="$DRAFTMESH_DATA_DIR/secrets.env"');
    expect(install).toContain('chmod 600 "$secrets"');
    expect(install).toMatch(/grep -q "\^\$name=" "\$secrets" \|\| echo/);
  });

  it.each(ROOTS)("%s passes the product on, and installs DraftMesh without one", (root) => {
    expect(readRepoFile(`${TF}/${root}/main.tf`)).toMatch(/^  product +=\s*var\.product$/m);
    expect(readRepoFile(`${TF}/${root}/variables.tf`)).toMatch(/^variable "product" \{[\s\S]*?^  default = null\n\}/m);
  });
});

describe("a Deployer that updates itself", () => {
  const script = readRepoFile(`${FILES}/self-update.sh`);

  it("is only set up for the Deployer, between steps that main.tf cuts out of bootstrap.sh", () => {
    expect(moduleMain).toMatch(/self_update = local\.product == null && var\.build_target == "deployer"/);
    expect(bootstrap.split("\n# 4. ")).toHaveLength(2);
    expect(bootstrap.split("\n# 4. ")[0]).toContain('install -d -o 1000');
  });

  it("gives the container no way to Docker, and only one folder to write in", () => {
    expect(moduleMain).not.toContain("docker.sock");
    expect(moduleMain).toContain('/update/status:/update/status:ro"');
    expect(script).toContain('install -d -o 1000 -g 1000 -m 700 "$dir/ask"');
  });

  it("installs nothing but the newest commit of its branch", () => {
    expect(script).toContain('if [ "$want" != "$newest" ]; then problem=moved; save idle; exit; fi');
    expect(script).toContain('docker "${build[@]}" "$repository#$newest"');
    expect(script.match(/\$want/g)).toHaveLength(1);
  });
});

describe("the configurations", () => {
  it("covers four clouds and a server you already have", () => {
    expect(ROOTS).toHaveLength(5);
    expect(ROOTS).toEqual(expect.arrayContaining(["aws", "azure", "digitalocean", "gcp", "server"]));
  });

  it.each(ROOTS)("%s uses the shared bootstrap module", (root) => {
    expect(readRepoFile(`${TF}/${root}/main.tf`)).toContain('source = "../modules/bootstrap"');
    expect(readRepoFile(`${TF}/README.md`)).toContain(`[\`${root}/\`](${root})`);
  });

  it.each(ROOTS.filter((root) => root !== "server"))("%s: another script leaves the server alone, and the Deployer knows that it is due", (root) => {
    const main = readRepoFile(`${TF}/${root}/main.tf`);
    expect(main).toMatch(/^resource "terraform_data" "install" \{\n  input = sha256\(/m);
    expect(readRepoFile(`${TF}/${root}/outputs.tf`)).toMatch(/^output "install_script" \{\n(  .*\n)*?  sensitive +=\s*true/m);
    const machine = MACHINE_AT[root as keyof typeof MACHINE_AT]!.split(".");
    const block = main.split(`\nresource "${machine[0]}" "${machine[1]}" {\n`)[1]!.split("\n}\n")[0]!;
    // Google runs the script at every start, so that one has to be the newest.
    if (root === "gcp") expect(block).toMatch(/metadata +=[^\n]*\n?[^\n]*startup-script/);
    else expect(block).toMatch(/ignore_changes = \[[^\]]*(user_data|custom_data)\]/);
    expect(block).not.toMatch(/^ *metadata_startup_script/m);
  });

  it("gcp: closing SSH to others is opt-in", () => {
    expect(readRepoFile(`${TF}/gcp/variables.tf`)).toMatch(/^variable "close_other_ssh" \{\n[^}]*default\s*= false\n\}/m);
  });
});
