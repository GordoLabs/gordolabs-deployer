import { answerErrors, DRAFTMESH, infoOf, sentence, type Product } from "../products";
import type { FieldErrors, SettingsInput, TargetId } from "../shared/contract";
import { ENGINES, hasDataServer, MANAGED_DATABASE, MANAGED_STORAGE } from "../shared/data-services";
import type { TargetAdapter } from "../shared/internal";
import { awsTarget, type AwsClients } from "./aws";
import { azureTarget } from "./azure";
import { digitalOceanTarget } from "./digitalocean";
import { gcpTarget } from "./gcp";
import { serverTarget } from "./server";
import { networksError, validateShared } from "./validate";

export { listAwsProfiles } from "./aws-profiles";
export { extraEnv } from "./validate";
export type { AwsClients } from "./aws";

export interface TargetDeps {
  fetchFn?: typeof fetch;
  awsClients?: AwsClients;
}

export function createTargets(deps: TargetDeps = {}): Record<TargetId, TargetAdapter> {
  const fetchFn = deps.fetchFn ?? fetch;
  return {
    digitalocean: digitalOceanTarget(fetchFn),
    aws: awsTarget(deps.awsClients),
    azure: azureTarget(fetchFn),
    gcp: gcpTarget(fetchFn),
    server: serverTarget(),
  };
}

const validators = createTargets();

/** Everything wrong with the settings, by field; empty when they can be saved. */
export function validateSettings(target: TargetId, input: SettingsInput, product: Product = DRAFTMESH): FieldErrors {
  const { signIn, networks: hasNetworks, customImage, email, database, storage } = infoOf(product);
  const networks = hasNetworks ? networksError(input.allowedNetworks) : null;
  const { kind } = input.signIn;
  // A product that can't use one never hears of it: see envFor.
  const engine = input.database && "engine" in input.database ? input.database.engine : "postgres";
  return {
    ...validateShared({ ...input, database: database && input.database, storage: storage && input.storage }), ...validators[target].validate(input), ...answerErrors(product, input),
    ...(email?.required && !input.email ? { email: `${sentence(product.name)} does not work without email. Choose a mail service.` } : {}),
    ...(!database || !input.database ? {}
      : input.database.kind === "dynamodb" ? (!database.dynamodb ? { database: `${sentence(product.name)} does not work with DynamoDB.` } : target !== "aws" ? { database: "The app can only make DynamoDB tables for a server at AWS." } : {})
      : !database.engines.includes(engine) ? { database: `${sentence(product.name)} does not work with ${ENGINES[engine].name}.` }
        : input.database.kind === "managed" && !MANAGED_DATABASE[target] ? { database: "The app can't make a managed database here." }
          : input.database.kind === "machine" && !hasDataServer(target) ? { database: "The app can't make a data server here." } : {}),
    ...(storage && input.storage?.kind === "managed" && !MANAGED_STORAGE[target] ? { storage: "The app can't make file storage here." } : {}),
    ...(networks ? { allowedNetworks: networks } : {}),
    ...((kind === "builtin" ? signIn.builtin : kind === "oidc" ? signIn.oidc : signIn.workos) ? {} : { signIn: `Choose one of the ways to sign in that ${product.name} has.` }),
    ...(input.image.kind === "custom" && !customImage ? { image: `${product.name} is always built from its repository.` } : {}),
  };
}
