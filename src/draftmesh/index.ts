// Keeps the documentation of the deployments in a workspace of a DraftMesh. A person signs in there, the first save creates the
// workspace, and each later one brings it up to date around what people did in it.
//
// On a Deployer server everybody saves to the same workspace, but signs in for themselves: a DraftMesh shows who did what, and
// nobody may act there as somebody else.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Documentation, DraftmeshPicture, DraftmeshPlace, DraftmeshSaved, DraftmeshView, DraftmeshWorkspaces, UserError } from "../shared/contract";
import { DeployError, type SecretBox } from "../shared/internal";
import { writeAtomic } from "../engine/files";
import { listen, type Listener } from "./listener";
import { merge, takePart, type Merged } from "./merge";
import { addressOf, ask, createOAuth, noAnswer, signInAgain, type Client, type Started, type Tokens } from "./oauth";

export const DOCUMENT = "deployments.md";
const SIGN_IN_MS = 10 * 60_000;
/** Before it runs out, so that it does not do so on its way. */
const RENEW_MS = 60_000;
/** Somebody can be typing there. */
const TRIES = 4;

interface SignIn extends Tokens { client: Client; name: string }
interface State {
  address: string | null;
  workspace: { id: string; name: string } | null;
  /** Each page as it was written last, before anybody worked on it, by its path. */
  pages: Record<string, string>;
  pictures: string[];
  savedAt: string | null;
  people: Record<string, SignIn>;
}
const EMPTY: State = { address: null, workspace: null, pages: {}, pictures: [], savedAt: null, people: {} };
type Page = Documentation["pages"][number];
const titleOf = (markdown: string): string => markdown.split("\n", 1)[0]!;

export interface DraftmeshOptions {
  /** The folder for what it remembers. */
  data: string;
  box: SecretBox;
  fetchFn: typeof fetch;
  now(): number;
  /** Who asks: one of several on a server, always the same one in the app. */
  person(): string;
  /** Where a browser comes back to on a server. null: to this computer. */
  callback: (() => string) | null;
  openExternal(url: string): Promise<void>;
}

/** What the browser shows when somebody comes back from DraftMesh. */
export interface Finished { ok: boolean; title: string; message: string; address: string | null }

export interface Draftmesh {
  view(): DraftmeshView;
  /** Opens the sign-in of the DraftMesh at this address. */
  connect(address: string): Promise<void>;
  finish(person: string, answer: URLSearchParams): Promise<Finished>;
  workspaces(): Promise<DraftmeshWorkspaces>;
  save(documentation: Documentation, pictures: DraftmeshPicture[], place?: DraftmeshPlace): Promise<DraftmeshSaved>;
  open(): Promise<void>;
  /** Forgets the DraftMesh. What was saved there stays. */
  disconnect(): void;
  /** Forgets the sign-in of somebody who may not use this Deployer any more. */
  forget(person: string): void;
  close(): void;
}

/** An answer of one of DraftMesh's tools that it did not work. */
class Refused extends Error {
  constructor(readonly code: string, detail: string) { super(detail); }
}

const fail = (title: string, hint: string, detail?: string): DeployError => new DeployError({ title, hint, ...(detail ? { detail: detail.slice(0, 500) } : {}) });

const pageOf = (address: string, workspace: string): string => `${address}/?${new URLSearchParams({ openWs: workspace, doc: DOCUMENT })}`;

