// The one place that makes invitations and takes away what a person could still get in with. A secret made here
// is returned once, stored only as its sha256, and never written to the activity log.

import { hashSessionToken, mintSessionToken } from "./session-token";
import type { AuthProviderKind } from "./provider";
import type { InviteRole, MetaStore } from "./meta/meta-store";
import type { InstanceAdmin } from "./types";

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_INVITE_TTL_DAYS = 7;
export const MAX_INVITE_TTL_DAYS = 365;

export type InstanceAdminErrorCode =
  | "invalid_email"
  | "invalid_role"
  | "invalid_ttl"
  | "provider_has_no_invites";

export class InstanceAdminError extends Error {
  readonly code: InstanceAdminErrorCode;
  constructor(code: InstanceAdminErrorCode, message?: string) {
    super(message ?? `instance admin: ${code}`);
    this.name = "InstanceAdminError";
    this.code = code;
  }
}

export function isInstanceAdminError(value: unknown): value is InstanceAdminError {
  return value instanceof InstanceAdminError;
}

// Deliberately simple: one @, no whitespace, a dot in the domain. The builtin provider binds the
// invite to this address at acceptance (email_mismatch), so this only rejects obvious junk.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isInviteRole(value: unknown): value is InviteRole {
  return value === "editor" || value === "commenter";
}

/** null/undefined → the default; otherwise a whole number of days in 1..maxDays (`invalid_ttl`). */
function lifetimeMs(ttlDays: number | null | undefined, defaultMs: number, maxDays: number): number {
  if (ttlDays === undefined || ttlDays === null) return defaultMs;
  if (typeof ttlDays !== "number" || !Number.isInteger(ttlDays) || ttlDays < 1 || ttlDays > maxDays) {
    throw new InstanceAdminError("invalid_ttl", `ttlDays must be a whole number from 1 to ${maxDays}.`);
  }
  return ttlDays * DAY_MS;
}

export interface InstanceAdminOptions {
  meta: MetaStore;
  /** The public origin (no trailing slash). A getter: port 0 resolves after listen. */
  publicOrigin: () => string;
  providerKind: AuthProviderKind;
  now?: () => number;
  /**
   * Called after every browser session of `memberId` was revoked (member disable), so the host
   * can close live connections those sessions opened (the /v1/events sockets). Best effort: a
   * throwing hook never fails the revocation.
   */
  onMemberSessionsRevoked?: (memberId: string) => void;
}

export function createInstanceAdmin(opts: InstanceAdminOptions): InstanceAdmin {
  const { meta } = opts;
  const now = opts.now ?? Date.now;
  const origin = (): string => opts.publicOrigin().replace(/\/+$/, "");

  return {
    async revokeMemberCredentials(memberId, at) {
      // Disabling must cut every live credential the member holds, not only future sign-ins:
      // browser sessions, personal API tokens, connected apps, and the agents that act for them (with their tokens).
      const revokedSessions = await meta.sessions.revokeAllForMember(memberId, at);
      try {
        opts.onMemberSessionsRevoked?.(memberId);
      } catch {
        // Closing live connections is best effort; the sessions are already revoked.
      }
      let revokedTokens = 0;
      for (const token of await meta.tokens.list({ memberId })) {
        if (token.kind === "pat" && token.revokedAt === null && (await meta.tokens.revoke(token.id, at))) revokedTokens++;
      }
      const revokedApps = await meta.oauthGrants.revokeAllForMember(memberId, at);
      const disabledAgentIds: string[] = [];
      let revokedAgentTokens = 0;
      for (const agent of await meta.agents.list()) {
        if (agent.worksFor !== memberId || agent.disabledAt !== null) continue;
        const updated = await meta.agents.update(agent.id, { disabledAt: at });
        if (updated !== null) disabledAgentIds.push(agent.id);
        for (const token of await meta.tokens.list({ agentId: agent.id })) {
          if (token.revokedAt === null && (await meta.tokens.revoke(token.id, at))) revokedAgentTokens++;
        }
      }
      return { revokedSessions, revokedTokens, disabledAgentIds, revokedAgentTokens, revokedApps };
    },

    async createInvite(input) {
      // Every sign-in provider admits people by invite; only none (one local owner) has none.
      if (opts.providerKind === "none") {
        throw new InstanceAdminError(
          "provider_has_no_invites",
          "Invites need sign-in; this server uses auth.provider none.",
        );
      }
      let email: string | null = null;
      const rawEmail: unknown = input.email;
      if (rawEmail !== null && rawEmail !== undefined) {
        if (typeof rawEmail !== "string") throw new InstanceAdminError("invalid_email", "Email must be a string.");
        const normalized = rawEmail.trim().toLowerCase();
        if (normalized.length > 0) {
          if (normalized.length > 254 || !EMAIL_RE.test(normalized)) {
            throw new InstanceAdminError("invalid_email", "That email address is not valid.");
          }
          email = normalized;
        }
      }
      const role: unknown = input.role;
      if (!isInviteRole(role)) {
        throw new InstanceAdminError("invalid_role", "An invite's role must be editor or commenter.");
      }
      const lifetime = lifetimeMs(input.ttlDays, DEFAULT_INVITE_TTL_DAYS * DAY_MS, MAX_INVITE_TTL_DAYS);
      const at = now();
      const raw = mintSessionToken();
      const invite = await meta.invites.create({
        tokenHash: hashSessionToken(raw),
        email,
        role,
        createdBy: input.createdBy,
        expiresAt: at + lifetime,
      });
      await meta.activity.append({
        actorId: input.createdBy,
        actorKind: "member",
        action: "invite.created",
        detail: { inviteId: invite.id, email: invite.email, role: invite.role, expiresAt: invite.expiresAt },
        at,
      });
      return { invite, url: `${origin()}/auth/invite?token=${raw}` };
    },
  };
}
