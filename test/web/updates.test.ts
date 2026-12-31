import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createUpdater, updatesFolder } from "../../src/web/updates";

const [OLD, NEW] = ["a".repeat(40), "b".repeat(40)];
let folder: string;
let now: number;
let critical: boolean;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "deployer-updates-"));
  for (const name of ["ask", "status"]) mkdirSync(join(folder, name));
  [now, critical] = [1000, false];
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

/** What self-update.sh writes. */
const machine = (over: Record<string, unknown> = {}): void => writeFileSync(join(folder, "status/status.json"), JSON.stringify({
  format: 1, repository: "https://github.com/GordoLabs/gordolabs-deployer", branch: "main", commit: OLD, newest: NEW, checkedAt: "2026-01-15T10:00:00Z", problem: "", state: "idle", answered: "", ...over,
}));
const updater = () => createUpdater(folder, () => critical, () => now);
const note = (): string[] => readFileSync(join(folder, "ask/request"), "utf8").trim().split(" ");

it("offers nothing where the machine does not", () => {
  expect(updatesFolder(null)).toBeNull();
  expect(updatesFolder(join(folder, "none"))).toBeNull();
  expect(updatesFolder(folder)).toBe(folder);
  const none = createUpdater(null, () => false, () => now);
  expect([none.view(), none.check().ok, none.install(NEW).ok, none.holds("apply")]).toEqual([null, false, false, null]);
  expect(updater().view()).toBeNull();
  writeFileSync(join(folder, "status/status.json"), "{");
  expect(updater().view()).toBeNull();
});

it("leaves a note, and shows how far the machine is", () => {
  machine();
  const it = updater();
  expect(it.view()).toMatchObject({ commit: OLD, newest: NEW, problem: null, state: "idle" });
  expect(it.view()).not.toHaveProperty("answered");
  expect(it.install(NEW)).toEqual({ ok: true, value: null });
  const [verb, id, commit] = note();
  expect([verb, commit]).toEqual(["update", NEW]);
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  expect(it.view()!.state).toBe("asked");
  expect(it.install(NEW).ok).toBe(false);

  machine({ state: "building", answered: id });
  expect(it.view()!.state).toBe("building");
  expect(it.check().ok).toBe(false);
  // The one that starts next only knows what the machine wrote.
  machine({ state: "starting", answered: id });
  expect(updater().view()!.state).toBe("starting");
  machine({ commit: NEW, answered: id });
  expect(it.view()).toMatchObject({ commit: NEW, state: "idle" });
});

it("says so when the machine does not react, and lets people try again", () => {
  machine();
  const it = updater();
  it.check();
  now += 91_000;
  expect(it.view()).toMatchObject({ state: "idle", problem: "silent" });
  expect(it.check().ok).toBe(true);
  machine({ answered: note()[1], problem: "look" });
  expect(it.view()!.problem).toBe("look");
});

it("waits for changes to servers, and holds new ones back during an update only", () => {
  machine();
  const it = updater();
  critical = true;
  expect(it.install(NEW).ok).toBe(false);
  expect(it.install("main; reboot").ok).toBe(false);
  expect(it.check().ok).toBe(true);
  expect(it.holds("apply")).toBeNull();
  machine({ answered: note()[1] });
  critical = false;
  it.install(NEW);
  expect(it.holds("apply")).not.toBeNull();
  expect(it.holds("list")).toBeNull();
  machine({ answered: note()[1], state: "building" });
  expect(it.holds("destroy")).not.toBeNull();
  machine({ answered: note()[1], problem: "build" });
  expect(it.holds("destroy")).toBeNull();
});
