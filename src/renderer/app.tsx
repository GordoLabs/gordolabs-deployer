import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppInfo, BackupView, DeployerApi, DeploymentView, Environment, FieldErrors, ListedProduct, ProductId, ProductInfo, Result, SettingsInput, SourceView, TargetId, TargetOptions, Usage, UserError } from "../shared/contract";
import { suggestTarget } from "../shared/suggest";
import { Rail, type Work } from "./rail";
import { AiToolsPage } from "./screens/ai-tools";
import { BackUpDialog, Backups } from "./screens/backups";
import { Connect } from "./screens/connect";
import { Data } from "./screens/data";
import { Documentation } from "./screens/documentation";
import { Arrivals, HERE, MoveDialog, Moved } from "./screens/move";
import { People, type ServerSession } from "./screens/people";
import { hasUpdate, useUpdates } from "./screens/updates";
import { Review } from "./screens/review";
import { AbandonDialog, DeleteDialog, Deploying, Failed, Finish, Manage, Off, Removing, TurnOffDialog } from "./screens/run";
import { Address, Server, SignIn, type OptionsState, type SettingsProps } from "./screens/settings";
import { AddProduct, DEPLOYER_OFFER, offersOf, Products, Source, SwitchDialog } from "./screens/source";
import { UsageQuestions } from "./screens/usage";
import { ChooseProduct, Home, Welcome, Where, type FirstChoices } from "./screens/start";
import {
  firstIncomplete, isBefore, isUnderWay, mergeSettings, neighbour, numberErrors, railStep, screenFor, sortErrors, stepsFor, whatOf, withClientSecret,
  type ConfigStep, type StepId, type Visit,
} from "./steps";
import { Edition, Page, useFocusInvalid, useRunner, type Runner } from "./ui";

type Route = { at: "home" } | { at: "choose" } | { at: "usage"; product: ProductId } | { at: "new"; product: ProductId; usage?: Usage; backup?: BackupView } | { at: "backups" } | { at: "products" } | { at: "add"; from?: "choose" } | { at: "source"; product: ProductId } | { at: "people" } | { at: "ai-tools" } | { at: "arrivals" } | { at: "documentation" } | { at: "open"; id: string };

interface AppProps {
  api: DeployerApi;
  /** On a Deployer server: who is signed in, and the calls about people. */
  server?: ServerSession;
  initialRoute?: Route;
}

export const App = (props: AppProps) => <Edition value={props.server ? "server" : "app"}><Start {...props} /></Edition>;

