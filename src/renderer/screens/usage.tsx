// A few questions about what a product is for, and the setup that suits the answers.
import { useState } from "react";
import { USAGE, type FieldErrors, type ProductInfo, type TargetId, type Usage } from "../../shared/contract";
import { MANAGED_DATABASE, MANAGED_STORAGE } from "../../shared/data-services";
import { isOrganization, suggest, suggestTarget } from "../../shared/suggest";
import { nameWhat, TARGETS } from "../steps";
import { Button, Page, Panel, RadioCards, useFocusInvalid, type PageAction } from "../ui";

type Texts = { [K in keyof Usage]: { ask: string; hint?: string; answers: Record<Usage[K], [title: string, text?: string]> } };

const questions = (name: string): Texts => ({
  people: {
    ask: "How many people will use it?",
    hint: "Count the people you expect within a year, not only those who start.",
    answers: { one: ["Just me"], few: ["A few", "2 to 10 people"], team: ["A team or a small business", "11 to 50 people"], company: ["A company", "51 to 200 people"], midsize: ["A bigger company", "201 to 500 people"], large: ["A large organization", "More than 500 people"] },
  },
  agents: {
    ask: "Will AI agents or other programs use it too?",
    hint: "They can make far more requests than people do.",
    answers: { none: ["No"], some: ["Now and then", "Such as an assistant that helps somebody with their work"], many: ["Many at once, or around the clock", "Such as a swarm of agents"] },
  },
  loss: {
    ask: "What if you lost a day of work in it?",
    answers: { trial: ["It would not matter", "I'm trying it out"], bearable: ["Annoying, but we could do it again"], critical: ["It would really hurt", "Such as contracts, or work for customers"] },
  },
  files: {
    ask: "What will you keep in it?",
    answers: { few: ["Mostly text", "Or only a few files"], many: ["Many pictures, PDFs or other large files"] },
  },
  has: {
    ask: `What do you already have that ${name} could run on?`,
    answers: { none: ["None of these", "Or a DigitalOcean account"], aws: ["An AWS account"], azure: ["A Microsoft Azure account"], gcp: ["A Google Cloud account"], server: ["A Linux server", "One that the internet can reach, with no other website on it"] },
  },
});
const ORDER = Object.keys(USAGE) as (keyof Usage)[];

/** `initial`: the answers from before, which often fit the next product too. */
export function UsageQuestions({ product, initial, back, onDone, onSkip }: {
  product: ProductInfo; initial: Usage | null; back: PageAction; onDone: (usage: Usage) => void; onSkip: () => void;
}) {
  const [answers, setAnswers] = useState<Partial<Usage>>(initial ?? {});
  const [errors, setErrors] = useState<FieldErrors>({});
  useFocusInvalid(errors);
  const { name } = nameWhat(product);
  const texts = questions(name);
  const done = () => {
    const missing = ORDER.filter((key) => answers[key] === undefined);
    setErrors(Object.fromEntries(missing.map((key) => [key, "Choose the answer that comes closest."])));
    if (missing.length === 0) onDone(answers as Usage);
  };
  const ask = <K extends keyof Usage>(key: K) => (
    <RadioCards<Usage[K]>
      key={key} dense legend={texts[key].ask} hint={texts[key].hint} error={errors[key]} value={(answers[key] ?? "") as Usage[K] | ""}
      onChange={(answer) => { setAnswers((all) => ({ ...all, [key]: answer })); setErrors(({ [key]: _, ...rest }) => rest); }}
      choices={(USAGE[key] as readonly string[] as readonly Usage[K][]).map((value) => { const [title, text] = texts[key].answers[value]; return { value, title, text }; })}
    />
  );
  return (
    <Page
      title={`How will you use ${name}?`} back={back} primary={{ label: "Suggest a setup", onClick: done }}
      lead="Five quick questions, and the app suggests a setup that fits. You can change everything it suggests."
    >
      {initial && <Panel tone="note"><p>These are your answers from last time. Change what is different for {name}.</p></Panel>}
      <div><Button onClick={onSkip}>Skip the questions</Button></div>
      <div className="use-questions">{ORDER.map((key) => ask(key))}</div>
    </Page>
  );
}

