import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createStore } from "../../src/engine/store";
import { createVault, openVault } from "../../src/engine/vault";
import type { DeploymentRecord, SecretBox } from "../../src/shared/internal";
import { createBox } from "../../src/web/box";

export const root = resolve(__dirname, "../..");
export const PROVIDER = 'provider["registry.terraform.io/digitalocean/digitalocean"]';
export const state = (provider = PROVIDER): string => JSON.stringify({
  version: 4, terraform_version: "1.9.0", serial: 3, lineage: "x", outputs: {}, resources: [{ mode: "managed", type: "digitalocean_droplet", name: "this", provider, instances: [] }],
});
export const box: SecretBox = createBox(Buffer.alloc(32, 7));

/** A real store with the templates of this repository. */
export const realStore = (dir: string, sealed: boolean) => createStore({
  root: join(dir, "deployments"), templatesDir: join(root, "terraform"), locksDir: join(root, "locks"), box, vault: sealed ? createVault(box) : openVault,
});

/** A deployment as it is on the app's computer once its server runs. */
export async function deployed(dir: string, record: DeploymentRecord) {
  const store = realStore(dir, false);
  await store.save(record);
  await store.keyPair(record.id);
  const path = join(store.folder(record.id), "state/terraform.tfstate");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, state());
  // What Terraform leaves between the templates must not travel.
  const inside = join(store.folder(record.id), "templates", record.target, ".terraform/providers");
  mkdirSync(inside, { recursive: true });
  writeFileSync(join(inside, "plugin"), "binary");
  return store;
}