function Start({ api, server, initialRoute = { at: "home" } }: AppProps) {
  const [views, setViews] = useState<ReadonlyMap<string, DeploymentView> | null>(null);
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [products, setProducts] = useState<ProductInfo[]>([]);
  const [listed, setListed] = useState<ListedProduct[]>([]);
  const [sources, setSources] = useState<Readonly<Record<ProductId, SourceView>>>({});
  const [route, setRoute] = useState<Route>(initialRoute);
  const [notice, setNotice] = useState<string | null>(null);
  /** What somebody said about the use of the last product, for the next one. */
  const [answers, setAnswers] = useState<Usage | null>(null);
  const [attempt, setAttempt] = useState(0);
  /** Counts the ways back to a status page: each opens it afresh, whatever step of the deployment was on screen. */
  const [returns, setReturns] = useState(0);
  const { list: underWay, seen } = useWork(views);
  const runner = useRunner();
  const { quiet, setError } = runner;
  const updating = useUpdates(server);
  const known = useRef<ReadonlyMap<string, DeploymentView>>(new Map());
  known.current = views ?? known.current;

  useEffect(() => {
    // Subscribed before listing: an event is always newer than the list's copy.
    const seen = new Map<string, DeploymentView | null>();
    const stopChange = api.onChange((view) => {
      seen.set(view.id, view);
      setViews((all) => all && new Map(all).set(view.id, view));
    });
    const stopRemoved = api.onRemoved((id) => {
      seen.set(id, null);
      const old = known.current.get(id);
      if (old?.stage === "removing") {
        const { domain } = old.settings;
        setNotice(`${domain} was deleted.`);
        void api.backups().then((all) => { if (all.some((backup) => backup.domain === domain)) setNotice(`${domain} was deleted. You can deploy it again under "Backups".`); }, () => undefined);
      }
      setViews((all) => {
        const rest = new Map(all);
        rest.delete(id);
        return all && rest;
      });
      setRoute((now) => (now.at === "open" && now.id === id ? { at: "home" } : now));
    });
    quiet(api.appInfo().then(setInfo));
    quiet(api.list().then((listed) => {
      const all = new Map(listed.map((v) => [v.id, v]));
      for (const [id, view] of seen) {
        if (view) all.set(id, view);
        else all.delete(id);
      }
      setViews(all);
    }));
    return () => {
      stopChange();
      stopRemoved();
    };
  }, [api, quiet, attempt]);

  const go = useCallback((next: Route) => {
    setError(null);
    setNotice(null);
    setRoute(next);
  }, [setError]);

  // The newest version changes with the hour, and with what other administrators do.
  const at = route.at === "open" ? route.id : route.at;
  const setSource = useCallback((source: SourceView) => setSources((all) => ({ ...all, [source.product]: source })), []);
  const loadProducts = useCallback(async () => {
    const [all, known] = await Promise.all([api.products(), api.listedProducts()]);
    setProducts(all);
    setListed(known);
    for (const source of await Promise.all(all.map(({ id }) => api.source(id)))) setSource(source);
  }, [api, setSource]);
  useEffect(() => { quiet(loadProducts()); }, [loadProducts, quiet, at, attempt]);

  const create = async ({ target, environment, source }: FirstChoices, product: ProductId, usage: Usage | null, replaces?: string, backup?: string): Promise<FieldErrors> => {
    const own = source === "common" ? undefined : source;
    const result = await runner.call("create", () => (
      backup ? api.create(target, product, environment ?? undefined, own, undefined, backup) : usage ? api.create(target, product, environment ?? undefined, own, usage) : own ? api.create(target, product, environment ?? undefined, own) : environment ? api.create(target, product, environment) : api.create(target, product)
    ));
    if (!result?.ok) return result?.fields ?? {};
    const view = result.value;
    setViews((all) => (all?.has(view.id) ? all : new Map(all).set(view.id, view)));
    go({ at: "open", id: view.id });
    // The old draft holds nothing; if it can't be removed it simply stays in the list.
    if (replaces) void api.forget(replaces).catch(() => {});
    return {};
  };

  const version = info?.version ?? "";
  const who = server && { name: server.me.name, onSignOut: server.signOut };
  const work: Work = { views: underWay, onOpen: (id) => { setReturns((n) => n + 1); go({ at: "open", id }); } };
  /** Nobody has to say how many people use a Deployer: it is for administrators, and the smallest server is enough. */
  const start = (product: ProductId) => () => go(product === "deployer" ? { at: "new", product } : { at: "usage", product });
  /** A listed product is only read from its repository now, so that nobody waits for the ones they don't use. */
  const choose = async (product: ProductId) => {
    const listing = products.some(({ id }) => id === product) ? undefined : listed.find(({ id }) => id === product);
    if (!listing) return start(product)();
    const result = await runner.call(`add ${product}`, () => api.addProduct({ repository: listing.repository, branch: listing.branch }));
    if (result?.ok) start(result.value.id)();
  };
  /** The product may have been taken off the list since, or the backup comes from another Deployer. */
  const redeploy = async (backup: BackupView) => {
    const { product, repository, branch } = backup;
    if (!products.some(({ id }) => id === product)) {
      const result = await runner.call(`deploy ${backup.id}`, () => api.addProduct({ repository, branch }));
      if (!result?.ok) return;
      if (result.value.id !== product) {
        return setError({ title: `${backup.productName} could not be found.`, hint: `Its repository now has another product. Add ${backup.productName} under "Products", then try again.` });
      }
    }
    go({ at: "new", product, backup });
  };
  const offers = offersOf(products, listed);
  const startAny = () => go({ at: "choose" });
  const open = route.at === "open" ? views?.get(route.id) : undefined;

  if (!views) {
    return (
      <Shell rail={<Rail target={null} current={null} view={null} canOpen={never} onOpen={noop} onHome={null} who={who} version={version} />}>
        {runner.error
          ? <Page key="broken" title="Your deployments could not be loaded" error={runner.error} primary={{ label: "Try again", onClick: () => { setError(null); setAttempt(attempt + 1); } }} />
          : <p className="loading" role="status">Loading…</p>}
      </Shell>
    );
  }
  if (open) {
    return (
      <Deployment
        key={`${open.id} ${returns}`} api={api} view={open} info={info} source={open.ownSource ?? sources[open.product] ?? null} common={sources[open.product] ?? null} onSource={setSource} who={who} onHome={() => go({ at: "home" })} onBackups={() => go({ at: "backups" })} work={work} onSeen={seen}
        onReplace={(choices) => create(choices, open.product, open.usage, open.id)} replacing={runner} staging={stagingOf(open, views)} session={server}
      />
    );
  }
  const home = views.size > 0;
  const chosen = route.at === "new" || route.at === "usage" ? products.find(({ id }) => id === route.product) : undefined;
  if (chosen && (route.at === "new" || route.at === "usage")) {
    const ask = () => go({ at: "usage", product: chosen.id });
    return (
      <Shell rail={<Rail target={null} current="where" view={null} canOpen={never} onOpen={noop} onHome={home ? () => go({ at: "home" }) : null} work={work} who={who} version={version} />}>
        {route.at === "usage" ? (
          <UsageQuestions
            key="usage" product={chosen} initial={answers ?? latestUsage(views)} back={{ label: "Back", onClick: () => go({ at: "home" }) }}
            onDone={(usage) => { setAnswers(usage); go({ at: "new", product: chosen.id, usage }); }} onSkip={() => go({ at: "new", product: chosen.id })}
          />
        ) : (
          <Where
            key="where" runner={runner} product={chosen} backup={route.backup} initial={route.backup ? route.backup.target : route.usage ? suggestTarget(route.usage) : "digitalocean"} common={sources[chosen.id] ?? null}
            usage={route.usage} onUsage={ask} onChoose={(choices) => create(choices, chosen.id, route.usage ?? null, undefined, route.backup?.id)}
            back={{ label: "Back", onClick: route.backup ? () => go({ at: "backups" }) : chosen.id === "deployer" ? () => go({ at: "home" }) : ask }}
          />
        )}
      </Shell>
    );
  }
  const links = [
    { label: "Products", onClick: () => go({ at: "products" }) },
    { label: "Backups", onClick: () => go({ at: "backups" }) },
    ...([...views.values()].some((view) => view.hasResources && view.move?.state !== "done") ? [{ label: "Documentation", onClick: () => go({ at: "documentation" }) }] : []),
    ...(hasUpdate(updating.updates) ? [{ label: "Update this Deployer", onClick: () => go({ at: "people" }) }] : []),
    ...(server?.me.access === "owner" ? [{ label: HERE, onClick: () => go({ at: "arrivals" }) }] : []),
    ...(server ? [{ label: "AI tools", onClick: () => go({ at: "ai-tools" }) }] : []),
    ...(server ? [{ label: server.me.access === "owner" ? "Administrators" : "Activity", onClick: () => go({ at: "people" }) }] : []),
  ];
  const back = () => go({ at: "home" });
  const toProducts = () => go({ at: "products" });
  const page = route.at === "source" ? sources[route.product] : undefined;
  const elsewhere = ["new", "usage", "choose", "products", "add", "source", "documentation", "backups"].includes(route.at) || (["people", "arrivals", "ai-tools"].includes(route.at) && server);
  const onDeployer = server ? undefined : start("deployer");
  return (
    <Shell rail={<Rail target={null} current={null} view={null} canOpen={never} onOpen={noop} onHome={elsewhere ? back : null} links={links} work={work} who={who} version={version} />}>
      {route.at === "source" ? (
        page
          ? <Source key="source" api={api} name={products.find(({ id }) => id === page.product)?.name ?? ""} source={page} onSource={setSource} onBack={toProducts} />
          : <p className="loading" role="status">Loading…</p>
      ) : route.at === "new" || route.at === "usage" || (route.at === "choose" && products.length === 0) ? (
        <p className="loading" role="status">Loading…</p>
      ) : route.at === "choose" ? (
        <ChooseProduct key="choose" runner={runner} offers={offers} onChoose={(product) => void choose(product)} onAdd={() => go({ at: "add", from: "choose" })} onBack={back} />
      ) : route.at === "products" ? (
        <Products
          key="products" api={api} runner={runner} offers={onDeployer ? [...offers, DEPLOYER_OFFER] : offers} sources={sources} onAdd={() => go({ at: "add" })} onBack={back}
          onSource={(product) => go({ at: "source", product })} onStart={(product) => void choose(product)} onChanged={() => quiet(loadProducts())}
        />
      ) : route.at === "add" ? (
        <AddProduct
          key="add" api={api}
          {...(route.from ? { onAdded: ({ id }: ProductInfo) => start(id)(), onBack: startAny } : { onAdded: toProducts, onBack: toProducts })}
        />
      ) : route.at === "backups" ? (
        <Backups key="backups" api={api} runner={runner} notice={notice} onDeploy={(backup) => void redeploy(backup)} onBack={back} />
      ) : route.at === "documentation" ? (
        <Documentation key="documentation" api={api} onBack={back} />
      ) : route.at === "people" && server ? (
        <People key="people" api={api} session={server} updating={updating} onBack={back} />
      ) : route.at === "ai-tools" && server ? (
        <AiToolsPage key="ai-tools" api={api} session={server} onBack={back} />
      ) : route.at === "arrivals" && server ? (
        <Arrivals key="arrivals" api={api} admin={server.admin} onBack={back} onOpen={(id) => go({ at: "open", id })} />
      ) : home ? (
        <Home
          api={api} runner={runner} source={homeSource(views, sources)} onSource={setSource} notice={notice} onOpen={(id) => go({ at: "open", id })} onNew={startAny} onDeployer={onDeployer}
          views={[...views.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))}
        />
      ) : (
        <Welcome api={api} runner={runner} notice={notice} onStart={startAny} onDeployer={onDeployer} />
      )}
    </Shell>
  );
}

