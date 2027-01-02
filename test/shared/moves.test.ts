import { expect, it } from "vitest";
import type { DatabaseSettings, ProductInfo } from "../../src/shared/contract";
import { databaseProblem, filesProblem, movingTo } from "../../src/shared/moves";

const own: DatabaseSettings = { kind: "own", engine: "postgres", host: "a.example.com", port: 5432, name: "x", username: "x", tls: true };
const machine: DatabaseSettings = { kind: "machine", engine: "postgres", size: "s", diskGb: 20 };
const shared: DatabaseSettings = { kind: "shared", engine: "postgres", from: "one" };
const managed: DatabaseSettings = { kind: "managed", size: "s" };
const about = (over: Partial<Pick<ProductInfo, "database" | "storage">> = {}) =>
  ({ name: "Wiki", database: { engines: ["postgres" as const], dynamodb: false, own: true }, storage: { purpose: null, moves: "both" as const, stay: false }, ...over });

it("counts only another place as a move", () => {
  const now = { database: machine, storage: null };
  expect(movingTo(now, { ...now, database: { ...machine, size: "l" } })).toBeNull();
  expect(movingTo({ ...now, database: own }, { ...now, database: { ...own, host: "b.example.com" } })).toBeNull();
  expect(movingTo({ ...now, database: shared }, { ...now, database: { ...shared, from: "two" } })).toEqual({ database: true, files: false });
  expect(movingTo(now, { database: machine, storage: { kind: "managed" } })).toEqual({ database: false, files: true });
});

it("moves PostgreSQL between all places, and nothing into another kind of database", () => {
  const places = [null, own, machine, shared, managed];
  for (const from of places) for (const to of places) expect(databaseProblem(about(), from, to)).toBeNull();
  expect(databaseProblem(about(), null, { ...machine, engine: "mysql" })).toContain("can't turn that into MySQL");
  expect(databaseProblem(about(), { ...own, engine: "mongodb" }, managed)).toContain("PostgreSQL");
  for (const [from, to] of [[{ kind: "dynamodb" }, null], [managed, { kind: "dynamodb" }]] as const) expect(databaseProblem(about(), from, to)).toContain("DynamoDB");
});

it("needs to know where things are on the server only for a move onto it or off it", () => {
  const silent = about({ database: { engines: ["postgres"], dynamodb: false, own: false }, storage: { purpose: null, moves: null, stay: false } });
  expect(databaseProblem(silent, managed, machine)).toBeNull();
  expect(databaseProblem(silent, null, managed)).toContain("does not say how");
  const bucket = { kind: "own", endpoint: "https://s3.example.com", region: "r", bucket: "b", accessKeyId: "k" } as const;
  expect(filesProblem(silent, bucket, { kind: "managed" })).toBeNull();
  expect(filesProblem(silent, null, bucket)).toContain("does not say where");
  const away = about({ storage: { purpose: null, moves: "away", stay: true } });
  expect(filesProblem(away, null, bucket)).toBeNull();
  expect(filesProblem(away, bucket, null)).toContain("can't bring files back");
});
