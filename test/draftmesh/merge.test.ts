import { describe, expect, it } from "vitest";
import { merge } from "../../src/draftmesh/merge";

const note = (id: string): string => `<!-- @draftmesh{"type":"comment","id":"${id}","anchor":{"quote":"x"}} -->`;
const BASE = [
  "# Our deployments", "", "Made on Monday.", "", "| Question | Answer |", "| --- | --- |", "| Who looks after it |  |", "| Where the backups are |  |", "",
  "## docs.example.com", "", "| What | Now |", "| --- | --- |", "| Size | small |", "| Version | 1 |", "", "```sh", "ssh root@203.0.113.50", "```", "",
].join("\n");
const change = (text: string, ...pairs: [string, string][]): string => pairs.reduce((all, [from, to]) => {
  expect(all).toContain(from);
  return all.replace(from, () => to);
}, text);
const NEW = change(BASE, ["Monday", "Friday"], ["| Version | 1 |", "| Version | 2 |"]);

describe("saving over what people did", () => {
  it("is the new documentation when nobody did anything", () => {
    expect(merge(BASE, BASE, NEW)).toEqual({ text: NEW, replaced: 0 });
    expect(merge(BASE, BASE, BASE)).toEqual({ text: BASE, replaced: 0 });
    expect(merge("", "", NEW)).toEqual({ text: NEW, replaced: 0 });
  });

  it("keeps their answers and notes, and renews the rest", () => {
    const edits: [string, string][] = [["| Who looks after it |  |", "| Who looks after it | Ada |"], ["| Version | 1 |\n", "| Version | 1 |\n\nAsk Ada before an update.\n"], ["# Our deployments\n", "# Our deployments\n\nWelcome.\n"]];
    const { text, replaced } = merge(BASE, change(BASE, ...edits), NEW);
    expect(text).toBe(change(NEW, edits[0]!, ["| Version | 2 |\n", "| Version | 2 |\n\nAsk Ada before an update.\n"], edits[2]!));
    expect(replaced).toBe(0);
    // And again the next time, when only the time changes.
    const later = change(NEW, ["Friday", "Sunday"]);
    expect(merge(NEW, text, later)).toEqual({ text: change(text, ["Friday", "Sunday"]), replaced: 0 });
  });

  it("keeps what they took out", () => {
    const { text } = merge(BASE, change(BASE, ["| Where the backups are |  |\n", ""]), NEW);
    expect(text).toBe(change(NEW, ["| Where the backups are |  |\n", ""]));
  });

  it("says how the servers are where both changed a line, also beside an edit that stays", () => {
    const theirs = change(BASE, ["| Size | small |", "| Size | small, enough for us |"], ["| Version | 1 |", "| Version | one |"]);
    expect(merge(BASE, theirs, NEW)).toEqual({ text: change(NEW, ["| Size | small |", "| Size | small, enough for us |"]), replaced: 1 });
  });

  it("adds and removes whole deployments around their words", () => {
    const wiki = "## wiki.example.com\n\nA wiki.\n";
    const theirs = change(BASE, ["## docs.example.com\n", "## docs.example.com\n\nThe important one.\n"]);
    expect(merge(BASE, theirs, `${NEW}${wiki}`).text).toBe(`${change(NEW, ["## docs.example.com\n", "## docs.example.com\n\nThe important one.\n"])}${wiki}`);
    const gone = BASE.slice(0, BASE.indexOf("## docs"));
    expect(merge(BASE, theirs, gone)).toEqual({ text: gone, replaced: 1 });
  });

  it("does not take a comment for a change, and keeps every one", () => {
    const theirs = change(BASE, ["Made on", `Made ${note("a")}on`], ["| Version | 1", `| Version | 1${note("b")}`], ["| Size", `| Si${note("c")}ze`], ["## docs.example.com\n", `## docs.example.com\n${note("d")}\n`]);
    const { text, replaced } = merge(BASE, theirs, NEW);
    expect(text).toBe(change(NEW, ["Made on", `Made ${note("a")}on`], ["| Version | 2", `| Version | 2${note("b")}`], ["| Size", `| Si${note("c")}ze`], ["## docs.example.com\n", `## docs.example.com\n${note("d")}\n`]));
    expect(replaced).toBe(0);
  });

  it("puts a comment at the end when its place is gone, and never into commands", () => {
    const theirs = change(BASE, ["| Size | small |", `| Size | sm${note("a")}all |`], ["## docs.example.com\n", `## docs.example.com\n${note("b")}\n`]);
    const gone = BASE.slice(0, BASE.indexOf("## docs"));
    const { text } = merge(BASE, theirs, gone);
    expect(text).toBe(`${gone.trimEnd()}\n\n${note("b")}\n${note("a")}\n`);
    const code = merge("Call ssh now\n", `Call s${note("c")}sh now\n`, "```sh\nCall ssh then\n```\n").text;
    expect(code).toBe(`\`\`\`sh\nCall ssh then\n\`\`\`\n\n${note("c")}\n`);
  });

  it("replaces a document it did not write, with its comments kept", () => {
    const { text } = merge(null, `# Something else\n\nHello ${note("a")}there\n`, NEW);
    expect(text).toBe(`${NEW.trimEnd()}\n\n${note("a")}\n`);
  });

  it("loses nothing in any mix of changes", () => {
    let seed = 7;
    const random = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
    const vary = (text: string, who: string): string => text.split("\n").flatMap((line, i) => {
      const dice = random(12);
      return dice === 0 ? [] : dice === 1 ? [`${line} ${who}${i}`] : dice === 2 ? [line, `${who} new ${i}`] : [line];
    }).join("\n");
    for (let round = 0; round < 300; round += 1) {
      const theirs = vary(BASE, "they").split("\n").map((line, i) => (random(6) === 0 && !/^(```|ssh)/.test(line) ? `${line}${note(`n${round}-${i}`)}` : line)).join("\n");
      const ours = vary(BASE, "we");
      const { text } = merge(BASE, theirs, ours);
      for (const comment of theirs.match(/<!--.*?-->/g) ?? []) expect(text.split(comment)).toHaveLength(2);
      for (const line of ours.match(/^we new .*$/gm) ?? []) expect(text).toContain(line);
      expect(merge(BASE, BASE, ours).text).toBe(ours);
      expect(merge(BASE, theirs, BASE)).toEqual({ text: expect.any(String), replaced: 0 });
    }
  });
});
