import { useCallback, useEffect, useState, type KeyboardEvent } from "react";
import type { DeployerApi, Documentation, DraftmeshSaved, DraftmeshView, DraftmeshWorkspaces } from "../../shared/contract";
import { drawPictures } from "../save-documentation";
import { Button, Help, Panel, SelectField, TextField, type Runner } from "../ui";
import { when } from "./people";

const LOOK_MS = 2000;
const NEW = "new";
const host = (address: string): string => address.replace(/^https?:\/\//, "");

/** Keeps the documentation in a workspace of a DraftMesh: sign in, say where, and from then on one button. */
export function SaveToDraftmesh({ api, runner, written, draw = drawPictures }: {
  api: DeployerApi; runner: Runner; written: Documentation | null; draw?: typeof drawPictures;
}) {
  const { call, quiet, busy } = runner;
  const [view, setView] = useState<DraftmeshView | null>(null);
  const [address, setAddress] = useState("");
  const [places, setPlaces] = useState<DraftmeshWorkspaces | null>(null);
  const [place, setPlace] = useState("");
  const [name, setName] = useState("Our deployments");
  const [saved, setSaved] = useState<DraftmeshSaved | null>(null);
  const look = useCallback(() => quiet(api.draftmesh().then(setView)), [api, quiet]);
  useEffect(look, [look]);
  const waiting = view?.waiting ?? false;
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(look, LOOK_MS);
    return () => clearInterval(timer);
  }, [waiting, look]);
  const choosing = view !== null && view.signedInAs !== null && view.workspace === null;
  useEffect(() => {
    if (!choosing) return;
    void call("places", () => api.draftmeshWorkspaces()).then((result) => {
      if (!result?.ok) return look();
      setPlaces(result.value);
      setPlace(result.value.canCreate ? NEW : result.value.workspaces[0]?.id ?? "");
    });
  }, [choosing, api, call, look]);
  if (!view) return null;

  const signIn = async () => {
    await call("sign-in", () => api.connectDraftmesh(view.address ?? address));
    look();
  };
  const save = async () => {
    if (!written) return;
    setSaved(null);
    const result = await call("draftmesh", async () => {
      const pictures = await draw(written);
      return choosing ? api.saveToDraftmesh(pictures, place === NEW ? { create: name.trim() } : { id: place }) : api.saveToDraftmesh(pictures);
    });
    if (result?.ok) setSaved(result.value);
    look();
  };
  const leave = async () => {
    setSaved(null);
    setPlaces(null);
    await call("leave", () => api.disconnectDraftmesh());
    look();
  };
  /** In a field, this key would press the button of the whole page. */
  const enter = (act: () => Promise<void>, ready: boolean) => (event: KeyboardEvent) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    if (ready && busy === null) void act();
  };
  const ready = written !== null && (!choosing || (places !== null && (place === NEW ? name.trim() !== "" : place !== "")));
  return (
    <Panel title="Keep it in DraftMesh">
      {view.signedInAs === null ? (
        <>
          {view.address === null
            ? <p>Save the documentation to a workspace of its own in your DraftMesh. Every later save updates that workspace, and keeps the comments and notes of your team.</p>
            : <p>{view.workspace !== null ? <>The documentation is in the workspace <b>{view.workspace}</b> at {host(view.address)}. Sign in there to save it again.</> : <>Sign in to {host(view.address)} to go on.</>}</p>}
          {view.problem && !waiting && <p className="field-error" role="alert"><b>{view.problem.title}</b> {view.problem.hint}</p>}
          {view.address === null && (
            <TextField
              label="Address of your DraftMesh" hint="The address you open it at in your browser, such as https://docs.example.com. You need an account there."
              value={address} onChange={setAddress} inputMode="url" autoComplete="off" spellCheck={false} onKeyDown={enter(signIn, address.trim() !== "")}
            />
          )}
          {waiting && <p role="status">Sign in and approve the Deployer in your browser. This page goes on by itself.</p>}
          <div className="button-row">
            <Button onClick={() => void signIn()} disabled={busy !== null || (view.address ?? address).trim() === ""}>{waiting ? "Open the sign-in again" : "Sign in to DraftMesh"}</Button>
            {view.address !== null && <Button kind="link" onClick={() => void leave()} disabled={busy !== null}>Use another DraftMesh</Button>}
          </div>
        </>
      ) : (
        <>
          {choosing && !places && <p className="loading" role="status">Looking for your workspaces…</p>}
          {choosing && places && (
            <>
              {!places.canCreate && <p>{places.workspaces.length > 0
                ? <>This DraftMesh does not let the Deployer create a workspace for you. Create one there and open this page again, or choose one that is there.</>
                : <>This DraftMesh does not let the Deployer create a workspace for you, and you have none. Create one there, or ask an owner to, then open this page again.</>}</p>}
              {places.workspaces.length > 0 && (
                <SelectField
                  label="Where to save it" hint="A workspace that holds this documentation already is updated. Other documents in it stay as they are."
                  value={place} onChange={setPlace}
                  choices={[...(places.canCreate ? [{ value: NEW, label: "A new workspace" }] : []), ...places.workspaces.map(({ id, name }) => ({ value: id, label: name }))]}
                />
              )}
              {place === NEW && <TextField label="Name of the new workspace" value={name} onChange={setName} autoComplete="off" maxLength={100} onKeyDown={enter(save, ready)} />}
            </>
          )}
          {!choosing && (
            <p>It is in the workspace <b>{view.workspace}</b> at {host(view.address!)}{view.savedAt !== null && <>, last saved {when(view.savedAt)}</>}.</p>
          )}
          {saved && (
            <p role="status">
              Saved.{saved.replaced > 0 && ` In ${saved.replaced === 1 ? "one place" : `${saved.replaced} places`}, what people had changed gave way to how things are now. The earlier text is in the history in DraftMesh.`}
              {saved.kept.length > 0 && ` Your team wrote in the ${saved.kept.length === 1 ? "page" : "pages"} about ${saved.kept.join(", ")}, so the Deployer left ${saved.kept.length === 1 ? "it" : "them"} there. Delete ${saved.kept.length === 1 ? "it" : "them"} in DraftMesh once nobody needs the notes.`}
            </p>
          )}
          <div className="button-row">
            <Button onClick={() => void save()} disabled={busy !== null || !ready}>{busy === "draftmesh" ? "Saving…" : "Save to DraftMesh"}</Button>
            {view.savedAt !== null && <Button onClick={() => void call("open", () => api.openDraftmesh())} disabled={busy !== null}>Open in DraftMesh</Button>}
            <Button kind="link" onClick={() => void leave()} disabled={busy !== null}>Use another DraftMesh</Button>
          </div>
          <p className="muted">You are signed in there as {view.signedInAs}. Everyone who can open the workspace can read the documentation.</p>
        </>
      )}
      <Help question="What happens to changes that people make there?">
        <p>Their comments, answers and notes stay when you save again, and what the Deployer wrote is brought up to date around them. Where somebody changed a line that is different now, the Deployer's version is used, and this page says so. DraftMesh keeps the earlier one in its history.</p>
        <p>When you delete a deployment, its page goes as well, unless somebody wrote or commented in it. Then it stays, and you delete it in DraftMesh when you no longer need it.</p>
      </Help>
      <Help question="What can the Deployer do in my DraftMesh?">
        <p>What your account can do there. It uses that only to find your workspaces, create the one for the documentation, and save into it. It signs in as you, so everybody on a shared Deployer signs in for themselves.</p>
        <p>"Use another DraftMesh" makes the Deployer forget the sign-in. To end it in DraftMesh as well, disconnect the GordoLabs Deployer there under Settings, Agents, Connected apps.</p>
      </Help>
    </Panel>
  );
}
