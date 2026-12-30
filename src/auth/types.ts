import type { InviteRecord, InviteRole } from "./meta/meta-store";

/** The settings of a sign-in provider are wrong. The message never holds a secret. */
export class ConfigError extends Error { readonly code = "config_invalid" }

/** What `revokeMemberCredentials` cut. */
export interface RevokedMemberCredentials {
  revokedSessions: number;
  /** The member's own personal API tokens. */
  revokedTokens: number;
  /** Active agents whose `worksFor` is the member, now disabled. */
  disabledAgentIds: string[];
  /** Tokens of those agents, now revoked. */
  revokedAgentTokens: number;
  /** Apps the member connected with this server's own OAuth. */
  revokedApps: number;
}

export interface InstanceAdmin {
  /** Takes away everything `memberId` could still get in with. */
  revokeMemberCredentials(memberId: string, at: number): Promise<RevokedMemberCredentials>;
  createInvite(input: { email: string | null; role: InviteRole; createdBy: string; ttlDays?: number }):
    Promise<{ invite: InviteRecord; url: string }>;
}
