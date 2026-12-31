// What signing in with a password needs on a Deployer server beyond DraftMesh's own pages: a code from an
// authenticator app, and a way to a new password. It stands in front of the builtin provider, whose session
// counts for nothing here until the second step is done. With an identity provider, that one asks for the
// second step, and none of this is used.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import qrcode from "qrcode-generator";
import { clientKeyInfo, createSlidingWindowLimiter } from "../auth/client-rate-limit";
import { MetaConflictError, type MemberRecord, type MetaStore } from "../auth/meta/meta-store";
import { checkPasswordStrength, hashPassword, verifyPassword } from "../auth/password";
import type { AuthenticatedMember, AuthProvider, AuthProviderContext } from "../auth/provider";
import {
  ERROR_MESSAGES, errorBlock, field, hidden, layout, pageSender, readForm, renderMessagePage, sendRedirect, tokensEqual, escapeHtml,
} from "../auth/providers/builtin-pages";
import type { SecretBox } from "../shared/internal";
import type { ActivityLog } from "./activity";
import { enrolmentUri, mintRecoveryCodes, mintSecret, plainCode, stepOf } from "./totp";

const SECOND_STEP = "deployer-second-step";
const RESET = "deployer-sign-in-reset";
const RESET_MS = 24 * 60 * 60_000;
const ENROL_MS = 30 * 60_000;
const MINUTES = 60_000;

/** Every form of the sign-in from one address. Each can cost a password hash. */
export const FORMS_PER_CLIENT = { limit: 40, windowMs: 10 * MINUTES };
/** Wrong codes for one person, who has already given the right password. */
export const WRONG_CODES = [{ limit: 5, windowMs: 15 * MINUTES }, { limit: 20, windowMs: 24 * 60 * MINUTES }] as const;

const CODE = "/auth/code";
const AUTHENTICATOR = "/auth/authenticator";
const PASSWORD = "/auth/password";
const RESET_PAGE = "/auth/reset";
const PAGES = [CODE, AUTHENTICATOR, PASSWORD, RESET_PAGE];

/** What is kept about one person's authenticator. */
interface SecondStep {
  /** Encrypted with the server's key, as base64. */
  secret: string;
  /** The step of the last code that was used: none works twice. */
  last: number;
  /** Hashes of the recovery codes that are left. */
  recovery: string[];
  /** The sessions that did the second step, and when each one ends. */
  passed: Record<string, number>;
}

type Outcome = "ok" | "recovery" | "wrong" | "limited";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const sameHash = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export interface PasswordSignIn {
  provider: AuthProvider;
  /** Whether a person has set up an authenticator. */
  enrolled(memberId: string): Promise<boolean>;
  /** A link, for one use, that sets a new password and asks for a new authenticator. Until it is used, nothing changes. */
  resetLink(memberId: string): Promise<string>;
}

