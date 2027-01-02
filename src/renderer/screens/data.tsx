// Where the database and the files of a product are kept: on its server, in the same cloud account, or somewhere of the user's own.
import { useState } from "react";
import { answerField, DATABASE_PASSWORD, STORAGE_SECRET } from "../../shared/contract";
import type { DatabaseEngine, DatabaseSettings, DeploymentView, StorageSettings } from "../../shared/contract";
import { DATA_SERVER_DISK_GB, databaseAccount, ENGINES, hasDataServer, MANAGED_DATABASE, MANAGED_STORAGE, storageAccount } from "../../shared/data-services";
import { databaseProblem, filesProblem, isSamePlace, movingTo, type Moving, type Places } from "../../shared/moves";
import { pickSize } from "../../shared/suggest";
import { DATABASE_PRICING, suggestionFor, TARGETS, usableSizes, usd, whatOf } from "../steps";
import { Checkbox, type CardChoice, Help, LinkButton, Page, Panel, RadioCards, SelectField, TextField, useSay } from "../ui";
import type { SettingsProps } from "./settings";

type OwnDatabase = Extract<DatabaseSettings, { kind: "own" }>;
type OwnStorage = Extract<StorageSettings, { kind: "own" }>;
type Machine = Extract<DatabaseSettings, { kind: "machine" }>;
type Place = "here" | "dynamodb" | "machine" | "shared" | "managed" | "own";

const trimDatabase = (database: DatabaseSettings | null): DatabaseSettings | null =>
  database?.kind === "own" ? { ...database, host: database.host.trim(), name: database.name.trim(), username: database.username.trim() } : database;
const trimStorage = (storage: StorageSettings | null): StorageSettings | null =>
  storage?.kind === "own"
    ? { ...storage, endpoint: storage.endpoint.trim().replace(/\/+$/, ""), region: storage.region.trim(), bucket: storage.bucket.trim(), accessKeyId: storage.accessKeyId.trim() } : storage;

/** Also keeps what was typed for a place while another one is looked at. */
function useSecret({ view, form, edit, errors }: Pick<SettingsProps, "view" | "form" | "edit" | "errors">, id: string, sameAccount: boolean) {
  const set = (value: string) => {
    const { [id]: _old, ...others } = form.secretAnswers ?? {};
    edit({ secretAnswers: value === "" ? others : { ...others, [id]: value } });
  };
  return { value: form.secretAnswers?.[id] ?? "", error: errors[answerField(id)], kept: view.answered.includes(id) && sameAccount, set };
}

/** The same words for both, so that the choice is learned once. */
const ownText = (view: DeploymentView, what: string) => `You already have ${what}. The app only connects ${whatOf(view).name} to it.`;