/** What suits the answers at `target`, each with its reason. */
export function suggestions(usage: Usage, product: ProductInfo, target: TargetId): { what: string; choice: string; why: string }[] {
  const { people, agents, loss, files } = usage;
  const { memoryGb, cpus, steady, diskGb, database, storage } = suggest(usage, product, target);
  const cloud = target !== "server";
  const trial = loss === "trial";
  const many = agents === "many";
  const smallest = memoryGb === product.memoryGb;
  const processors = cpus > 1 ? ` and ${cpus} ${steady ? "steady " : ""}processors` : steady ? " and a steady processor" : "";
  const sizeWhy = smallest ? `The least that ${nameWhat(product).name} needs, and ${trial ? "enough to try it out" : people === "one" ? "enough for one person" : "enough for now"}.`
    : many && !trial ? "Agents that work all the time need memory and a processor of their own." : agents === "some" && memoryGb === 4 ? "Room for people and agents at the same time." : "Room for many people at the same time.";
  const lines = [
    {
      what: "Where", choice: TARGETS[target].name,
      why: target !== suggestTarget(usage) ? "Your own choice. The rest is what suits it there." : usage.has === "none" ? "The fewest steps, and the same price every month." : usage.has === "server" ? "You have it already, so there is nothing new to pay for." : "You have an account already, so it is on the same bill.",
    },
    {
      what: "Server", choice: cloud ? `${memoryGb} GB of memory${processors}` : `At least ${memoryGb} GB of memory${cpus > 1 ? ` and ${cpus} processors` : ""}`,
      why: `${sizeWhy}${cloud ? " You can change the size later." : " Check that yours has that much free."}`,
    },
    ...(cloud ? [{ what: "Disk", choice: `${diskGb} GB`, why: `${files === "many" && storage === "here" && !trial ? "Room for your files." : "Plenty for text."} This can't be changed later.` }] : []),
    ...(product.database ? [database === "managed"
      ? { what: "Database", choice: MANAGED_DATABASE[target]!, why: "It makes a backup every day by itself. It costs extra every month." }
      : database === "machine" ? { what: "Database", choice: "On a data server of its own", why: "It takes load off the first server. It costs extra every month, and its disk needs backups too." }
      : { what: "Database", choice: "On the server", why: "Nothing more to pay for or to look after." }] : []),
    ...(product.storage ? [storage === "managed"
      ? { what: "Files", choice: MANAGED_STORAGE[target]!, why: "It grows with your files, and you pay for what is in it." }
      : { what: "Files", choice: "On the server", why: "Together with everything else." }] : []),
    ...(isOrganization(usage) && (product.signIn.oidc !== null || product.signIn.workos)
      ? [{ what: "Sign-in", choice: "Your organization's own sign-in", why: "People need no new password, and those who leave can't sign in any more." }] : []),
    ...(trial ? [] : [{
      what: "Backups", choice: loss === "critical" ? "A copy every day" : "A copy every week",
      why: cloud ? `The app makes none. Take snapshots of its data disk in the console of ${TARGETS[target].name}.` : "The app makes none. Add the data folder to the backups of your server.",
    }]),
    ...(isOrganization(usage) && !trial ? [{ what: "Updates", choice: "A second server, labelled Staging", why: "Try each new version there before everybody gets it. You can add it later." }] : []),
  ];
  return lines;
}

export function SuggestionPanel({ usage, product, target, onChange }: { usage: Usage; product: ProductInfo; target: TargetId; onChange?: () => void }) {
  return (
    <Panel title="What suits you">
      <dl className="suggestions">
        {suggestions(usage, product, target).map(({ what, choice, why }) => (
          <div key={what}><dt>{what}</dt><dd><b>{choice}</b> <span>{why}</span></dd></div>
        ))}
      </dl>
      {usage.people === "large" && <p>{nameWhat(product).Name} runs on one server, not on several that share the work. This suggestion is meant for up to about 2,000 people. Try it with a part of your organization first.</p>}
      {usage.people === "large" && usage.loss !== "trial" && target === "aws" && <p>A new AWS account often allows only 5 processors at once. Ask for more in the AWS console first, under Service Quotas, as the answer can take a while.</p>}
      {usage.people === "large" && usage.loss !== "trial" && target === "azure" && <p>A new Azure subscription often allows only a few processors at once. Ask for more in the Azure portal first, under Quotas, as the answer can take a while.</p>}
      <p className="muted">The next steps start with these choices where they can, and you can change them there.</p>
      {onChange && <Button onClick={onChange}>Change your answers</Button>}
    </Panel>
  );
}
