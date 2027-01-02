import { DEPLOYER_REPOSITORY } from "./release";

// Signing in to Google Cloud without a key file. The user enters these two there, so a change would lock out who connected before.
/** Google asks for an address that stands for whoever signs. It looks nothing up there, because it has the public key. */
export const GOOGLE_ISSUER = DEPLOYER_REPOSITORY;
/** Who the app is for Google. The same for every key, so that a new one needs no new permission. */
export const GOOGLE_SUBJECT = "deployer";