/** People often set up several products for the same use. */
const latestUsage = (views: ReadonlyMap<string, DeploymentView>): Usage | null =>
  [...views.values()].filter((v) => v.usage).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.usage ?? null;

/** The deployments to lead back to: those under way, and those that ended while their status page was not open. */
function useWork(views: ReadonlyMap<string, DeploymentView> | null) {
  const [followed, setFollowed] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const begun = [...(views?.values() ?? [])].filter((v) => isUnderWay(v) && !followed.has(v.id));
    if (begun.length > 0) setFollowed(new Set([...followed, ...begun.map((v) => v.id)]));
  }, [views, followed]);
  /** The outcome has been on screen. */
  const seen = useCallback((id: string) => setFollowed((all) => new Set([...all].filter((other) => other !== id))), []);
  return { list: [...(views?.values() ?? [])].filter((v) => isUnderWay(v) || followed.has(v.id)), seen };
}

/** The one to tell about when a page speaks for all: a problem first, then the look that is longest ago. */
function homeSource(views: ReadonlyMap<string, DeploymentView>, sources: Readonly<Record<ProductId, SourceView>>): SourceView | null {
  const all = [...views.values()];
  const common = [...new Set(all.filter((view) => !view.ownSource).map((view) => view.product))].flatMap((product) => sources[product] ?? []);
  const used = [...common, ...all.flatMap((view) => view.ownSource ?? [])];
  return used.find((source) => source.problem) ?? used.sort((a, b) => (a.checkedAt ?? "").localeCompare(b.checkedAt ?? ""))[0] ?? null;
}

