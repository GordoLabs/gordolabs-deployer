import { spawnSync } from "node:child_process";
import { PassThrough, Readable, type Writable } from "node:stream";
import { text } from "node:stream/consumers";
import { expect, it } from "vitest";
import { outsideOf } from "../../src/engine/backups";
import { parseProduct } from "../../src/products";
import { databaseValues } from "../../src/shared/data-services";
import { DATABASE_ENGINES } from "../../src/shared/contract";
import type { BackupContents, ExecOptions, ExecResult, SshTarget } from "../../src/shared/internal";
import { createCopier, readSettings, unfill } from "../../src/ssh/copier";
import { input, TRACKER_FILE } from "../main/fakes";

const PASSWORD = "p@ss/w:rd%1$x";
const own = { kind: "own" as const, engine: "postgres" as const, host: "10.1.2.3", port: 5433, name: "share3", username: "share3", tls: true };

it.each([
  ["one address", { U: "{url}?sslmode={sslmode}&limit=10" }],
  ["single values", { H: "{host}:{port}", N: "{name}", A: "{username}", P: "{password}", T: "{tls}" }],
  ["an address of its own", { U: "{engine}://{username}:x@{host}:{port}/{name}", P: "{password}" }],
])("reads the values of a database back from %s", (_how, templates) => {
  const values = databaseValues(own, PASSWORD);
  const filled = Object.fromEntries(Object.entries(templates).map(([key, t]) => [key, t.replace(/\{(\w+)\}/g, (_, name: string) => values[name]!)]));
  expect(unfill(templates, readSettings(Object.entries(filled).map(([k, v]) => `${k}='${v}'\n`).join("")))).toMatchObject({ host: "10.1.2.3", port: "5433", name: "share3", username: "share3", password: PASSWORD });
});

const product = parseProduct({ ...TRACKER_FILE, database: { engines: [...DATABASE_ENGINES], env: { DATABASE_URL: "{url}" } }, storage: { env: { B: "{bucket}", K: "{accessKeyId}", S: "{secretAccessKey}", R: "{region}", E: "{endpoint}" } } });
const target = {} as SshTarget;
function server(answers: Partial<ExecResult>[], engine: (typeof DATABASE_ENGINES)[number] = "postgres", endpoint = "https://s3.us-east-1.amazonaws.com") {
  const ran: { command: string; script: string }[] = [];
  const url = databaseValues({ ...own, engine }, PASSWORD).url;
  return {
    ran,
    copier: createCopier({
      async exec(_target, command: string, options: ExecOptions = {}) {
        if (command.includes(" cat ")) return { code: 0, stderr: "", stdout: `DATABASE_URL='${url}'\nB='files'\nK='AKIAEXAMPLE'\nS='example-storage-key'\nR='us-east-1'\nE='${endpoint}'\n` };
        ran.push({ command, script: options.input ? await text(options.input) : "" });
        (options.output as Writable | undefined)?.end("data");
        return { code: 0, stdout: "", stderr: "", ...answers.shift() };
      },
    }),
  };
}
const contents = (over: Parameters<typeof input>[0] = {}): BackupContents => {
  const settings = input(over);
  return { format: 1, product: "tracker", productName: "Tracker", domain: "docs.example.com", target: "digitalocean", createdAt: "2026-01-02T03:04:05.000Z", repository: "https://github.com/example-org/tracker", branch: "main", commit: null, settings, ...outsideOf(settings) };
};
const signal = new AbortController().signal;
/** Without running it. */
const isScript = (script: string): void => expect(spawnSync("bash", ["-n"], { input: script, encoding: "utf8" })).toMatchObject({ status: 0, stderr: "" });

it.each([
  ["AWS", "https://s3.us-east-1.amazonaws.com"], ["GCS", "https://storage.googleapis.com"], ["Other", "https://s3.example.com"], ["Other", "https://storage.googleapis.com.example.com"],
])("tells rclone that it is %s at %s, because each signs its requests in its own way", async (provider, endpoint) => {
  const { copier, ran } = server([], "postgres", endpoint);
  await copier.backUp({ ssh: target, product, contents: contents({ storage: { kind: "managed" } }), keepStopped: false, out: new PassThrough(), signal });
  const files = Array.from(ran[0]!.script.matchAll(/[A-Za-z0-9+/]{40,}={0,2}/g), ([text]) => Buffer.from(text, "base64").toString()).join("") + ran[0]!.script;
  expect(files).toContain(`RCLONE_CONFIG_S3_PROVIDER=${provider}\n`);
});

it.each(DATABASE_ENGINES)("copies and restores with %s and a bucket, and shows no password to other programs", async (engine) => {
  const { copier, ran } = server([], engine);
  const all = contents({ database: { kind: "machine", engine, size: "s", diskGb: 20 }, storage: { kind: "managed" } });
  expect(await copier.backUp({ ssh: target, product, contents: all, keepStopped: false, out: new PassThrough(), signal })).toEqual({ running: true, problem: null });
  await copier.restore({ ssh: target, product, contents: all, source: Readable.from(["x"]), signal });
  const [backUp, send, restore] = ran;
  for (const { script } of [backUp!, restore!]) {
    isScript(script);
    for (const secret of [PASSWORD, encodeURIComponent(PASSWORD), "example-storage-key"]) expect(script).not.toContain(secret);
  }
  for (const { command } of ran) expect(command).not.toMatch(/example-storage-key|p@ss/);
  expect(send!.command).toContain("/.deployer-backup");
  // The certificates belong to one server.
  expect(backUp!.script).toContain("--exclude=./caddy");
  expect(restore!.script).toContain("! -name caddy");
});

it("leaves out what is not elsewhere", async () => {
  const { copier, ran } = server([]);
  await copier.backUp({ ssh: target, product, contents: contents(), keepStopped: true, out: new PassThrough(), signal });
  isScript(ran[0]!.script);
  expect(ran[0]!.script).not.toContain("docker run");
});

it("says what went wrong without the password, and whether the product runs", async () => {
  const all = contents({ database: { kind: "managed", size: "s" } });
  const { copier } = server([{ code: 1, stderr: `connecting as ${PASSWORD}\nfailed` }, { code: 1, stderr: "deployer-backup: not running" }, {}]);
  const go = (keepStopped: boolean) => copier.backUp({ ssh: target, product, contents: all, keepStopped, out: new PassThrough(), signal });
  const first = await go(false);
  expect(first).toMatchObject({ running: true, problem: { user: { title: "The data of Example Tracker could not be copied." } } });
  expect(first.problem!.user.detail).toContain("connecting as …");
  expect(await go(false)).toMatchObject({ running: false });
  expect(await go(true)).toEqual({ running: false, problem: null });
});

it("touches nothing when it can't tell how the product reaches its database", async () => {
  const other = { ...product, database: { ...product.database!, env: { OTHER: "{url}" } } };
  const { copier, ran } = server([]);
  await expect(copier.backUp({ ssh: target, product: other, contents: contents({ database: { kind: "managed", size: "s" } }), keepStopped: false, out: new PassThrough(), signal })).rejects.toThrow("could not find out");
  expect(ran).toEqual([]);
});
