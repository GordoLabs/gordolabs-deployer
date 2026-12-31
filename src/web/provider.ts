// Sign-in for a Deployer server: DraftMesh's own providers, with invitations as the only way in, or
// the organization at WorkOS.
import type { AuthProvider, AuthProviderContext } from "../auth/provider";
import { createBuiltinAuthProvider } from "../auth/providers/builtin";
import type { SecretBox } from "../shared/internal";
import type { ActivityLog } from "./activity";
import type { Auth } from "./config";
import { createPasswordSignIn, type PasswordSignIn } from "./password-sign-in";

export interface Provider {
  provider: AuthProvider;
  /** null: the identity provider sees to passwords and second steps. */
  password: PasswordSignIn | null;
  /** Starts following the organization's people, where there is one. */
  follow(): void;
  close(): Promise<void>;
}

export async function createProvider(
  auth: Auth, ctx: AuthProviderContext, trustedProxy: boolean, revoke: (memberId: string, at: number) => Promise<void>,
  kept: { box: SecretBox; activity: ActivityLog },
): Promise<Provider> {
  if (auth.kind === "builtin") {
    const password = createPasswordSignIn({ inner: createBuiltinAuthProvider(ctx, { trustedProxy }), ctx, trustedProxy, revoke, ...kept });
    return { ...only(password.provider), password };
  }
  const { createExternalAuthProvider } = await import("../auth/providers/external");
  if (auth.kind === "oidc") {
    const { createOidcUpstream } = await import("../auth/providers/oidc");
    return only(createExternalAuthProvider(ctx, createOidcUpstream(auth.config), { trustedProxy, requireVerifiedEmail: auth.config.requireVerifiedEmail }));
  }
  const [{ createWorkosUpstream }, { createDirectorySync }] = await Promise.all([
    import("../auth/providers/workos"), import("../auth/providers/directory-sync"),
  ]);
  const upstream = createWorkosUpstream(auth.config);
  const directory = upstream.directory && createDirectorySync({
    meta: ctx.meta, directory: upstream.directory, subjectNamespace: upstream.subjectNamespace, log: ctx.log,
    revokeCredentials: async (id, at) => void (await revoke(id, at)),
  });
  const provider = createExternalAuthProvider(ctx, upstream, { trustedProxy, requireVerifiedEmail: true, ...(directory ? { directory } : {}) });
  return {
    provider,
    password: null,
    follow: () => directory?.start(),
    async close() {
      await directory?.stop();
      await provider.close();
    },
  };
}

const only = (provider: AuthProvider): Provider => ({ provider, password: null, follow: () => undefined, close: () => provider.close() });
