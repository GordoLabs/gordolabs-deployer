// Turning machines and databases off and on, against providers that take a while.
import { describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import type { PowerContext, SavedResource, StoredCredentials } from "../../src/shared/internal";
import type { TargetId } from "../../src/shared/contract";
import { createTargets } from "../../src/targets";
import type { AwsClients } from "../../src/targets/aws";
import { context, failure, fakeFetch, settings } from "./helpers";

function power(target: TargetId, credentials: StoredCredentials, resources: Record<string, SavedResource>, onWait: () => void = () => undefined) {
  const notes: string[] = [];
  const waits: number[] = [];
  const ctx: PowerContext = {
    ...context(target, credentials, { settings: settings({ region: "us-east-1", zone: "us-central1-a" }) }), resources,
    wait: async (ms) => (waits.push(ms), onWait()), note: (text) => void notes.push(text),
  };
  return { ctx, notes, waits };
}

it("leaves the user's own server alone", () => expect(createTargets({}).server.power).toBeNull());

describe("DigitalOcean", () => {
  const credentials = { target: "digitalocean", token: "not-a-real-token" } as const;
  const both = { "digitalocean_droplet.this": { id: "1", name: "docs" }, "digitalocean_droplet.data_server[0]": { id: "2", name: "docs-db" } };

  /** `deaf`: does not react to a shutdown. */
  function cloud({ deaf = false, gone = false } = {}) {
    const state: Record<string, string> = { 1: "active", 2: "active" };
    const acts: string[] = [];
    const fetchFn = fakeFetch({});
    fetchFn.mockImplementation(async (input, init) => {
      const [, id, action] = /droplets\/(\d+)(\/actions)?$/.exec(new URL(String(input)).pathname)!;
      if (gone) return new Response("{}", { status: 404 });
      if (!action) return new Response(JSON.stringify({ droplet: { status: state[id!] } }));
      const { type } = JSON.parse(String(init!.body)) as { type: string };
      acts.push(`${type} ${id}`);
      if (type === "power_on") state[id!] = "active";
      else if (!deaf || type === "power_off") state[id!] = "off";
      return new Response("{}", { status: 201 });
    });
    return { power: createTargets({ fetchFn }).digitalocean.power!, acts };
  }

  it("shuts the server down before its database, and starts them the other way round", async () => {
    const { power: p, acts } = cloud();
    const { ctx, waits } = power("digitalocean", credentials, both);
    await p.off(ctx);
    expect(acts).toEqual(["shutdown 1", "shutdown 2"]);
    await p.off(ctx);
    expect(acts).toHaveLength(2);
    expect(waits).toHaveLength(2);
    await p.on(ctx);
    expect(acts.slice(2)).toEqual(["power_on 2", "power_on 1"]);
    expect(p.deletes).toEqual(["digitalocean_droplet.this", "digitalocean_droplet.data_server[0]"]);
  });

  it("cuts the power of a server that does not shut down", async () => {
    const { power: p, acts } = cloud({ deaf: true });
    await p.off(power("digitalocean", credentials, { "digitalocean_droplet.this": both["digitalocean_droplet.this"] }).ctx);
    expect(acts).toEqual(["shutdown 1", "power_off 1"]);
  });

  it("has nothing to do for a server that is gone, and stops when the app closes", async () => {
    const { ctx } = power("digitalocean", credentials, both);
    await cloud({ gone: true }).power.off(ctx);
    await cloud({ gone: true }).power.on(ctx);
    const closing = power("digitalocean", credentials, both, () => { throw new Error("closed"); });
    const { power: p, acts } = cloud({ deaf: true });
    await expect(p.off(closing.ctx)).rejects.toThrow("closed");
    expect(acts).toEqual(["shutdown 1"]);
  });
});

describe("AWS", () => {
  const credentials = { target: "aws", kind: "keys", accessKeyId: "id", secretAccessKey: "not-a-secret" } as const;
  const all = {
    "aws_instance.this": { id: "i-1", name: "i-1" }, "aws_instance.data_server[0]": { id: "i-2", name: "i-2" }, "aws_db_instance.this[0]": { id: "db-X", name: "docs-db" },
  };

  function cloud(state: Record<string, string> = { "i-1": "running", "i-2": "running", "docs-db": "available" }, refuses?: string) {
    const acts: string[] = [];
    /** What a state turns into by itself. */
    const next: Record<string, string> = { stopping: "stopped", pending: "running", starting: "available", "backing-up": "available" };
    const tick = (): void => { for (const id of Object.keys(state)) state[id] = next[state[id]!] ?? state[id]!; };
    const send = async (command: { constructor: { name: string }; input: { InstanceIds?: string[]; DBInstanceIdentifier?: string } }): Promise<unknown> => {
      const name = command.constructor.name.replace(/Command$/, "");
      const id = command.input.InstanceIds?.[0] ?? command.input.DBInstanceIdentifier!;
      if (name === "DescribeInstances") {
        if (!state[id]) throw Object.assign(new Error("gone"), { name: "InvalidInstanceID.NotFound" });
        return { Reservations: [{ Instances: [{ State: { Name: state[id] } }] }] };
      }
      if (name === "DescribeDBInstances") {
        if (!state[id]) throw Object.assign(new Error("gone"), { name: "DBInstanceNotFoundFault" });
        return { DBInstances: [{ DBInstanceStatus: state[id] }] };
      }
      if (refuses) throw Object.assign(new Error("no"), { name: refuses });
      acts.push(`${name} ${id}`);
      state[id] = name.startsWith("Stop") ? "stopping" : name === "StartInstances" ? "pending" : "starting";
      return {};
    };
    const client = (() => ({ send })) as never;
    const awsClients: AwsClients = { ec2: client, rds: client, route53: client, sts: client };
    return { power: createTargets({ awsClients }).aws.power!, acts, tick, state };
  }

  it("stops the servers and then the database, and starts them the other way round", async () => {
    const c = cloud();
    const { ctx } = power("aws", credentials, all, c.tick);
    await c.power.off(ctx);
    expect(c.acts).toEqual(["StopInstances i-1", "StopInstances i-2", "StopDBInstance docs-db"]);
    // Still on its way down: a start has to wait for that.
    c.state["docs-db"] = "stopping";
    await c.power.on(ctx);
    expect(c.acts.slice(3)).toEqual(["StartDBInstance docs-db", "StartInstances i-2", "StartInstances i-1"]);
    expect(c.state).toEqual({ "i-1": "running", "i-2": "running", "docs-db": "available" });
    expect(c.power.deletes).toEqual([]);
  });

  it("does not touch DynamoDB tables, or the key to them", async () => {
    const c = cloud();
    const { ctx } = power("aws", credentials, {
      "aws_instance.this": all["aws_instance.this"], 'aws_dynamodb_table.this["items"]': { id: "docs-items", name: "docs-items" }, "aws_iam_user.tables[0]": { id: "u", name: "u" }, "aws_iam_access_key.tables[0]": { id: "k", name: "k" },
    }, c.tick);
    await c.power.off(ctx);
    await c.power.keepOff!(ctx);
    await c.power.on(ctx);
    await c.power.beforeDelete!(ctx);
    expect(c.acts).toEqual(["StopInstances i-1", "StartInstances i-1"]);
  });

  it("waits for a backup to end, and stops a database again that AWS has started", async () => {
    const c = cloud({ "i-1": "stopped", "docs-db": "backing-up" });
    const { ctx } = power("aws", credentials, { "aws_instance.this": all["aws_instance.this"], "aws_db_instance.this[0]": all["aws_db_instance.this[0]"] }, c.tick);
    await c.power.keepOff!(ctx);
    expect(c.acts).toEqual(["StopDBInstance docs-db"]);
    await c.power.keepOff!(ctx);
    expect(c.acts).toHaveLength(1);
    await c.power.beforeDelete!(ctx);
    expect(c.acts).toEqual(["StopDBInstance docs-db", "StartDBInstance docs-db"]);
  });

  it("says when something is gone, when AWS has no server left, and when it takes too long", async () => {
    const c = cloud({});
    expect((await failure(c.power.on(power("aws", credentials, { "aws_instance.this": all["aws_instance.this"] }).ctx), ["not-a-secret"])).user.title).toMatch(/no longer in your AWS account/);
    const full = cloud({ "i-1": "stopped" }, "InsufficientInstanceCapacity");
    expect((await failure(full.power.on(power("aws", credentials, { "aws_instance.this": all["aws_instance.this"] }).ctx), ["not-a-secret"])).user.title).toMatch(/no free server/);
    const stuck = cloud({ "i-1": "running" });
    expect((await failure(stuck.power.off(power("aws", credentials, { "aws_instance.this": all["aws_instance.this"] }).ctx), ["not-a-secret"])).user.title).toMatch(/in time/);
  });
});

describe("Google Cloud", () => {
  const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  const credentials = { target: "gcp", serviceAccountJson: JSON.stringify({ type: "service_account", project_id: "my-project-id", private_key_id: "k", private_key: privateKey, client_email: "deployer@example.com" }) } as const;
  const machine = { "google_compute_instance.this": { id: "projects/x", name: "docs" } };
  const PATH = "/compute/v1/projects/my-project-id/zones/us-central1-a/instances/docs";

  it("stops and starts the machine by its name and zone", async () => {
    let status = "RUNNING";
    const fetchFn = fakeFetch({
      "POST /token": { body: { access_token: "fake" } }, [`GET ${PATH}`]: () => ({ body: { status } }),
      [`POST ${PATH}/stop`]: () => (status = "STOPPING", {}), [`POST ${PATH}/start`]: () => (status = "STAGING", {}),
    });
    const p = createTargets({ fetchFn }).gcp.power!;
    const { ctx } = power("gcp", credentials, machine, () => { status = status === "STOPPING" ? "TERMINATED" : status === "STAGING" ? "RUNNING" : status; });
    await p.off(ctx);
    expect(status).toBe("TERMINATED");
    await p.on(ctx);
    expect(status).toBe("RUNNING");
  });

  it("says when the machine is gone", async () => {
    const fetchFn = fakeFetch({ "POST /token": { body: { access_token: "fake" } } });
    expect((await failure(createTargets({ fetchFn }).gcp.power!.on(power("gcp", credentials, machine).ctx), [privateKey])).user.title).toMatch(/no longer in your Google Cloud account/);
  });
});