export function createPasswordSignIn(opts: {
  inner: AuthProvider;
  ctx: AuthProviderContext;
  box: SecretBox;
  trustedProxy: boolean;
  activity: Pick<ActivityLog, "add">;
  /** Signs a person out everywhere. */
  revoke(memberId: string, at: number): Promise<void>;
}): PasswordSignIn {
  const { inner, ctx, box, activity } = opts;
  const meta: MetaStore = ctx.meta;
  const now = (): number => ctx.now?.() ?? Date.now();
  const sendPage = pageSender(ctx.product);
  const forms = createSlidingWindowLimiter({ ...FORMS_PER_CLIENT, maxKeys: 10_000, now });
  /** Secrets shown to somebody who has not entered a code from them yet, by session. */
  const offered = new Map<string, { secret: string; until: number }>();
  const tries = new Map<string, number[]>();

  const note = (member: MemberRecord, action: string, ok = true): void =>
    activity.add({ who: member.email ?? member.displayName, action, about: null, ok });

  // --- What is stored ------------------------------------------------------

  async function read(memberId: string): Promise<{ step: SecondStep; version: number } | null> {
    const entry = await meta.kv.get(SECOND_STEP, memberId);
    return entry && { step: JSON.parse(entry.value) as SecondStep, version: entry.version };
  }

  /** Reads, changes and writes back, again if somebody else wrote in between. `change` returns null to leave it. */
  async function update<T>(memberId: string, change: (step: SecondStep | null) => { step: SecondStep | null; result: T }): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      const found = await read(memberId);
      const { step, result } = change(found?.step ?? null);
      if (!step) return result;
      const passed = Object.fromEntries(Object.entries(step.passed).filter(([, until]) => until > now()));
      try {
        await meta.kv.put(SECOND_STEP, memberId, JSON.stringify({ ...step, passed }), found?.version ?? null);
        return result;
      } catch (error) {
        if (attempt === 5 || !(error instanceof MetaConflictError)) throw error;
      }
    }
  }

  /** null when the server's key is no longer the one it was encrypted with. Recovery codes still work then. */
  function open(sealed: string): string | null {
    try {
      return box.decrypt(Buffer.from(sealed, "base64"));
    } catch {
      return null;
    }
  }

  /** Spends a code. With `session`, that session has done the second step. */
  async function spend(memberId: string, typed: string, session?: { id: string; expiresAt: number }): Promise<Outcome> {
    const code = plainCode(typed);
    const recovery = code.length === 16;
    // Counted before anything is read, so that many at once do not all slip through.
    if (!recovery) {
      const at = now();
      const recent = (tries.get(memberId) ?? []).filter((time) => time > at - WRONG_CODES[1].windowMs);
      if (WRONG_CODES.some(({ limit, windowMs }) => recent.filter((time) => time > at - windowMs).length >= limit)) return "limited";
      tries.set(memberId, [...recent, at]);
    }
    const outcome = await update<Outcome>(memberId, (step) => {
      const wrong = { step: null, result: "wrong" as const };
      if (!step) return wrong;
      const passed = session ? { ...step.passed, [session.id]: session.expiresAt } : step.passed;
      if (recovery) {
        const hash = sha256(code);
        if (!step.recovery.some((kept) => sameHash(kept, hash))) return wrong;
        return { step: { ...step, passed, recovery: step.recovery.filter((kept) => !sameHash(kept, hash)) }, result: "recovery" };
      }
      const secret = open(step.secret);
      const last = secret === null ? null : stepOf(secret, code, now(), step.last);
      return last === null ? wrong : { step: { ...step, passed, last }, result: "ok" };
    });
    if (outcome === "ok" || outcome === "recovery") tries.delete(memberId);
    return outcome;
  }

  // --- Who is asking -------------------------------------------------------

  async function authenticate(req: IncomingMessage): Promise<AuthenticatedMember | null> {
    const who = await inner.authenticate(req);
    if (!who) return null;
    try {
      const until = (await read(who.member.id))?.step.passed[who.session.id];
      return until !== undefined && until > now() ? who : null;
    } catch {
      return null;
    }
  }

  const enrolled = async (memberId: string): Promise<boolean> => (await read(memberId)) !== null;

  // --- Pages ---------------------------------------------------------------

  const CODE_INPUT = '<input id="f-code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" maxlength="24" required autofocus>';
  const newPassword = (label: string, optional = false): string => {
    const both = field({ name: "password", label, type: "password", autocomplete: "new-password", minlength: 10 })
      + '<p class="muted">At least 10 characters.</p>'
      + field({ name: "confirm", label: "Repeat the new password", type: "password", autocomplete: "new-password", minlength: 10 });
    return optional ? both.replaceAll(" required", "") : both;
  };
  const signOut = (csrf: string): string =>
    `<form method="post" action="/auth/logout">${hidden("csrf", csrf)}<button type="submit" style="margin-top:.75rem;background:none;border:1px solid #c6c6bf">Use another account</button></form>`;

  const codePage = (csrf: string, error?: string): string => layout("Enter your code",
    "<h1>Enter your code</h1><p>Open your authenticator app and enter the six digits it shows for this Deployer.</p>" + errorBlock(error)
    + `<form method="post" action="${CODE}">${hidden("csrf", csrf)}<label for="f-code">Code</label>${CODE_INPUT}<button type="submit">Continue</button></form>`
    + signOut(csrf)
    + '<p class="muted">No authenticator at hand? Enter one of your recovery codes instead. Without those either, ask an owner to reset your sign-in.</p>');

  function authenticatorPage(csrf: string, account: string, secret: string, error?: string): string {
    const qr = qrcode(0, "M");
    qr.addData(enrolmentUri(secret, ctx.product?.name ?? "Deployer", account));
    qr.make();
    return layout("Set up your authenticator",
      "<h1>Set up your authenticator</h1><p>Signing in here takes your password and a code from an authenticator app on your phone, or from a password manager.</p>"
      + errorBlock(error)
      + `<p>Scan this with the app:</p><div role="img" aria-label="QR code for the authenticator app" style="padding:12px;background:#fff;width:224px">${qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true })}</div>`
      + `<p class="muted">Can't scan it? Enter this key in the app:<br><code style="word-break:break-all">${escapeHtml(secret.replace(/(.{4})(?=.)/g, "$1 "))}</code></p>`
      + `<form method="post" action="${AUTHENTICATOR}">${hidden("csrf", csrf)}<label for="f-code">The code the app shows</label>${CODE_INPUT}<button type="submit">Continue</button></form>`
      + signOut(csrf));
  }

  const recoveryPage = (codes: string[]): string => layout("Keep your recovery codes",
    "<h1>Keep your recovery codes</h1><p>If you lose your authenticator, each of these signs you in once instead of a code. Keep them in a safe place that is not your phone. They are not shown again.</p>"
    + `<pre style="font-size:1rem;line-height:1.7">${codes.join("\n")}</pre><p><a href="/">I have saved them. Continue</a></p>`);

  const passwordPage = (csrf: string, error?: string): string => layout("Change your sign-in",
    "<h1>Change your sign-in</h1><p>This signs you out everywhere, here too.</p>" + errorBlock(error)
    + `<form method="post" action="${PASSWORD}">${hidden("csrf", csrf)}`
    + field({ name: "current", label: "Current password", type: "password", autocomplete: "current-password" })
    + `<label for="f-code">Code from your authenticator</label>${CODE_INPUT.replace(" autofocus", "")}`
    + newPassword("New password (leave empty to keep it)", true)
    + '<label><input type="checkbox" name="renew" value="1" style="width:auto"> Set up a new authenticator and new recovery codes</label>'
    + '<button type="submit">Save</button></form><p><a href="/">Back</a></p>');

  const resetPage = (token: string, error?: string): string => layout("Choose a new password",
    "<h1>Choose a new password</h1><p>Then sign in with it, and set up your authenticator again.</p>" + errorBlock(error)
    + `<form method="post" action="${RESET_PAGE}">${hidden("token", token)}${newPassword("New password")}<button type="submit">Save</button></form>`);

  const MISMATCH = "The two passwords do not match.";
  const refusal = (outcome: "wrong" | "limited"): string => outcome === "limited"
    ? "Too many wrong codes. Wait 15 minutes and try again, or use a recovery code."
    : "That code is not right, or was used already. Wait for the next one and try again.";

  /** A form of somebody with a session; otherwise the answer is sent. */
  async function checkedForm(req: IncomingMessage, res: ServerResponse, who: AuthenticatedMember): Promise<Record<string, string> | null> {
    const form = await readForm(req);
    if (form.ok && tokensEqual(form.fields.csrf, who.session.csrf)) return form.fields;
    sendPage(req, res, form.ok ? 403 : form.status, renderMessagePage({ title: "Form expired", message: "Go back, reload the page and try again." }));
    return null;
  }

  async function codeRoute(req: IncomingMessage, res: ServerResponse, who: AuthenticatedMember): Promise<void> {
    if (!(await enrolled(who.member.id))) return sendRedirect(req, res, 303, AUTHENTICATOR);
    if (await authenticate(req)) return sendRedirect(req, res, 303, "/");
    const { csrf } = who.session;
    if (req.method === "GET") return sendPage(req, res, 200, codePage(csrf));
    const fields = await checkedForm(req, res, who);
    if (!fields) return;
    const outcome = await spend(who.member.id, fields.code ?? "", who.session);
    if (outcome === "wrong" || outcome === "limited") {
      // The right password with a wrong code: worth an owner's attention.
      note(who.member, "enterCode", false);
      return sendPage(req, res, outcome === "limited" ? 429 : 401, codePage(csrf, refusal(outcome)));
    }
    note(who.member, outcome === "recovery" ? "signInRecovery" : "signIn");
    sendRedirect(req, res, 303, "/");
  }

  async function authenticatorRoute(req: IncomingMessage, res: ServerResponse, who: AuthenticatedMember): Promise<void> {
    const { member, session } = who;
    // Only the password was given so far, so an authenticator that exists is never replaced here.
    if (await enrolled(member.id)) return sendRedirect(req, res, 303, CODE);
    for (const [id, { until }] of offered) if (until <= now()) offered.delete(id);
    const known = offered.get(session.id);
    const secret = known?.secret ?? mintSecret();
    if (!known) offered.set(session.id, { secret, until: now() + ENROL_MS });
    const account = member.email ?? member.displayName;
    if (req.method === "GET") return sendPage(req, res, 200, authenticatorPage(session.csrf, account, secret));
    const fields = await checkedForm(req, res, who);
    if (!fields) return;
    const last = known ? stepOf(secret, plainCode(fields.code ?? ""), now(), -1) : null;
    if (last === null) {
      return sendPage(req, res, 401, authenticatorPage(session.csrf, account, secret, "That is not the code for this key. Check that the clock of your phone is right, and enter the newest code."));
    }
    const codes = mintRecoveryCodes();
    const saved = await update(member.id, (step) => (step ? { step: null, result: false } : {
      step: {
        secret: box.encrypt(secret).toString("base64"), last, recovery: codes.map((code) => sha256(plainCode(code))), passed: { [session.id]: session.expiresAt },
      },
      result: true,
    }));
    offered.delete(session.id);
    if (!saved) return sendRedirect(req, res, 303, CODE);
    note(member, "setUpAuthenticator");
    sendPage(req, res, 200, recoveryPage(codes));
  }

  async function passwordRoute(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const who = await authenticate(req);
    if (!who) {
      req.resume();
      return sendRedirect(req, res, 303, "/");
    }
    const { member, session } = who;
    if (req.method === "GET") return sendPage(req, res, 200, passwordPage(session.csrf));
    const fields = await checkedForm(req, res, who);
    if (!fields) return;
    const again = (status: number, error: string): void => sendPage(req, res, status, passwordPage(session.csrf, error));
    const { password = "", confirm = "", current = "", code = "", renew } = fields;
    if (password !== confirm) return again(400, MISMATCH);
    if (password === "" && renew !== "1") return again(400, "Enter a new password, or choose to set up a new authenticator.");
    if (password !== "" && checkPasswordStrength(password) !== "ok") return again(400, ERROR_MESSAGES.weak_password);
    const passwordHash = password === "" ? undefined : await hashPassword(password);
    // The code is spent first, so that its limit also holds for guesses at the password.
    const outcome = await spend(member.id, code);
    if (outcome === "limited") return again(429, refusal(outcome));
    if (outcome === "wrong" || member.passwordHash === null || !(await verifyPassword(current, member.passwordHash))) {
      note(member, "changeSignIn", false);
      return again(401, "The current password or the code is not right. Wait for the next code and try again.");
    }
    if (passwordHash) await meta.members.update(member.id, { passwordHash });
    if (renew === "1") await meta.kv.delete(SECOND_STEP, member.id);
    await meta.kv.delete(RESET, member.id);
    await opts.revoke(member.id, now());
    note(member, "changeSignIn");
    sendRedirect(req, res, 303, "/auth/login");
  }

  /** The person a reset link is for, while it works. */
  async function resetFor(token: string): Promise<MemberRecord | null> {
    const [id = "", secret = ""] = token.split(".");
    const entry = id === "" || token.length > 200 ? null : await meta.kv.get(RESET, id);
    if (!entry) return null;
    const { hash, expiresAt } = JSON.parse(entry.value) as { hash: string; expiresAt: number };
    if (expiresAt <= now() || !sameHash(hash, sha256(secret))) return null;
    const member = await meta.members.get(id);
    return member?.disabledAt === null ? member : null;
  }

  async function resetRoute(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const gone = (): void => sendPage(req, res, 410, renderMessagePage({
      title: "This link no longer works", message: "It works once, for 24 hours. Ask an owner for a new one.", link: { href: "/auth/login", text: "Go to sign in" },
    }));
    if (req.method === "GET") {
      const token = new URL(req.url ?? "/", "http://route.invalid").searchParams.get("token") ?? "";
      return (await resetFor(token)) ? sendPage(req, res, 200, resetPage(token)) : gone();
    }
    // The link is the proof here: there is no session to protect with a csrf value, and none is made.
    const form = await readForm(req);
    if (!form.ok) return sendPage(req, res, form.status, renderMessagePage({ title: "Something went wrong", message: "That form could not be read." }));
    const { token = "", password = "", confirm = "" } = form.fields;
    if (!(await resetFor(token))) return gone();
    if (password !== confirm) return sendPage(req, res, 400, resetPage(token, MISMATCH));
    if (checkPasswordStrength(password) !== "ok") return sendPage(req, res, 400, resetPage(token, ERROR_MESSAGES.weak_password));
    const passwordHash = await hashPassword(password);
    // Asked again after the wait. Whoever deletes it used it, so of two at once only one goes on.
    const member = await resetFor(token);
    if (!member || !(await meta.kv.delete(RESET, member.id))) return gone();
    await meta.members.update(member.id, { passwordHash });
    await meta.kv.delete(SECOND_STEP, member.id);
    tries.delete(member.id);
    await opts.revoke(member.id, now());
    note(member, "finishReset");
    sendRedirect(req, res, 303, "/auth/login");
  }

  const pathOf = (req: IncomingMessage): string => new URL(req.url ?? "/", "http://route.invalid").pathname;

  const provider: AuthProvider = {
    ...inner,
    authenticate,
    ownsRoute: (method, pathname) => (PAGES.includes(pathname) && ["GET", "POST"].includes(method)) || inner.ownsRoute(method, pathname),
    async signInRedirect(req) {
      const who = await inner.authenticate(req);
      return who ? ((await enrolled(who.member.id)) ? CODE : AUTHENTICATOR) : inner.signInRedirect(req);
    },
    async handleRoute(req, res) {
      const path = pathOf(req);
      if (req.method === "POST" && path !== "/auth/logout") {
        const client = clientKeyInfo(req, opts.trustedProxy);
        const admitted = client.shared ? { ok: true as const } : forms.hit(client.key);
        if (!admitted.ok) {
          res.setHeader("retry-after", String(admitted.retryAfterSeconds));
          sendPage(req, res, 429, renderMessagePage({ title: "Too many attempts", message: ERROR_MESSAGES.rate_limited }));
          return void req.resume();
        }
      }
      if (!PAGES.includes(path)) return inner.handleRoute(req, res);
      if (path === RESET_PAGE) return resetRoute(req, res);
      if (path === PASSWORD) return passwordRoute(req, res);
      const who = await inner.authenticate(req);
      if (!who) {
        req.resume();
        return sendRedirect(req, res, 303, "/auth/login");
      }
      return path === CODE ? codeRoute(req, res, who) : authenticatorRoute(req, res, who);
    },
  };

  return {
    provider,
    enrolled,
    async resetLink(memberId) {
      const secret = randomBytes(32).toString("base64url");
      const value = JSON.stringify({ hash: sha256(secret), expiresAt: now() + RESET_MS });
      await meta.kv.put(RESET, memberId, value, (await meta.kv.get(RESET, memberId))?.version ?? null);
      return `${ctx.publicOrigin().replace(/\/+$/, "")}${RESET_PAGE}?token=${memberId}.${secret}`;
    },
  };
}