/** The staging servers whose version a production server can be updated to. */
const stagingOf = (view: DeploymentView, views: ReadonlyMap<string, DeploymentView>): DeploymentView[] =>
  view.environment !== "production" || view.settings.image.kind !== "release" ? []
    : [...views.values()].filter((v) => v.product === view.product && v.environment === "staging" && v.stage === "ready" && v.settings.image.kind === "release");

const never = () => false;
const noop = () => {};

function Shell({ rail, announce, children }: { rail: React.ReactNode; announce?: string; children: React.ReactNode }) {
  return (
    <div className="shell">
      {rail}
      <main>{children}</main>
      <div className="sr-only" role="status" aria-live="polite">{announce}</div>
    </div>
  );
}

/** What a screen reader hears as the work moves on. */
export function announcement(view: DeploymentView): string {
  switch (view.stage) {
    case "planning":
    case "applying":
    case "removing": return view.progress.find((s) => s.state === "active")?.label ?? "";
    case "review": return "The plan is ready.";
    case "ready": return "Your server is ready.";
    case "off": return view.off === "partly" ? "The deployment is only partly turned off." : "The deployment is turned off.";
    case "moved": return view.move?.state === "done" ? "The web Deployer has taken over." : "";
    case "finishing": {
      const { dns, install, site, restore } = view.finishing ?? {};
      const parts = [
        dns?.state === "resolved" ? "The address works." : dns?.problem ? "The app could not write the address record." : dns?.state === "proxied" ? "Waiting for the site to open through Cloudflare." : dns?.state === "wrong" ? "The address points somewhere else." : "Waiting for the address.",
        install?.state === "done" ? `${whatOf(view).Name} is installed.` : `Installing ${whatOf(view).name}.`,
      ];
      return [...parts, site?.state === "done" ? "The site is up." : "", restore?.state === "active" ? "Putting the data back." : ""].join(" ").trim();
    }
    default: return "";
  }
}

