import { asImage, flask, wordmark } from "../shared/brand";
import type { DeploymentView, TargetId } from "../shared/contract";
import { isDeleted, liveDomain, STEP_LABELS, stepsFor, workOf, type StepId } from "./steps";
import { StateMark } from "./ui";

const WORDMARK = asImage(wordmark("dark"));
const WATERMARK = asImage(flask("#1c1c1c"));

/** The deployments the rail leads back to, from every page but their own status page. */
export interface Work {
  views: DeploymentView[];
  onOpen: (id: string) => void;
}

/** The numbered steps down the left side: where you are, what is done, and the way back. */
export function Rail({ target, current, view, failed, canOpen, onOpen, onHome, links = [], work, who, version }: {
  target: TargetId | null;
  /** null with a view: every step is done. */
  current: StepId | null;
  view: DeploymentView | null;
  failed?: boolean;
  canOpen: (step: StepId) => boolean;
  onOpen: (step: StepId) => void;
  onHome: (() => void) | null;
  /** More places to go, outside any deployment. */
  links?: { label: string; onClick: () => void }[];
  work?: Work;
  /** Who is signed in to a Deployer server. */
  who?: { name: string; onSignOut: () => void };
  version: string;
}) {
  const steps = stepsFor(target, view?.about ?? null);
  const at = current ? steps.indexOf(current) : steps.length;
  const showSteps = (current !== null || view !== null) && view?.stage !== "removing" && !view?.removalFailed && !(view && isDeleted(view));
  return (
    <aside className="rail">
      <div className="brand"><img src={WORDMARK} width={188} height={52} alt="GordoLabs" /> <span>Deployer</span></div>
      {onHome && <button type="button" className="rail-home" onClick={onHome}>All deployments</button>}
      {links.map((link) => <button key={link.label} type="button" className="rail-home" onClick={link.onClick}>{link.label}</button>)}
      <div className="rail-work" aria-live="polite">
        {work?.views.map((v) => {
          const about = workOf(v);
          return about && (
            <button key={v.id} type="button" onClick={() => work.onOpen(v.id)}>
              <span aria-hidden="true"><StateMark state={about.state} /></span>
              <span><b>{about.text}</b> <span className="rail-work-domain">{liveDomain(v)}</span></span>
            </button>
          );
        })}
      </div>
      {showSteps && (
        <nav aria-label="Steps">
          {view?.settings.domain && <p className="rail-domain">{view.settings.domain}</p>}
          <ol>
            {steps.map((step, i) => {
              const state = i < at ? "done" : i === at ? (failed ? "failed" : "current") : "todo";
              const text = (
                <>
                  <span className="node" aria-hidden="true">{state === "done" ? <Tick /> : i + 1}</span>
                  {STEP_LABELS[step]}
                  {(state === "done" || state === "failed") && <span className="sr-only"> ({state})</span>}
                </>
              );
              return (
                <li key={step} className={state} aria-current={i === at ? "step" : undefined}>
                  {canOpen(step) ? <button type="button" onClick={() => onOpen(step)}>{text}</button> : <span>{text}</span>}
                </li>
              );
            })}
          </ol>
        </nav>
      )}
      <div className="version">
        {who && <p>{who.name} <button type="button" className="rail-home" onClick={who.onSignOut}>Sign out</button></p>}
        <p>{version && `Version ${version}`}</p>
      </div>
      <span className="watermark-clip"><img className="watermark" src={WATERMARK} alt="" /></span>
    </aside>
  );
}

const Tick = () => <svg viewBox="0 0 12 12"><path d="m2.5 6.5 2.5 2.5 4.5-5.5" /></svg>;
