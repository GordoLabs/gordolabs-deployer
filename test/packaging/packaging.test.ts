import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const APP = path.resolve(__dirname, "../..");
const read = (file: string) => readFileSync(path.join(APP, file), "utf8");

interface Resource { from: string; to: string; filter?: string[] }
interface BuilderConfig {
  publish: unknown;
  files: string[];
  extraResources: Resource[];
  directories: { output: string; buildResources: string };
  electronFuses: Record<string, boolean>;
  mac: { icon: string };
  win: { icon: string };
  linux: { icon: string };
  nsis: { deleteAppDataOnUninstall: boolean };
}
const config = parse(read("electron-builder.yml")) as BuilderConfig;

describe("electron-builder.yml", () => {
  it("never publishes", () => {
    expect(config).toHaveProperty("publish", null);
    expect(read("scripts/package.mjs")).toContain('"--publish", "never"');
  });

  it("packs the bundle and nothing from node_modules", () => {
    expect(config.files).toEqual(["dist/**", "package.json", "!**/node_modules/**"]);
    const pkg = JSON.parse(read("package.json")) as Record<string, unknown>;
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.main).toBe("dist/main.cjs");
  });

  it("ships the Terraform templates without anyone's settings, state or downloads", () => {
    const terraform = config.extraResources.find((r) => r.to === "terraform");
    expect(path.resolve(APP, terraform!.from)).toBe(path.join(APP, "terraform"));
    expect(terraform!.filter).toEqual(expect.arrayContaining([
      "**/*", "!**/.terraform*", "!**/.terraform*/**", "!**/*.tfstate*", "!**/*.tfvars", "!**/*.tfvars.json", "!**/*_override.tf",
    ]));
    expect(config.extraResources.find((r) => r.to === "locks")).toEqual({ from: "locks", to: "locks" });
  });

  it("keeps the deployments when the app is uninstalled", () => {
    expect(config.nsis.deleteAppDataOnUninstall).toBe(false);
  });

  it("turns off the ways to run other code as the app", () => {
    expect(config.electronFuses).toEqual({
      runAsNode: false,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      onlyLoadAppFromAsar: true,
    });
  });

  it("names icons that exist, and an output folder git ignores", () => {
    for (const { icon } of [config.mac, config.win, config.linux]) {
      expect(existsSync(path.join(APP, config.directories.buildResources, icon)), icon).toBe(true);
    }
    expect(config.directories.output).toBe("release");
    expect(read(".gitignore").split("\n")).toContain("/release/");
  });
});

describe("the repository around it", () => {
  it("does not approve Electron's install script", () => {
    const pnpm = (JSON.parse(read("package.json")) as { pnpm?: Record<string, unknown> }).pnpm ?? {};
    expect(JSON.stringify([pnpm.onlyBuiltDependencies ?? [], pnpm.allowBuilds ?? {}])).not.toContain("electron");
    expect(pnpm.dangerouslyAllowAllBuilds ?? false).toBe(false);
  });

  it("checks the templates out with LF line endings everywhere", () => {
    const file = "terraform/modules/bootstrap/files/bootstrap.sh";
    const attributes = execFileSync("git", ["check-attr", "text", "eol", "--", file], { cwd: APP, encoding: "utf8" });
    expect(attributes).toContain("text: set");
    expect(attributes).toContain("eol: lf");
  });
});

describe("build.mjs", () => {
  const commitFor = (value: string) =>
    execFileSync(process.execPath, ["--input-type=module", "-e",
      `import { releaseCommit } from ${JSON.stringify(path.join(APP, "build.mjs"))}; process.stdout.write(releaseCommit());`,
    ], { cwd: APP, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, DRAFTMESH_RELEASE_COMMIT: value } });

  it("gives the preload script nothing that Electron's sandbox lacks", () => {
    const outDir = mkdtempSync(path.join(tmpdir(), "deployer-bundle-"));
    try {
      execFileSync(process.execPath, ["--input-type=module", "-e",
        `import { bundle } from ${JSON.stringify(path.join(APP, "build.mjs"))}; await bundle(${JSON.stringify({ outDir, commit: "0".repeat(40) })});`,
      ], { cwd: APP, stdio: "pipe" });
      const exposed: Record<string, Record<string, unknown>> = {};
      const electron = { contextBridge: { exposeInMainWorld: (name: string, api: Record<string, unknown>) => (exposed[name] = api) }, ipcRenderer: {} };
      const sandbox = {
        module: { exports: {} },
        require: (name: string) => {
          if (name !== "electron") throw new Error(`module not found: ${name}`);
          return electron;
        },
      };
      runInNewContext(readFileSync(path.join(outDir, "preload.cjs"), "utf8"), sandbox);
      expect(Object.keys(exposed.deployer!)).toEqual(expect.arrayContaining(["list", "create", "source", "onChange", "onRemoved"]));
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it("takes a full commit id from the environment and refuses anything else", () => {
    const commit = "0123456789".repeat(4);
    expect(commitFor(commit)).toBe(commit);
    expect(() => commitFor("main")).toThrow(/40-character/);
    expect(() => commitFor(commit.slice(0, 7))).toThrow(/40-character/);
  });
});

describe("Dockerfile", () => {
  const dockerfile = read("Dockerfile");
  const deployer = dockerfile.slice(dockerfile.search(/^FROM \S+ AS deployer$/m));

  it("has the stage a Deployer looks for in a repository (src/engine/source.ts), as the last one", () => {
    expect(deployer).toMatch(/^FROM \S+ AS deployer\n/);
    expect(deployer.match(/^FROM /gm)).toHaveLength(1);
  });

  it("runs the bundle as node, with everything it keeps on /data", () => {
    expect(deployer).toMatch(/^USER node$/m);
    expect(deployer).toMatch(/^VOLUME \["\/data"\]$/m);
    expect(deployer).toContain("DRAFTMESH_DEPLOYER_DATA=/data");
    expect(deployer.trimEnd()).toMatch(/\nENTRYPOINT \["node", "\/app\/server\.cjs"\]$/);
  });

  it("pins its base image by digest, runs no install scripts and names the pnpm of package.json", () => {
    expect(dockerfile).toMatch(/^ARG NODE_IMAGE=node:\S+@sha256:[0-9a-f]{64}$/m);
    for (const install of dockerfile.match(/^RUN p?npm install.*$/gm)!) expect(install).toContain("--ignore-scripts");
    expect(dockerfile).toContain((JSON.parse(read("package.json")) as { packageManager: string }).packageManager);
  });

  it("keeps Terraform state, settings and keys out of the image", () => {
    const ignored = read(".dockerignore").split("\n");
    expect(ignored).toEqual(expect.arrayContaining(["**/.terraform", "**/*.tfstate*", "**/*.tfvars", "**/*.tfvars.json", "**/.env*", "**/*.pem", "**/*.key"]));
  });
});