export function createDraftmesh(opts: DraftmeshOptions): Draftmesh {
  const { box, fetchFn, now } = opts;
  const oauth = createOAuth(fetchFn, now);
  const sealed = join(opts.data, "draftmesh.bin");
  const open = join(opts.data, "draftmesh.json");
  const pending = new Map<string, { address: string; started: Started; until: number; listener: Listener | null }>();
  const problems = new Map<string, UserError>();
  const renewing = new Map<string, Promise<SignIn>>();

  function load(): State {
    for (const [path, read] of [[sealed, () => box.decrypt(readFileSync(sealed))], [open, () => readFileSync(open, "utf8")]] as const) {
      try {
        if (!existsSync(path)) continue;
        // Until January 2027 there was one document.
        const { written, ...known } = JSON.parse(read()) as Partial<State> & { written?: string | null };
        return { ...EMPTY, people: {}, ...(typeof written === "string" ? { pages: { [DOCUMENT]: written } } : {}), ...known };
      } catch { /* With another key, or damaged: then somebody signs in again. */ }
    }
    return { ...EMPTY, people: {} };
  }
  let state = load();

  function keep(change: Partial<State>): void {
    state = { ...state, ...change };
    if (state.address === null) for (const path of [sealed, open]) rmSync(path, { force: true });
    else if (box.available()) {
      writeAtomic(sealed, box.encrypt(JSON.stringify(state)));
      rmSync(open, { force: true });
    } else {
      // Nothing that lets anybody in is written where it can be read: that lasts until the app is closed.
      writeAtomic(open, JSON.stringify({ ...state, people: {} }));
      rmSync(sealed, { force: true });
    }
  }
  const forget = (person: string): void => {
    const { [person]: gone, ...people } = state.people;
    if (gone) keep({ people });
  };
  const stopWaiting = (person: string): void => {
    pending.get(person)?.listener?.close();
    pending.delete(person);
  };

  // --- Asking DraftMesh ---------------------------------------------------------

  function renew(person: string, address: string, signIn: SignIn): Promise<SignIn> {
    const running = renewing.get(person);
    if (running) return running;
    const work = (async () => {
      if (signIn.refresh === null) throw signInAgain();
      const fresh = { ...signIn, ...await oauth.renew(address, signIn.client, signIn.refresh) };
      // Not if they signed out meanwhile.
      if (state.people[person] === signIn) keep({ people: { ...state.people, [person]: fresh } });
      return fresh;
    })().catch((error: unknown) => {
      if (error instanceof DeployError && error.user.title === signInAgain().user.title && state.people[person] === signIn) forget(person);
      throw error;
    }).finally(() => renewing.delete(person));
    renewing.set(person, work);
    return work;
  }

  interface Session { person: string; address: string; signIn?: SignIn }

  async function rpc(session: Session, method: string, params: object): Promise<any> {
    const { person, address } = session;
    const current = (): SignIn => {
      const signIn = session.signIn ?? state.people[person];
      if (!signIn) throw signInAgain();
      return signIn;
    };
    const send = ({ access }: SignIn) => ask(fetchFn, address, `${address}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${access}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    let signIn = current();
    if (!session.signIn && signIn.until !== null && signIn.until - RENEW_MS <= now()) signIn = await renew(person, address, signIn);
    let answer = await send(signIn);
    if (answer.status === 401 && !session.signIn) {
      signIn = await renew(person, address, signIn);
      answer = await send(signIn);
    }
    if (answer.status === 401) { forget(person); throw signInAgain(); }
    if (answer.status === 403) throw fail("Your account may not use this DraftMesh.", "Ask an owner of this DraftMesh to let you in, then sign in again.");
    if (answer.status === 413) throw fail("The documentation is too large for this DraftMesh.", "Save it as a file instead.");
    if (answer.status !== 200) throw noAnswer(address);
    try {
      const reply = answer.type.startsWith("text/event-stream")
        ? answer.text.split(/\r?\n\r?\n/).map((event) => event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).join("\n")).filter(Boolean).map((data) => JSON.parse(data)).find((message) => message.id === 1)
        : JSON.parse(answer.text);
      if (reply.result === undefined) throw new Error("No result");
      return reply.result;
    } catch {
      throw noAnswer(address);
    }
  }

  async function tool(session: Session, name: string, args: object = {}): Promise<any> {
    const result = await rpc(session, "tools/call", { name, arguments: args });
    const text = String(result.content?.find((part: { type?: unknown }) => part?.type === "text")?.text ?? "");
    let value: any;
    try { value = JSON.parse(text); } catch { value = null; }
    if (result.isError) throw new Refused(typeof value?.code === "string" ? value.code : "unknown", typeof value?.message === "string" ? value.message : text);
    if (typeof value !== "object" || value === null) throw noAnswer(session.address);
    return value;
  }

  /** null when it is not there. */
  const unlessGone = async <T>(work: Promise<T>): Promise<T | null> => work.catch((error: unknown) => {
    if (error instanceof Refused && error.code === "not_found") return null;
    throw error;
  });

  const understood = (error: unknown): unknown => {
    if (!(error instanceof Refused)) return error;
    if (["forbidden", "human_required", "capability_too_low"].includes(error.code)) return fail("Your account may not do this in DraftMesh.", "Ask an owner of this DraftMesh to make you an editor, then save again.", error.message);
    if (error.code === "already_exists") return fail("There is a workspace with this name already.", "Enter another name, or choose the workspace that is there.");
    if (error.code === "precondition_failed") return fail("Somebody is changing the documentation in DraftMesh.", "Wait a moment, then save again. Nothing of theirs was overwritten.");
    return fail("DraftMesh did not take the documentation.", "Try again. What is there already stays as it is.", error.message);
  };

  const session = (): Session => {
    const person = opts.person();
    if (state.address === null || !state.people[person]) throw signInAgain();
    return { person, address: state.address };
  };

  // --- Saving ---------------------------------------------------------------------

  async function workspaces(at: Session): Promise<DraftmeshWorkspaces> {
    const [all, offered] = await Promise.all([tool(at, "list_workspaces"), rpc(at, "tools/list", {})]);
    return {
      canCreate: Array.isArray(offered.tools) && offered.tools.some(({ name }: { name?: unknown }) => name === "create_workspace"),
      workspaces: (Array.isArray(all) ? all : []).flatMap(({ ws, path }) => (typeof ws === "string" && typeof path === "string" ? [{ id: ws, name: path }] : [])),
    };
  }

  /** Where to save: where it was before, or where the person says. */
  async function settle(at: Session, place: DraftmeshPlace | undefined): Promise<{ id: string; name: string }> {
    if (state.workspace) {
      const { workspaces: all } = await workspaces(at);
      const there = all.find(({ id }) => id === state.workspace!.id);
      if (there) return there;
      keep({ workspace: null, pages: {}, pictures: [], savedAt: null });
      throw fail("The workspace is gone.", "Somebody deleted it in DraftMesh, or you can't open it any more. Choose where to save from now on.");
    }
    if (!place) throw fail("Choose a workspace first.", "Say where in DraftMesh the documentation goes.");
    if ("create" in place) {
      const made = await tool(at, "create_workspace", { name: place.create });
      if (typeof made.ws !== "string") throw noAnswer(at.address);
      return { id: made.ws, name: typeof made.path === "string" ? made.path : place.create };
    }
    const chosen = (await workspaces(at)).workspaces.find(({ id }) => id === place.id);
    if (!chosen) throw fail("This workspace is no longer there.", "Choose another one.");
    return chosen;
  }

  async function savePicture(at: Session, workspaceId: string, { name, png }: DraftmeshPicture): Promise<void> {
    const path = `images/${name}`;
    const there = await unlessGone(tool(at, "read_asset", { workspaceId, path }));
    const hash = `sha256:${createHash("sha256").update(Buffer.from(png, "base64")).digest("hex")}`;
    if (there?.contentHash === hash) return;
    await tool(at, "save_doc", { workspaceId, path, contentBase64: png, ...(there ? { baseVersionId: there.versionId } : {}) });
  }

  /** It comes in pages, which belong together only while nobody saves in between. */
  async function readPage(at: Session, workspaceId: string, path: string): Promise<{ content: string; versionId: string }> {
    for (let attempt = 1; attempt <= TRIES; attempt += 1) {
      let [content, versionId, offset]: [string, string | null, number | null] = ["", null, 0];
      while (offset !== null) {
        const page: any = await tool(at, "read_doc", { workspaceId, path, offset });
        if (typeof page.content !== "string" || typeof page.versionId !== "string") throw noAnswer(at.address);
        if (versionId !== null && page.versionId !== versionId) break;
        const next: unknown = page.nextOffset ?? null;
        // One that does not go on would never end.
        if (next !== null && (typeof next !== "number" || next <= offset)) throw noAnswer(at.address);
        [content, versionId, offset] = [content + page.content, page.versionId, next];
      }
      if (offset === null && versionId !== null) return { content, versionId };
    }
    throw new Refused("precondition_failed", "");
  }

  /** `change`: what becomes of the page that is there, or of nothing. */
  async function savePage(at: Session, workspaceId: string, path: string, change: (there: string | null) => Merged & { moved?: boolean }): Promise<number> {
    for (let attempt = 1; ; attempt += 1) {
      const there = await unlessGone(readPage(at, workspaceId, path));
      const { text, replaced, moved = false } = change(there?.content ?? null);
      if (there?.content === text) return replaced;
      try {
        // DraftMesh looks at it too: it refuses a save that would lose a comment, unless it is on another page now.
        await tool(at, "save_doc", { workspaceId, path, content: text, ...(there ? { baseVersionId: there.versionId, ...(moved ? {} : { preserveMarkers: true }) } : {}) });
        return replaced;
      } catch (error) {
        const again = error instanceof Refused && ["precondition_failed", "base_required"].includes(error.code);
        if (!again || attempt === TRIES) throw error;
      }
    }
  }

  /** The details first, so that the main page never leads to one that is not there. */
  async function savePages(at: Session, workspaceId: string, [main, ...details]: Page[]): Promise<number> {
    if (!main) return 0;
    const wrote = (path: string, markdown: string): void => keep({ pages: { ...state.pages, [path]: markdown } });
    const before = state.pages[main.path] ?? null;
    let replaced = 0;
    /** Until January 2027 everything was in one document. What people did in a part of it goes along to its page. */
    const moved: { title: string; page: string }[] = [];
    const isNew = details.filter(({ path, markdown }) => state.pages[path] === undefined && before !== null && takePart(before, titleOf(markdown)));
    const single = isNew.length > 0 ? await unlessGone(readPage(at, workspaceId, main.path)) : null;
    for (const { path, markdown } of details) {
      const title = titleOf(markdown);
      const [was, theirs] = single && state.pages[path] === undefined ? [takePart(before!, title), takePart(single.content, title)] : [null, null];
      replaced += await savePage(at, workspaceId, path, (there) => {
        if (there !== null) return merge(state.pages[path] ?? null, there, markdown);
        if (!was || !theirs) return { text: markdown, replaced: 0 };
        if (!moved.some((part) => part.title === title)) moved.push({ title, page: theirs.page });
        return merge(was.page, theirs.page, markdown);
      });
      wrote(path, markdown);
    }
    replaced += await savePage(at, workspaceId, main.path, (there) => {
      if (there === null) return { text: main.markdown, replaced: 0 };
      let [base, rest, gone] = [before, there, false];
      for (const { title, page } of moved) {
        const [was, theirs] = [base === null ? null : takePart(base, title), takePart(rest, title)];
        // Changed since it was copied: then it is treated like any part that is gone, which keeps its comments.
        if (!was || theirs?.page !== page) continue;
        [base, rest, gone] = [was.rest, theirs.rest, true];
      }
      return { ...merge(base, rest, main.markdown), moved: gone };
    });
    wrote(main.path, main.markdown);
    return replaced;
  }

  /** The pages of deployments that are gone. One that people wrote in stays, and is theirs from now on. */
  async function removePages(at: Session, workspaceId: string, paths: string[]): Promise<string[]> {
    const kept: string[] = [];
    for (const path of paths) {
      const written = state.pages[path]!;
      const there = await unlessGone(readPage(at, workspaceId, path));
      if (there && there.content.trimEnd() === written.trimEnd()) await tool(at, "delete_doc", { workspaceId, path, baseVersionId: there.versionId });
      else if (there) kept.push(path);
    }
    return kept;
  }

  async function removePicture(at: Session, workspaceId: string, name: string): Promise<void> {
    const path = `images/${name}`;
    const there = await unlessGone(tool(at, "read_asset", { workspaceId, path }));
    if (there) await tool(at, "delete_doc", { workspaceId, path, baseVersionId: there.versionId });
  }

  let last: Promise<unknown> = Promise.resolve();
  /** One after the other: two at once would save around each other. */
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const next = last.then(work, work);
    last = next.catch(() => undefined);
    return next;
  };

  return {
    view() {
      const person = opts.person();
      const waiting = pending.get(person);
      if (waiting && waiting.until <= now()) stopWaiting(person);
      const { address, workspace, savedAt, people } = state;
      return { address, workspace: workspace?.name ?? null, savedAt, signedInAs: people[person]?.name ?? null, waiting: pending.has(person), problem: problems.get(person) ?? null };
    },

    async connect(typed) {
      const person = opts.person();
      const address = addressOf(typed, opts.callback === null);
      if (!address) throw fail("This is not the address of a DraftMesh.", "Enter the address you open DraftMesh at in your browser. It starts with https://.");
      if (state.address !== null && state.address !== address) throw fail("The documentation is saved to another DraftMesh.", 'Choose "Use another DraftMesh" first.');
      problems.delete(person);
      stopWaiting(person);
      const listener = opts.callback ? null : await listen(async (answer) => this.finish(person, answer));
      try {
        const started = await oauth.start(address, opts.callback ? opts.callback() : listener!.address);
        stopWaiting(person);
        pending.set(person, { address, started, until: now() + SIGN_IN_MS, listener });
        listener?.closeAfter(SIGN_IN_MS);
        await opts.openExternal(started.url);
      } catch (error) {
        listener?.close();
        pending.delete(person);
        throw error;
      }
    },

    async finish(person, answer) {
      const waiting = pending.get(person);
      if (!waiting || waiting.until <= now() || answer.get("state") !== waiting.started.state) {
        return { ok: false, title: "This sign-in is not valid any more", message: "Go back to the Deployer and sign in to DraftMesh again.", address: null };
      }
      const { address, started } = waiting;
      // The page waits for this to be over, and the listener answers first.
      pending.delete(person);
      waiting.listener?.closeAfter(1000);
      try {
        const issuer = answer.get("iss");
        const code = answer.get("code");
        if (answer.get("error") === "access_denied") throw fail("The sign-in to DraftMesh was declined.", "Sign in again, and approve the Deployer there.");
        if (!code || (issuer !== null && issuer.replace(/\/+$/, "") !== started.client.issuer.replace(/\/+$/, ""))) throw fail("The sign-in to DraftMesh did not work.", "Sign in again.");
        const signIn: SignIn = { ...await oauth.finish(address, started, code), client: started.client, name: "" };
        const me = await tool({ person, address, signIn }, "whoami");
        signIn.name = typeof me.onBehalfOf?.displayName === "string" ? me.onBehalfOf.displayName.slice(0, 200) : "your account";
        // On a server, somebody else can have been faster.
        if (state.address !== null && state.address !== address) throw fail("The documentation is saved to another DraftMesh.", "Another administrator signed in to a different one meanwhile.");
        keep(state.address === address ? { people: { ...state.people, [person]: signIn } } : { ...EMPTY, address, people: { [person]: signIn } });
        return { ok: true, title: "You are signed in to DraftMesh", message: "Close this tab and go back to the Deployer.", address };
      } catch (error) {
        const { title, hint } = (error instanceof DeployError ? error : fail("The sign-in to DraftMesh did not work.", "Sign in again.")).user;
        problems.set(person, { title, hint });
        return { ok: false, title: title.replace(/\.$/, ""), message: `${hint} You can close this tab.`, address };
      }
    },

    workspaces: async () => workspaces(session()).catch((error) => { throw understood(error); }),

    save: (documentation, pictures, place) => inTurn(async () => {
      try {
        const at = session();
        const workspace = await settle(at, place);
        // Right away: what follows can fail, and must not create a second one.
        keep({ workspace });
        // The pictures first, so that the document never shows one that is not there.
        for (const picture of pictures) await savePicture(at, workspace.id, picture);
        const replaced = await savePages(at, workspace.id, documentation.pages);
        const paths = documentation.pages.map(({ path }) => path);
        const kept = await removePages(at, workspace.id, Object.keys(state.pages).filter((path) => !paths.includes(path)));
        const names = pictures.map(({ name }) => name);
        const old = state.pictures.filter((name) => !names.includes(name) && !kept.some((path) => state.pages[path]!.includes(`images/${name})`)));
        keep({ pages: Object.fromEntries(documentation.pages.map(({ path, markdown }) => [path, markdown])), pictures: names, savedAt: new Date(now()).toISOString() });
        // Nothing shows them any more. One that stays does no harm.
        for (const name of old) await removePicture(at, workspace.id, name).catch(() => undefined);
        return { workspace: workspace.name, replaced, kept: kept.map((path) => path.replace(/^.*\/|\.md$/g, "")) };
      } catch (error) {
        throw understood(error);
      }
    }),

    async open() {
      if (!state.address || !state.workspace) throw fail("There is nothing in DraftMesh yet.", "Save the documentation there first.");
      await opts.openExternal(pageOf(state.address, state.workspace.id));
    },

    disconnect() {
      stopWaiting(opts.person());
      problems.delete(opts.person());
      keep({ ...EMPTY, people: {} });
    },

    forget(person) {
      stopWaiting(person);
      problems.delete(person);
      forget(person);
    },

    close() {
      for (const person of [...pending.keys()]) stopWaiting(person);
    },
  };
}