function DatabaseChoice(props: SettingsProps) {
  const { api, runner, view, form, edit, options, errors } = props;
  const { database } = form;
  const { engines, dynamodb } = view.about.database!;
  const { name, Name } = whatOf(view);
  const managed = engines.includes("postgres") ? MANAGED_DATABASE[view.target] : null;
  const sizes = options.value?.databases ?? [];
  const suggested = suggestionFor(view);
  // A region may have no managed database.
  const better: Place = suggested && !(suggested.database === "managed" && sizes.length === 0) ? suggested.database : "here";
  const now = view.dataMoves && { database: view.dataMoves.database };
  const mark = (place: Place) => (now ? (place === (now.database?.kind ?? "here") ? "Now" : undefined) : place === better ? "Recommended" : undefined);
  // The data can only go to the kind of database it is in.
  const fits = (to: DatabaseSettings | null) => (now ? databaseProblem(view.about, now.database, to) : null);
  const ownOf = (engine: DatabaseEngine): OwnDatabase => ({ kind: "own", engine, host: "", port: ENGINES[engine].port, name: "", username: "", tls: true });
  const kinds = engines.filter((engine) => fits(ownOf(engine)) === null);
  const first = kinds[0] ?? engines[0] ?? "postgres";
  const blocked = (to: DatabaseSettings | null) => fits(to) ?? undefined;
  const saved = view.settings.database;
  const [own, setOwn] = useState<OwnDatabase>(
    database?.kind === "own" ? database : saved?.kind === "own" ? saved
      : ownOf(first),
  );
  const machineSizes = usableSizes(options.value?.sizes ?? [], { kind: "release" }, 2);
  const [machine, setMachine] = useState<Machine>(
    database?.kind === "machine" ? database : saved?.kind === "machine" ? saved
      : { kind: "machine", engine: first, size: options.value?.defaults.size ?? "", diskGb: DATA_SERVER_DISK_GB },
  );
  const changeMachine = (part: Partial<Machine>) => {
    const next = { ...machine, ...part };
    setMachine(next);
    edit({ database: next });
  };
  const others = view.dataServers.filter((s) => s.region === form.region && (kinds.length > 0 ? kinds : engines).includes(s.engine));
  const shared = (id: string): DatabaseSettings => ({ kind: "shared", engine: others.find((s) => s.id === id)!.engine, from: id });
  const password = useSecret(props, DATABASE_PASSWORD, databaseAccount(saved) === databaseAccount(trimDatabase(database)));
  const change = (part: Partial<OwnDatabase>) => {
    const next = { ...own, ...part };
    setOwn(next);
    edit({ database: next });
  };
  const diskFixed = view.dataFixed || now?.database?.kind === "machine";
  const choices: CardChoice<Place>[] = [
    { value: "here", title: "On the server", badge: mark("here"), blocked: blocked(null), text: `${Name} runs its own database there. Nothing else to set up or pay for.` },
    ...(hasDataServer(view.target) && engines.length > 0
      ? [{ value: "machine" as const, title: "On a data server of its own", badge: mark("machine"), blocked: blocked(machine), text: `The app creates a second server in your ${TARGETS[view.target].account}, for this database. Other products can use it later. Costs extra every month.` }] : []),
    ...(others.length > 0 || database?.kind === "shared"
      ? [{ value: "shared" as const, title: others.length > 1 ? "On the data server of another product" : `On the data server of ${others[0]?.name ?? view.dataServer}`, badge: now ? mark("shared") : undefined, blocked: others[0] && blocked(shared(others[0].id)), text: `${Name} gets a database of its own there, next to the one of the other product. Costs nothing extra.` }] : []),
    ...(managed && (sizes.length > 0 || database?.kind === "managed")
      ? [{ value: "managed" as const, title: managed, badge: mark("managed"), blocked: blocked({ kind: "managed", size: "" }), text: `The app creates it in your ${TARGETS[view.target].account}. ${TARGETS[view.target].name} keeps it up to date and makes backups. Costs extra every month.` }] : []),
    ...(dynamodb && view.target === "aws"
      ? [{ value: "dynamodb" as const, title: "Amazon DynamoDB", badge: now ? mark("dynamodb") : undefined, blocked: blocked({ kind: "dynamodb" }), text: "The app creates the tables in your AWS account. They grow by themselves, and you pay for what is used." }] : []),
    ...(engines.length > 0
      ? [{ value: "own" as const, title: "A database of your own", badge: now ? mark("own") : undefined, blocked: blocked(own), text: ownText(view, engines.length === 1 ? `a ${ENGINES[engines[0]!].name} server` : "a database server") }] : []),
  ];
  return (
    <>
      <RadioCards
        legend="Database" value={database === null ? "here" : database.kind} error={errors.database} disabled={view.dataFixed} choices={choices}
        hint={managed && options.value && sizes.length === 0 && database?.kind !== "managed" ? `The app can't offer ${managed} here: the region has none, or your account's sign-in details don't allow it.` : undefined}
        onChange={(place) => {
          // A password typed for one place is never sent to another.
          password.set("");
          edit({ database: place === "here" ? null : place === "own" ? own : place === "dynamodb" ? { kind: "dynamodb" } : place === "shared" ? shared(others[0]!.id) : place === "machine" ? { ...machine, size: machine.size || (options.value?.defaults.size ?? "") } : { kind: "managed", size: pickSize(sizes, { memoryGb: suggested?.databaseMemoryGb ?? 0 }) ?? "" } });
        }}
      />
      <Help question="Where should the database be?">
        <p><b>On the server</b> is enough for most teams. The database is on the data disk, and the backup of that disk covers it. Somebody has to make those backups.</p>
        {hasDataServer(view.target) && engines.length > 0 && <p><b>On a data server of its own:</b> Choose it if the database needs more room or memory than the server of {name} has, or if you want the two kept apart. You run it yourself: somebody has to back up its disk as well.</p>}
        {hasDataServer(view.target) && engines.length > 0 && <p><b>On the data server of another product:</b> Choose it if you want one place for all databases, to look after and to pay for. No product can read the database of another, but they share the memory and the disk, and are all away when the server is. {others.length === 0 && "You have none that fits yet: give the first product a data server of its own. Then products that you set up later in the same account and region can use it too."}</p>}
        {managed && <p><b>{managed}:</b> Choose it if losing a day of work would hurt. It has daily backups of its own, and goes on working when the server is replaced. It is a second thing on the bill.</p>}
        {dynamodb && view.target === "aws" && <p><b>Amazon DynamoDB:</b> Choose it if the use goes up and down a lot, or if you want no database server at all. There is no size to choose. AWS can bring back any second of the last 35 days.</p>}
        {engines.length > 0 && <p><b>A database of your own:</b> Choose it if your organization has a database server that somebody looks after. Ask them for an empty database and a user that owns it.</p>}
        <p><b>Later:</b> {view.about.database!.own
          ? <>You can move the database, and the app brings the data along. {name} is offline until all of it is there. The kind of database stays the same{engines.length > 1 && ": the app can't turn one into another"}.</>
          : <>A database on the server can't move afterwards, because this version of {name} does not say how it can be copied. Between the other places it can, as long as the kind of database stays the same.</>}</p>
      </Help>
      {database?.kind === "machine" && (
        <Panel title="Your data server">
          {engines.length > 1 && (
            <SelectField
              label="Kind of database" value={database.engine} error={undefined} disabled={view.dataFixed || now !== null} choices={engines.map((value) => ({ value, label: ENGINES[value].name }))}
              onChange={(value) => changeMachine({ engine: value as DatabaseEngine })}
            />
          )}
          <RadioCards
            legend="Size of the data server" dense value={database.size} error={errors.databaseSize} onChange={(size) => changeMachine({ size })}
            hint="You can change it later. The database is then away for a few minutes."
            choices={machineSizes.map((s) => ({ value: s.value, title: s.label, text: s.detail, aside: s.monthlyUsd === undefined ? undefined : `${usd(s.monthlyUsd)} a month` }))}
          />
          <TextField
            label="Disk for the database" type="number" min={10} suffix="GB" value={Number.isNaN(database.diskGb) ? "" : String(database.diskGb)} error={errors.databaseDisk} disabled={diskFixed}
            hint={diskFixed ? "The disk can't be changed any more, because it holds the database." : "Leave room to grow: you can't change it after the deployment."}
            onChange={(text) => changeMachine({ diskGb: text === "" ? Number.NaN : Number(text) })}
          />
          <p>Only the server of {name} can connect to it, over the private network, and those of products that you choose it for later. The app makes up the password. Security updates of {ENGINES[database.engine].name} install themselves in the night to Sunday, and stop it for a few seconds.</p>
        </Panel>
      )}
      {database?.kind === "shared" && (
        <Panel title="The data server you share">
          {others.length > 1 && !view.dataFixed && (
            <SelectField
              label="Data server" value={database.from} error={undefined} choices={others.map((s) => ({ value: s.id, label: `${s.name} (${ENGINES[s.engine].name})` }))}
              onChange={(id) => edit({ database: shared(id) })}
            />
          )}
          <p>{Name} gets an empty {ENGINES[database.engine].name} database and a password that opens nothing else. The server of {name} joins the private network of the data server.</p>
          <p>The data server belongs to the other product. That one can't be deleted while {name} uses it.</p>
        </Panel>
      )}
      {database?.kind === "dynamodb" && (
        <Panel title="Amazon DynamoDB">
          <p>The server gets a key that opens these tables and nothing else. You pay for each read and write, for what is stored, and for the backups.</p>
          <LinkButton api={api} link="aws-dynamodb-pricing" runner={runner}>See the prices</LinkButton>
        </Panel>
      )}
      {database?.kind === "managed" && (
        <Panel title={managed ?? "Managed database"}>
          <RadioCards
            legend="Size of the database" dense value={database.size} error={errors.databaseSize} onChange={(size) => edit({ database: { kind: "managed", size } })}
            hint={`The smallest suits a small team. You can change it later${view.target === "digitalocean" ? " to a larger one" : ""}.`}
            choices={sizes.map((s) => ({ value: s.value, title: s.label, text: s.detail }))}
          />
          <LinkButton api={api} link={DATABASE_PRICING[view.target]!} runner={runner}>See the prices</LinkButton>
          {view.target === "gcp"
            ? <p>Nothing on the internet reaches it. Other servers in your project's default network can, but not get in without the password, which the app makes up.</p>
            : <p>Only the server can connect to it{view.target !== "digitalocean" && ", and nothing on the internet reaches it"}. The app makes up the password.</p>}
        </Panel>
      )}
      {database?.kind === "own" && (
        <Panel title="Your database">
          {now?.database?.kind === "own" && <p>The app copies nothing when you change only these details. Do that when you have moved the database yourself.</p>}
          <Help question="What does the database need?">
            <p><b>An empty database</b> that only {name} uses, and <b>a user that may create tables</b> in it.</p>
            <p><b>A way in.</b> The server of {name} has to reach it. If a firewall protects the database, let that server's address in. You see the address once the server exists, so the first installation can fail until then. Trying again is safe.</p>
            <p>If both are in one private network, use the address there. It is faster and safer than over the internet.</p>
            {view.target === "digitalocean" && <p><b>At DigitalOcean,</b> the server connects from an address that is not the fixed one the app shows, and that an update can change. So connect over the private network there, and let the Droplet in by its name.</p>}
          </Help>
          {engines.length > 1 && (
            <SelectField
              label="Kind of database" value={own.engine} error={undefined} disabled={view.dataFixed || now !== null} choices={engines.map((value) => ({ value, label: ENGINES[value].name }))}
              onChange={(value) => change({ engine: value as DatabaseEngine, ...(own.port === ENGINES[own.engine].port ? { port: ENGINES[value as DatabaseEngine].port } : {}) })}
            />
          )}
          <TextField label="Server" placeholder="db.example.com" value={own.host} error={errors.databaseHost} onChange={(host) => change({ host })} />
          <TextField
            label="Port" type="number" min={1} value={Number.isNaN(own.port) ? "" : String(own.port)} error={errors.databasePort}
            onChange={(text) => change({ port: text === "" ? Number.NaN : Number(text) })}
          />
          <TextField label="Name of the database" value={own.name} error={errors.databaseName} onChange={(text) => change({ name: text })} />
          <TextField label="User name" value={own.username} error={errors.databaseUsername} onChange={(username) => change({ username })} />
          <TextField
            label="Password" secret value={password.value} error={password.error} onChange={password.set}
            hint={password.kept ? "A password is saved. Leave this empty to keep it." : undefined}
          />
          <Checkbox
            label="Connect with encryption (TLS)" checked={own.tls} onChange={(tls) => change({ tls })}
            hint="Turn it off only for a database in the same private network that does not offer it."
          />
        </Panel>
      )}
    </>
  );
}

function StorageChoice(props: SettingsProps) {
  const { view, form, edit, errors } = props;
  const { storage } = form;
  const { Name, name } = whatOf(view);
  const { purpose } = view.about.storage!;
  const managed = MANAGED_STORAGE[view.target];
  const better = suggestionFor(view)?.storage === "managed";
  const now = view.dataMoves && { storage: view.dataMoves.storage };
  const mark = (place: Place, recommended: boolean) => (now ? (place === (now.storage?.kind ?? "here") ? "Now" : undefined) : recommended ? "Recommended" : undefined);
  const blocked = (to: StorageSettings | null) => (now ? filesProblem(view.about, now.storage, to) ?? undefined : undefined);
  const { moves, stay } = view.about.storage!;
  const saved = view.settings.storage;
  const [own, setOwn] = useState<OwnStorage>(
    storage?.kind === "own" ? storage : saved?.kind === "own" ? saved : { kind: "own", endpoint: "", region: "us-east-1", bucket: "", accessKeyId: "" },
  );
  const secret = useSecret(props, STORAGE_SECRET, storageAccount(saved) === storageAccount(trimStorage(storage)));
  const change = (part: Partial<OwnStorage>) => {
    const next = { ...own, ...part };
    setOwn(next);
    edit({ storage: next });
  };
  const choices: CardChoice<Place>[] = [
    { value: "here", title: "On the server", badge: mark("here", !better), blocked: blocked(null), text: `${Name} keeps them on its own server.` },
    ...(managed ? [{ value: "managed" as const, title: managed, badge: mark("managed", better), blocked: blocked({ kind: "managed" }), text: `The app creates a private bucket in your ${TARGETS[view.target].account}. It grows by itself, and you pay for what is in it.` }] : []),
    { value: "own", title: "A storage of your own", badge: mark("own", false), blocked: blocked(own), text: ownText(view, "a storage with the S3 interface, such as Amazon S3, DigitalOcean Spaces or Garage") },
  ];
  return (
    <>
      <RadioCards
        legend="Files" value={storage === null ? "here" : storage.kind} error={errors.storage} disabled={view.dataFixed} choices={choices} hint={purpose ?? undefined}
        onChange={(place) => {
          secret.set("");
          edit({ storage: place === "here" ? null : place === "own" ? own : { kind: "managed" } });
        }}
      />
      <Help question="Where should the files be?">
        <p><b>On the server</b> suits most teams. The disk has a fixed size, so start with more if you expect large files.</p>
        {managed && <p><b>{managed}</b> has no size to choose, and suits many or large files. The server gets a key for this bucket alone.</p>}
        <p><b>A storage of your own:</b> Anything that programs can use like Amazon S3. Make an empty bucket for {name} there, with a key that can read and write it.</p>
        <p><b>Later:</b> {moves === "both" ? <>You can move the files, and the app brings them along. {name} is offline until all of them are there.</>
          : moves === "away" ? <>They can leave the server, but not come back to it.{stay && " What is there by then stays, and only new files go to the new place."}</>
          : <>Files on the server can't move afterwards, because this version of {name} does not say where they are. From one storage to another they can.</>}</p>
      </Help>
      {storage?.kind === "own" && (
        <Panel title="Your storage">
          {now?.storage?.kind === "own" && <p>The app copies nothing when you change only these details. Do that when you have moved the files yourself.</p>}
          <Help question="Where do I find these?">
            <p>Look for <b>S3</b> in the settings or help pages of your storage. It names an endpoint and a region, and lets you create an access key.</p>
            <p><b>Amazon S3:</b> The endpoint has the region in it, such as https://s3.eu-west-1.amazonaws.com. Create the access key for a user that can only use this bucket.</p>
            <p>Some products let browsers send files straight to the storage. The bucket then has to allow that for the address of {name} (a CORS rule).</p>
          </Help>
          <TextField
            label="Endpoint" placeholder="https://s3.example.com" value={own.endpoint} error={errors.storageEndpoint} onChange={(endpoint) => change({ endpoint })}
            hint="Without the name of the bucket."
          />
          <TextField label="Region" value={own.region} error={errors.storageRegion} hint="If your storage has none, leave us-east-1." onChange={(region) => change({ region })} />
          <TextField label="Bucket" value={own.bucket} error={errors.storageBucket} onChange={(bucket) => change({ bucket })} />
          <TextField label="Access key ID" value={own.accessKeyId} error={errors.storageAccessKeyId} onChange={(accessKeyId) => change({ accessKeyId })} />
          <TextField
            label="Secret access key" secret value={secret.value} error={secret.error} onChange={secret.set}
            hint={secret.kept ? "A key is saved. Leave this empty to keep it." : undefined}
          />
        </Panel>
      )}
    </>
  );
}

/** What a move means for the people who use the product, and for what it leaves behind. */
export function MoveNote({ view, moves, to }: { view: DeploymentView; moves: Moving | null; to: Places }) {
  const now = view.dataMoves;
  const { name, Name } = whatOf(view);
  const say = useSay();
  if (!moves || !now) return null;
  const stays = moves.files && now.storage === null && view.about.storage?.stay;
  const what = [moves.database && "database", moves.files && !stays && "files"].filter(Boolean).join(" and the ");
  const deleted = [
    moves.database && (now.database?.kind === "managed" ? `the old database at ${MANAGED_DATABASE[view.target]}` : now.database?.kind === "machine" ? "the data server with its disk" : now.database === null && "the old database on the server"),
    moves.files && !stays && (now.storage?.kind === "managed" ? `the old bucket at ${MANAGED_STORAGE[view.target]}` : now.storage === null && "the old files on the server"),
  ].filter(Boolean).join(" and ");
  const kept = [moves.database && now.database?.kind === "own" && "database", moves.files && now.storage?.kind === "own" && "storage"].filter(Boolean).join(" and ");
  return (
    <Panel tone="warn" title={what ? `The ${what} will move` : "New files go to another place"}>
      {stays && <p>The files that {name} has now stay on the server and go on working. Only new ones go to the new place. They can't come back to the server later.</p>}
      <p><b>{Name} is offline during the change.</b> The app first copies all of its data to {say("this computer")} and checks the copy. Then it changes the server and puts the data back. That takes at least a quarter of an hour, and hours for many gigabytes.</p>
      <p>Ask people to stay out until the app says that it is done: what they enter while the data is on its way is lost.</p>
      {moves.database && to.database?.kind === "own" && <p>Your new database has to be empty. The app checks that before it stops anything.</p>}
      {moves.files && to.storage?.kind === "own" && <p>Your new bucket has to be empty. The app checks that before it stops anything.</p>}
      <p>
        {deleted && <>After the copy, the app deletes {deleted}. </>}{kept && <>It leaves your old {kept} as it is. </>}
        {moves.database && now.database?.kind === "shared" && "The old data stays on the data server, where nothing uses it any more. "}The copy is kept with your backups until you delete it there.
      </p>
    </Panel>
  );
}

/** What the connect step asks for is enough for the server alone. */
const AWS_POLICIES = { database: ["AmazonRDSFullAccess"], dynamodb: ["AmazonDynamoDBFullAccess", "IAMFullAccess"], storage: ["AmazonS3FullAccess", "IAMFullAccess"] };

export function Data(props: SettingsProps) {
  const { api, runner, view, form, options, saveLabel, back, onSave } = props;
  const { database, storage } = view.about;
  const waits = view.target !== "server" && !options.value;
  // It had what it needs for the places of now.
  const same = { database: view.dataMoves && isSamePlace(view.dataMoves.database, form.database), storage: view.dataMoves && isSamePlace(view.dataMoves.storage, form.storage) };
  const googleNeeds = { database: !same.database && form.database?.kind === "managed", storage: !same.storage && form.storage?.kind === "managed" };
  const policies = [
    ...(same.database ? [] : form.database?.kind === "managed" ? AWS_POLICIES.database : form.database?.kind === "dynamodb" ? AWS_POLICIES.dynamodb : []), ...(!same.storage && form.storage?.kind === "managed" ? AWS_POLICIES.storage : []),
  ];
  // The one that both need comes last, and once.
  const needs = policies.filter((p, i) => policies.lastIndexOf(p) === i).join(", ").replace(/, ([^,]+)$/, " and $1");
  return (
    <Page
      title={`Choose where the ${[database && "database", storage && "files"].filter(Boolean).join(" and the ")} ${storage ? "are" : "is"}`} back={back}
      lead={view.dataFixed ? undefined : view.dataMoves ? "Choose another place, and the app moves the data there when you deploy." : "If you are not sure, keep the suggested choices."}
      error={runner.error ?? options.error} errorAction={!runner.error && options.error ? { label: "Try again", onClick: options.retry } : undefined}
      primary={{ label: saveLabel, onClick: () => onSave({ database: trimDatabase(form.database), storage: trimStorage(form.storage) }), disabled: runner.busy !== null || waits }}
    >
      {view.dataFixed && <Panel tone="note"><p>{view.product === "deployer" || database?.dynamodb || view.stage === "ready" ? "The app can't move the data of this deployment." : "The data can move once the site is up."} Details such as a password or a size can change.</p></Panel>}
      {waits ? options.loading && <p className="muted" role="status">Loading the choices from your account…</p> : (
        <>
          {database && <DatabaseChoice {...props} />}
          {storage && <StorageChoice {...props} />}
          {view.dataMoves && <MoveNote view={view} moves={movingTo(view.dataMoves, form)} to={form} />}
          {view.target === "gcp" && !view.dataFixed && (googleNeeds.database || googleNeeds.storage) && (
            <Panel tone="note" title="Your Google Cloud project needs more for this">
              <p>Turn on these services in your project. It can take a minute.</p>
              {googleNeeds.database && <p><LinkButton api={api} link="gcp-database-apis" runner={runner}>Turn on what the database needs</LinkButton></p>}
              {googleNeeds.storage && <p><LinkButton api={api} link="gcp-storage-apis" runner={runner}>Turn on what the storage needs</LinkButton></p>}
              <p>On the IAM page of the project, also give the service account these roles: <b>{[
                ...(googleNeeds.database ? ["Cloud SQL Admin", "Compute Network Admin"] : []), ...(googleNeeds.storage ? ["Storage Admin", "Storage HMAC Key Admin", "Service Account Admin"] : []),
              ].join(", ").replace(/, ([^,]+)$/, " and $1")}</b>.</p>
            </Panel>
          )}
          {view.target === "aws" && needs !== "" && !view.dataFixed && (
            <Panel tone="note" title="Your AWS user needs more permissions">
              <p>For what you chose, attach these policies to the user in IAM as well: <b>{needs}</b>. Otherwise the deployment stops part-way.</p>
            </Panel>
          )}
        </>
      )}
    </Page>
  );
}