/** The provider's pick lists for the region in the form. Late answers for another region are dropped. */
function useOptions(api: DeployerApi, id: string, wanted: boolean, region: string, connection: number): OptionsState {
  const [state, setState] = useState<{ value: TargetOptions | null; region: string; connection: number; error: UserError | null }>(
    { value: null, region: "", connection: 0, error: null },
  );
  const [attempt, setAttempt] = useState(0);
  // Another account has other domains, regions and sizes.
  const value = state.connection === connection ? state.value : null;
  const current = value !== null && (region === state.region || region === "");
  const need = wanted && !current;
  useEffect(() => {
    if (!need) return;
    let live = true;
    setState((s) => ({ ...s, error: null }));
    const failed = (error: UserError) => live && setState((s) => ({ ...s, error }));
    api.options(id, region || undefined).then(
      (result) => {
        if (!live) return;
        if (result.ok) setState({ value: result.value, region: region || result.value.defaults.region, connection, error: null });
        else failed(result.error);
      },
      () => failed({ title: "The choices could not be loaded.", hint: "Check your internet connection, then try again." }),
    );
    return () => { live = false; };
  }, [api, id, need, region, connection, attempt]);
  return { value, current, loading: need && state.error === null, error: need ? state.error : null, retry: () => setAttempt((n) => n + 1) };
}

