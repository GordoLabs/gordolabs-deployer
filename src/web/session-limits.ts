// How long somebody stays signed in to a Deployer server. The sign-in code it shares with DraftMesh keeps a
// session for 30 days, which suits documents. This server can delete other servers.
import { AsyncLocalStorage } from "node:async_hooks";
import type { ActivityInput, MetaStore } from "../auth/meta/meta-store";

const quiet = new AsyncLocalStorage<true>();

/** For what a page does by itself: it does not count as somebody being there. */
export const unattended = <T>(work: () => T): T => quiet.run(true, work);

export function limitSessions(meta: MetaStore, limits: { sessionMs: number; idleMs: number }, now: () => number, onActivity: (input: ActivityInput) => void): MetaStore {
  const own: Partial<MetaStore> = {
    sessions: {
      ...meta.sessions,
      async getByTokenHash(hash) {
        const session = await meta.sessions.getByTokenHash(hash);
        if (!session || session.revokedAt !== null) return session;
        const expiresAt = Math.min(session.expiresAt, session.createdAt + limits.sessionMs);
        if (expiresAt > now() && session.lastSeenAt + limits.idleMs > now()) return { ...session, expiresAt };
        await meta.sessions.revoke(session.id, now());
        return null;
      },
      touch: async (id, at) => (quiet.getStore() ? undefined : meta.sessions.touch(id, at)),
    },
    activity: {
      ...meta.activity,
      async append(input) {
        const record = await meta.activity.append(input);
        onActivity(input);
        return record;
      },
    },
  };
  // A proxy, because the store is a class: its methods need their own `this`.
  return new Proxy(meta, {
    get(target, name) {
      if (name in own) return own[name as keyof MetaStore];
      const value: unknown = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
