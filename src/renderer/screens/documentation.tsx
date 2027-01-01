import { useEffect, useState } from "react";
import { asImage } from "../../shared/brand";
import type { DeployerApi, Documentation as Written } from "../../shared/contract";
import { type drawPictures, saveDocumentation } from "../save-documentation";
import { SaveToDraftmesh } from "./draftmesh";
import { Help, Page, Panel, useRunner } from "../ui";

export function Documentation({ api, onBack, save = saveDocumentation, draw }: { api: DeployerApi; onBack: () => void; save?: (written: Written) => Promise<void>; draw?: typeof drawPictures }) {
  const runner = useRunner();
  const { call } = runner;
  const [written, setWritten] = useState<Written | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    void call("write", () => api.documentation()).then((result) => { if (result?.ok) setWritten(result.value); });
  }, [api, call]);
  const keep = async (it: Written) => {
    setSaved(false);
    const result = await runner.call("save", async () => ({ ok: true, value: await save(it) }));
    if (result?.ok) setSaved(true);
  };
  const overview = written?.pictures[0];
  return (
    <Page
      title="Documentation of your deployments" error={runner.error} back={{ label: "Back", onClick: onBack }}
      lead="Everything the administrators in your organization need to know about these servers, also for the day the Deployer can't help."
      primary={{ label: runner.busy === "save" ? "Preparing…" : "Save as a file", onClick: () => { if (written) void keep(written); }, disabled: !written || runner.busy !== null }}
    >
      {saved && <Panel tone="note"><p role="status">The documentation is ready. Look for {written!.name}.zip where your downloads go, or where you chose to save it.</p></Panel>}
      <SaveToDraftmesh api={api} runner={runner} written={written} draw={draw} />
      <Panel title="What is in it">
        <ul className="plain-list">
          <li>A main page: what runs where, and what is true of all your servers</li>
          <li>A page for each deployment, with a picture of how it is set up</li>
          <li>Where everything is at the provider and on the server</li>
          <li>How to get into a server, also without the Deployer's key</li>
          <li>How to back up the data, and how to restore it</li>
          <li>What to look at when something is wrong, or when the Deployer is gone</li>
        </ul>
      </Panel>
      <Panel tone="warn" title="Share it only inside your organization">
        <p>It holds no passwords, keys or tokens. But it says where your servers are and how to get in.</p>
      </Panel>
      {!written && runner.busy === "write" && <p className="loading" role="status">Writing…</p>}
      {overview && <img className="documentation-picture" src={asImage(overview.svg)} width={overview.width} height={overview.height} alt="Preview of the first picture: who manages the deployments, and where each one runs" />}
      <Help question="What is in the file I save, and where can I read it?">
        <p>A zip file. Unpack it: start with <b>deployments.md</b>, which leads to a page for each deployment. Keep everything in the folder together, or the links and pictures stop working.</p>
        <p>Add the folder to a repository on GitHub or GitLab, or to any wiki or editor that shows Markdown with pictures.</p>
      </Help>
      <Help question="When do I make it again?">
        <p>After you add, change or delete a deployment. It describes them as they are now, and does not follow later changes. In DraftMesh, press "Save to DraftMesh" again: what your team wrote there stays. A new zip file does not have what they wrote into the old one, so copy it over.</p>
      </Help>
    </Page>
  );
}