function Deployment({ api, view, info, source, common, onSource, who, onHome, onBackups, work, onSeen, onReplace, replacing, staging, session }: {
  api: DeployerApi; view: DeploymentView; info: AppInfo | null; source: SourceView | null; common: SourceView | null; onSource: (source: SourceView) => void;
  who?: { name: string; onSignOut: () => void }; onHome: () => void; onBackups: () => void; work: Work; onSeen: (id: string) => void;
  onReplace: (choices: FirstChoices) => Promise<FieldErrors>; replacing: Runner; staging: DeploymentView[]; session: ServerSession | undefined;
}) {
  const { id, target, stage } = view;
  const runner = useRunner();
  const { setError } = runner;
  const [visit, setVisit] = useState<Visit | null>(() => (stage === "draft" ? { step: firstIncomplete(view) } : null));
  const [edits, setEdits] = useState<Partial<SettingsInput>>({});
  const [errors, setErrors] = useState<FieldErrors>({});
  const [deleting, setDeleting] = useState(false);
  const [abandoning, setAbandoning] = useState(false);
  const [turningOff, setTurningOff] = useState(false);
  const [backingUp, setBackingUp] = useState<"keep" | "delete" | null>(null);
  const [moving, setMoving] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [connection, setConnection] = useState(0);

  // Once the app is at work, whatever screen was open is over.
  const working = stage === "planning" || stage === "applying" || stage === "removing";
  useEffect(() => {
    if (!working) return;
    setVisit(null);
    setEdits({});
    setErrors({});
    setDeleting(false);
    setAbandoning(false);
    setTurningOff(false);
    setBackingUp(null);
    setSwitching(false);
    setError(null);
  }, [working, setError]);

  const screen = screenFor(view, visit);
  // The page that tells how the work goes, or how it ended.
  const onStatus = ["deploy", "finish", "removing", "failed", "manage", "off"].includes(screen);
  const underWay = isUnderWay(view);
  useEffect(() => {
    if (onStatus && !underWay) onSeen(id);
  }, [onStatus, underWay, onSeen, id]);
  const connected = view.credentials !== "missing";
  const options = useOptions(
    api, id, target !== "server" && connected && !working && ["address", "server", "data", "signin", "review"].includes(screen),
    edits.region ?? view.settings.region, connection,
  );
  const form = useMemo(() => mergeSettings(view, edits, options.value), [view, edits, options.value]);

  // The server step has no fields until the lists are there.
  useFocusInvalid(errors, `${screen} ${options.value !== null}`);

  const go = (next: Visit | null) => {
    setError(null);
    // Edits only travel between the setup steps; the review shows what is saved.
    if (!next || next.step === "review") setEdits({});
    setVisit(next);
  };
  const leave = (step: ConfigStep) => {
    const next = neighbour(view, step, 1);
    go(visit?.then !== undefined ? visit.then : next && { step: next });
  };
  const connectFirst = (then: Visit | null) => go({ step: "connect", then });
  /** The server's choices come from the account, and so does the address record the app creates. */
  const needsAccount = (step: ConfigStep) =>
    step === "server" || (step === "address" && target !== "server" && view.settings.dnsZone !== "");
  const visitStep = (next: Visit) => (needsAccount(next.step) && !connected ? connectFirst(next) : go(next));

  /** Shows field errors on the step that owns them. */
  const showErrors = (fields: FieldErrors, error: UserError, then: Visit | null = { step: "review" }) => {
    const { step, unknown } = sortErrors(view, fields);
    if (unknown.length > 0) setError({ ...error, hint: unknown.join(" ") });
    setErrors(fields);
    if (step && step !== screen) setVisit({ step, then });
  };

  /** Runs something that needs the account, or goes to connect first and comes back without running it. */
  const act = async (name: string, work: () => Promise<Result<null>>, back: Visit | null = null) => {
    if (!connected) return connectFirst(back);
    const result = await runner.call(name, work, true);
    if (!result || result.ok || !result.fields) return;
    setError(result.error);
    showErrors(result.fields, result.error, back);
  };

  const save = async (step: ConfigStep, change: Partial<SettingsInput> = {}) => {
    const next = { ...edits, ...change };
    setEdits(next);
    setErrors({});
    const input = withClientSecret(view, mergeSettings(view, next, options.current ? options.value : null));
    const wrong = numberErrors(target, input);
    const result: Result<DeploymentView> | undefined = Object.keys(wrong).length > 0
      ? { ok: false, error: { title: "Some settings need your attention.", hint: "Correct the marked fields, then save again." }, fields: wrong }
      : await runner.call("save", () => api.saveSettings(id, input), true);
    if (!result) return;
    if (result.ok) {
      setEdits({});
      leave(step);
      return;
    }
    if (!result.fields) return;
    const { step: owner, unknown } = sortErrors(view, result.fields);
    // On the way through setup, a later step's blanks are not this step's problem.
    if (owner && unknown.length === 0 && isBefore(view, step, owner) && visit?.then === undefined) leave(step);
    else showErrors(result.fields, result.error);
  };

  /** The place stays, so the draft does too. */
  const rechoose = async ({ environment, source: next }: FirstChoices): Promise<FieldErrors> => {
    if (next && !(next === "common" && !view.ownSource)) {
      const result = await replacing.call("switch", () => api.switchSource(id, next));
      if (!result?.ok) return result?.fields ?? {};
    }
    if (environment === view.environment || (await replacing.call("label", () => api.setEnvironment(id, environment)))?.ok) leave("where");
    return {};
  };

  const plan = (anew?: true) => act("plan", () => (anew ? api.plan(id, anew) : api.plan(id)), screen === "failed" ? null : { step: "review" });
  const setSsh = (open: boolean) => act("ssh", () => api.setSsh(id, open));
  const setLimit = (on: boolean) => act("limit", () => api.setWebLimit(id, on));

  /** Drops the plan, and with it the changes to a running server that were not deployed. */
  const discard = async () => {
    if ((await runner.call("discard", () => api.discardPlan(id)))?.ok) go(null);
  };

  const open = (step: ConfigStep) => {
    if (step === "review") return go({ step });
    visitStep({ step, then: stage === "draft" && screen !== "review" ? visit?.then : { step: "review" } });
  };

  const current = railStep(view, screen);
  const canOpen = (step: StepId) => {
    if (runner.busy !== null || working || step === "deploy" || step === "finish") return false;
    if (step === "where" && view.hasResources) return false;
    if (stage === "off" && !view.rebuilds && step !== "connect") return false;
    const steps = stepsFor(target, view.about);
    return current === null || steps.indexOf(current) > steps.indexOf(step);
  };

  const previous = (step: ConfigStep) => {
    if (visit?.then !== undefined) {
      const { then } = visit;
      return { label: "Cancel", onClick: () => { setErrors({}); go(then); } };
    }
    const before = neighbour(view, step, -1);
    if (!before) return { label: "Back", onClick: onHome };
    if (before === "where" && view.hasResources) return undefined;
    return { label: "Back", onClick: () => { setError(null); setErrors({}); setVisit({ step: before }); } };
  };

  const settings = (step: ConfigStep): SettingsProps => ({
    api, runner, view, form, options, errors, back: previous(step),
    edit: (change) => setEdits((now) => ({ ...now, ...change })),
    saveLabel: runner.busy === "save" ? "Saving…" : visit?.then !== undefined ? "Save" : "Continue",
    onSave: (change) => void save(step, change),
  });

  const askDelete = () => (connected ? (setError(null), setDeleting(true)) : connectFirst(null));
  const askAbandon = () => { setError(null); setAbandoning(true); };
  const askTurnOff = () => (connected ? (setError(null), setTurningOff(true)) : connectFirst(null));
  const askBackUp = (then: "keep" | "delete") => {
    if (!connected) return connectFirst(null);
    setError(null);
    setTurningOff(false);
    setDeleting(false);
    setBackingUp(then);
  };
  const shared = { api, runner, view };

  const content = () => {
    switch (screen) {
      case "where":
        return (
          <Where
            runner={replacing} product={view.about} initial={target} environment={view.environment} usage={view.usage} back={previous("where")}
            common={common} own={view.ownSource}
            onChoose={(choices) => (choices.target === target ? rechoose(choices)
              // The choice from before goes with it.
              : onReplace({ ...choices, source: choices.source ?? (view.ownSource ? { repository: view.ownSource.repository, branch: view.ownSource.branch } : "common") }))}
          />
        );
      case "connect": return <Connect {...shared} info={info} back={previous("connect")} onDone={() => { setConnection((n) => n + 1); leave("connect"); }} />;
      case "address": return <Address {...settings("address")} info={info} />;
      case "server": return <Server {...settings("server")} onConnect={() => connectFirst({ step: "server", ...(visit?.then !== undefined ? { then: visit.then } : {}) })} />;
      case "data": return <Data {...settings("data")} />;
      case "signin": return <SignIn {...settings("signin")} source={source} />;
      case "review":
        return (
          <Review
            {...shared} options={options.value} onEdit={open} onPlan={() => void plan()} onReplace={() => void plan(true)}
            onDeploy={() => void act("apply", () => api.apply(id), { step: "review" })}
            back={stage === "review"
              ? { label: view.hasResources ? "Cancel the changes" : "Back", onClick: () => void discard(), disabled: runner.busy !== null }
              : stage === "draft" ? { label: "Back", onClick: () => go({ step: "signin" }) }
              : { label: "Cancel", onClick: () => go(null) }}
          />
        );
      case "deploy": return <Deploying {...shared} />;
      case "finish": return <Finish {...shared} info={info} onChange={() => go({ step: "review" })} onDelete={askDelete} onTurnOff={askTurnOff} onDiscard={() => void discard()} onAbandon={askAbandon} />;
      case "removing": return <Removing {...shared} />;
      case "failed":
        return (
          <Failed
            {...shared} onChange={() => go({ step: "review" })} onDelete={askDelete} onTurnOff={askTurnOff} onAbandon={askAbandon}
            info={info} onAllow={() => void setSsh(true)} onOpen={() => void setLimit(false)} onDiscard={() => void discard()} onConnect={() => connectFirst(null)} onReplace={() => void plan(true)}
            onRetry={() => (view.removalFailed ? askDelete() : view.finishing ? void runner.call("resume", () => api.resume(id)) : void plan())}
          />
        );
      case "manage":
        return (
          <Manage
            {...shared} info={info} source={source} onSource={onSource} onChange={() => go({ step: "review" })} onDelete={askDelete} onTurnOff={askTurnOff} onAbandon={askAbandon}
            onSsh={(on) => void setSsh(on)} onLimit={(on) => void setLimit(on)} onUpgrade={() => void act("upgrade", () => api.upgrade(id))}
            onSwitch={() => (connected ? (setError(null), setSwitching(true)) : connectFirst(null))}
            staging={staging} session={session} onPromote={(from) => void act("promote", () => api.promote(id, from))}
            onBackUp={() => askBackUp("keep")} onBackups={onBackups}
            onDiscard={() => void discard()} onMove={() => { setError(null); setMoving(true); }} onReplaceKey={() => void act("key", () => api.replaceKey(id))}
          />
        );
      case "off":
        return (
          <Off
            {...shared} onTurnOn={() => void act("on", () => api.turnOn(id))} onTurnOff={() => void act("off", () => api.turnOff(id))} onConnect={() => connectFirst(null)}
            onChange={() => go({ step: "review" })} onDiscard={() => void discard()} onDelete={askDelete} onAbandon={askAbandon}
          />
        );
      case "moved": return <Moved {...shared} />;
    }
  };

  return (
    <Shell
      announce={announcement(view)}
      rail={(
        <Rail
          target={target} current={current} view={view} failed={screen === "failed"} canOpen={canOpen} onOpen={(s) => open(s as ConfigStep)}
          onHome={onHome} work={onStatus ? { ...work, views: work.views.filter((v) => v.id !== id) } : work} who={who} version={info?.version ?? ""}
        />
      )}
    >
      <div className="screen" key={screen}>{content()}</div>
      {deleting && <DeleteDialog {...shared} onBackUp={() => askBackUp("delete")} onClose={() => setDeleting(false)} />}
      {turningOff && <TurnOffDialog {...shared} onBackUp={() => askBackUp("delete")} onConfirm={() => void act("off", () => api.turnOff(id))} onClose={() => { setError(null); setTurningOff(false); }} />}
      {backingUp && <BackUpDialog {...shared} initial={backingUp} onClose={() => { setError(null); setBackingUp(null); }} />}
      {moving && stage === "ready" && <MoveDialog {...shared} onClose={() => setMoving(false)} />}
      {switching && stage === "ready" && source && (
        <SwitchDialog
          {...shared} source={source} onClose={() => { setError(null); setSwitching(false); }}
          onRefused={(fields, error) => { setSwitching(false); setError(error); showErrors(fields, error, null); }}
        />
      )}
      {abandoning && <AbandonDialog {...shared} onClose={() => setAbandoning(false)} />}
    </Shell>
  );
}
