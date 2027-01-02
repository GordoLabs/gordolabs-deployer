import { describe, expect, it } from "vitest";
import type { TargetId, Usage } from "../../src/shared/contract";
import { pickSize, startingWith, suggest, suggestTarget, type Needs } from "../../src/shared/suggest";

const ME: Usage = { people: "one", agents: "none", loss: "bearable", files: "few", has: "none" };
const PRODUCT: Needs = { memoryGb: 2, database: { engines: ["postgres"], dynamodb: false, own: false }, storage: { purpose: null, moves: null, stay: false } };
const PLAIN: Needs = { memoryGb: 2, database: null, storage: null };
const of = (usage: Partial<Usage>, target: TargetId = "digitalocean", product = PRODUCT) => suggest({ ...ME, ...usage }, product, target);

describe("what suits the answers", () => {
  it("is the cheapest and simplest for one person, whatever it is for", () => {
    const simple = { memoryGb: 2, steady: false, diskGb: 20, database: "here", storage: "here" };
    expect(suggestTarget(ME)).toBe("digitalocean");
    for (const loss of ["trial", "bearable", "critical"] as const) expect(of({ loss })).toMatchObject(simple);
  });

  it("grows with the people", () => {
    const rows = (["one", "few", "team", "company", "midsize", "large"] as const).map((people) => {
      const { memoryGb, cpus, steady, diskGb, databaseMemoryGb } = of({ people });
      return [people, memoryGb, cpus, steady, diskGb, databaseMemoryGb];
    });
    expect(rows).toEqual([
      ["one", 2, 1, false, 20, 1], ["few", 2, 1, false, 20, 1], ["team", 4, 2, false, 20, 1],
      ["company", 8, 4, false, 50, 4], ["midsize", 16, 4, true, 100, 8], ["large", 32, 8, true, 200, 16],
    ]);
    expect(of({ people: "team" }, "aws")).toMatchObject({ database: "here", storage: "here" });
    expect(of({ people: "company" }, "aws")).toMatchObject({ database: "managed", storage: "managed" });
  });

  it("counts a swarm of agents apart from the people", () => {
    expect(of({ agents: "some" })).toMatchObject({ memoryGb: 4, steady: false });
    expect(of({ agents: "many" })).toMatchObject({ memoryGb: 8, steady: true, database: "here" });
  });

  it("never goes below what the product needs, and stays small for a trial", () => {
    expect(of({}, "aws", { ...PLAIN, memoryGb: 6 }).memoryGb).toBe(6);
    expect(of({ loss: "trial", people: "large", agents: "many", files: "many" }, "aws")).toMatchObject({ memoryGb: 4, cpus: 2, steady: false, diskGb: 20, database: "here", storage: "here" });
  });

  it("keeps data that matters in a managed database, where there is one", () => {
    const few = { people: "few", loss: "critical" } as const;
    expect(of(few).database).toBe("managed");
    for (const target of ["azure", "gcp"] as const) expect(of(few, target).database).toBe("managed");
    expect(of(few, "server").database).toBe("here");
    expect(of(few, "aws", PLAIN)).toMatchObject({ database: "here", storage: "here" });
    expect(of(few, "aws", { ...PRODUCT, database: { engines: ["mysql"], dynamodb: false, own: false } }).database).toBe("here");
  });

  it("gives much used data a server of its own where there is no managed one", () => {
    const large = { people: "large" } as const;
    const mysql = { ...PRODUCT, database: { engines: ["mysql" as const], dynamodb: false, own: false } };
    for (const target of ["aws", "gcp"] as const) for (const people of ["midsize", "large"] as const) expect(of({ people }, target, mysql).database).toBe("machine");
    expect(of({ people: "company" }, "gcp", mysql).database).toBe("here");
    for (const database of [of(large, "server").database, of(large, "gcp", PLAIN).database, of({ ...large, loss: "trial" }, "gcp", mysql).database]) expect(database).toBe("here");
    expect(startingWith({ ...ME, ...large }, mysql, "gcp").database).toEqual({ kind: "machine", engine: "mysql", size: "", diskGb: 200 });
  });

  it("has a disk for the files, unless they go elsewhere", () => {
    expect(of({ people: "company", files: "many" }, "digitalocean").diskGb).toBe(250);
    expect(of({ people: "company", files: "many" }, "aws").diskGb).toBe(50);
  });

  it("starts with what somebody has", () => {
    for (const has of ["aws", "azure", "gcp", "server"] as const) expect(suggestTarget({ ...ME, has })).toBe(has);
  });
});

describe("the size in a provider's list", () => {
  const sizes = [
    { value: "a", label: "a", memoryMb: 2048 }, { value: "b", label: "b", memoryMb: 4096 }, { value: "c", label: "c", memoryMb: 8192 },
    { value: "d", label: "d", memoryMb: 8192, steady: true }, { value: "e", label: "e", memoryMb: 4096, steady: true },
  ];
  it.each([[2, false, "a"], [4, false, "b"], [4, true, "d"], [8, false, "c"], [8, true, "d"], [16, false, "c"], [16, true, "d"]])("for %d GB, steady %s", (gb, steady, value) => {
    expect(pickSize(sizes, { memoryGb: gb, steady })).toBe(value);
  });
  it("has enough processors, unless none has both", () => {
    const list = [{ value: "a", label: "a", memoryMb: 8192, vcpus: 2 }, { value: "b", label: "b", memoryMb: 16384, vcpus: 4 }];
    expect(pickSize(list, { memoryGb: 8, cpus: 4 })).toBe("b");
    expect(pickSize(list, { memoryGb: 8, cpus: 8 })).toBe("a");
  });
  it("is none in an empty list", () => expect(pickSize([], { memoryGb: 4 })).toBeUndefined());
});
