// How a product on a server reaches the mail service.
import type { EmailSettings } from "./contract";

/** Where Amazon SES has an SMTP endpoint: https://docs.aws.amazon.com/general/latest/gr/ses.html, as of 2026-12-31. */
export const SES_REGIONS: readonly { value: string; label: string }[] = [
  ["us-east-1", "US East (N. Virginia)"], ["us-east-2", "US East (Ohio)"], ["us-west-1", "US West (N. California)"], ["us-west-2", "US West (Oregon)"],
  ["ca-central-1", "Canada (Central)"], ["sa-east-1", "South America (São Paulo)"],
  ["eu-west-1", "Europe (Ireland)"], ["eu-west-2", "Europe (London)"], ["eu-west-3", "Europe (Paris)"], ["eu-central-1", "Europe (Frankfurt)"], ["eu-north-1", "Europe (Stockholm)"],
  ["ap-south-1", "Asia Pacific (Mumbai)"], ["ap-southeast-1", "Asia Pacific (Singapore)"], ["ap-southeast-2", "Asia Pacific (Sydney)"],
  ["ap-northeast-1", "Asia Pacific (Tokyo)"], ["ap-northeast-2", "Asia Pacific (Seoul)"], ["ap-northeast-3", "Asia Pacific (Osaka)"],
].map(([value, label]) => ({ value: value!, label: `${label}, ${value}` }));

/** Clouds block the usual mail ports: DigitalOcean 25, 465 and 587. SES also takes STARTTLS on this one. */
const SES_PORT = 2587;

/**
 * Amazon SES makes two kinds of SMTP credentials. Those of an IAM user work at the region's server. Those of Mail Manager, which AWS
 * recommends, have the ID of an ingress endpoint as the user name and work only at that endpoint, on port 25 or 587:
 * https://docs.aws.amazon.com/ses/latest/dg/smtp-credentials-mail-manager.html
 */
export const isMailManager = (username: string): boolean => username.trim().startsWith("inp-");
const MAIL_MANAGER_PORT = 587;

export const needsPassword = (email: EmailSettings): boolean => email.kind === "ses" || email.username !== "";

/** The account a saved password belongs to. */
export const accountOf = (email: EmailSettings | null): string =>
  email === null ? "" : `${email.kind === "smtp" ? email.host : isMailManager(email.username) ? email.endpoint : email.region} ${email.username}`;

/** The values a product's settings are filled with. Holds the password. */
export function smtpOf(email: EmailSettings, password: string | undefined): Record<string, string | undefined> {
  const { username, from } = email;
  const server = email.kind === "smtp" ? email
    : isMailManager(username) ? { host: email.endpoint, port: MAIL_MANAGER_PORT, security: "starttls" }
      : { host: `email-smtp.${email.region}.amazonaws.com`, port: SES_PORT, security: "starttls" };
  return { host: server.host, port: String(server.port), security: server.security, username, password: username ? password : undefined, from };
}
