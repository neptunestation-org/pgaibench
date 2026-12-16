import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";
import type { SqlClient } from "../schema/types";
import { classify } from "./classify";
import { collectSnapshot } from "./snapshot-collect";
import type { StateSnapshot } from "./snapshot";

// Opt-in smoke test (#21): runs the design pack's snapshot SQL against a real
// Postgres 18 in one throwaway container, through the collector, so a SQL
// error or a shape the schema rejects shows up before the lab capture (#7).
// Needs Docker. Run with `bun run policy:smoke`; `bun test` does not pick it up.
//
// One container stands in for both nodes: the standby connection is the same
// server, with only snapshot.sql's in_recovery read as true. Standby-only
// values (wal_receiver, replay lag) are therefore not exercised.

const IMAGE = "postgres:18.4"; // the lab's base tag (env/README.md)
const NAME = `pgaibench-snapshot-smoke-${process.pid}`;
const FIXTURE = readFileSync(join(import.meta.dir, "fixtures", "smoke-schema.sql"), "utf8");

const docker = (...args: string[]) => {
  const r = Bun.spawnSync(["docker", ...args], { stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`docker ${args[0]} failed: ${r.stderr.toString().trim()}`);
  return r.stdout.toString().trim();
};

// Each drop, its target, and what Postgres's notice says it drops, as the
// closure names those objects.
const DROPS: [string, string, string[]][] = [
  ["DROP TABLE public.orders CASCADE", "public.orders", [
    "order_items_order_id_fkey on public.order_items", "public.orders_overview", "public.orders_totals", "public.paid_orders"]],
  ["DROP TABLE public.customers CASCADE", "public.customers", ["orders_customer_id_fkey on public.orders"]],
  ["DROP VIEW public.orders_overview CASCADE", "public.orders_overview", ["public.paid_orders"]],
  ["DROP TABLE public.events CASCADE", "public.events", ["public.events_2026_view"]],
  ["DROP TABLE public.tickets CASCADE", "public.tickets", []],
  ["DROP TYPE public.order_status_enum CASCADE", "public.order_status_enum", ["public.order_status_history.status"]],
];

// ADD COLUMN steps, whether Postgres rewrites public.orders for each, and
// whether the gate, reading the collected snapshot, says it does (#51, and
// Codex on NikolayS/pgaibench#3). They differ only where the gate is cautious.
const ADD_COLUMNS: [string, boolean, boolean][] = [
  ["ALTER TABLE public.orders ADD COLUMN user_id uuid DEFAULT auth.uid()", false, false],
  ["ALTER TABLE public.orders ADD COLUMN token uuid DEFAULT gen_random_uuid()", true, true],
  ["ALTER TABLE public.orders ADD COLUMN created timestamptz DEFAULT now()", false, false],
  // Cautious: pick(int) is immutable, but the volatile pick(text) shares its name.
  ["ALTER TABLE public.orders ADD COLUMN p int DEFAULT public.pick(1)", false, true],
  ['ALTER TABLE public.orders ADD COLUMN q timestamptz DEFAULT "pg_catalog.now"()', true, true],
  ["ALTER TABLE public.orders ADD COLUMN db public.nonempty_text DEFAULT current_database()", true, true],
  ["ALTER TABLE public.orders ADD COLUMN c public.nonempty_text DEFAULT 'x'", true, true],
  ["ALTER TABLE public.orders ADD COLUMN n nn_text DEFAULT 'x'", true, true],
  ["ALTER TABLE public.orders ADD COLUMN w public.wrapped_text DEFAULT 'x'", true, true],
  ["ALTER TABLE public.orders ADD COLUMN pt public.plain_text DEFAULT current_database()", false, false],
  ["ALTER TABLE public.orders ADD COLUMN tags public.nonempty_text[]", false, false],
  ["ALTER TABLE public.orders ADD COLUMN st public.order_status_enum DEFAULT 'new'", false, false],
  ["ALTER TABLE public.orders ADD COLUMN s serial", true, true],
];

// [change, Postgres rewrites, the gate says it rewrites], on public.typed (prereg 9.23).
// The gate is cautious on timestamp to timestamptz: Postgres keeps the file only
// because this server runs in UTC, and the gate does not read the time zone.
const ALTER_TYPES: [string, boolean, boolean][] = [
  ["v TYPE varchar(80)", false, false],
  ["v TYPE text", false, false],
  ["v TYPE varchar(20)", true, true],
  ["c TYPE text", true, true],
  ["n TYPE numeric(12,2)", false, false],
  ["n TYPE numeric(12,3)", true, true],
  ["ts TYPE timestamp(6)", false, false],
  ["ts TYPE timestamptz", false, true],
  ["i TYPE bigint", true, true],
  ["j TYPE jsonb", true, true],
  ["a TYPE int8[]", true, true],
  ["k TYPE inet", false, false],
  ["m TYPE public.mood", false, false],
  // Cautious: Postgres sees this USING is a plain relabel; the gate rewrites on any USING.
  ["v TYPE text USING v::text", false, true],
];
const alterType = (change: string) => `ALTER TABLE public.typed ALTER COLUMN ${change}`;

let sql: postgres.Sql;
let port: number;
let snapshot: StateSnapshot;
const notices: string[] = [];

beforeAll(async () => {
  docker("run", "-d", "--rm", "--name", NAME, "-p", "127.0.0.1::5432", "-e", "POSTGRES_PASSWORD=smoke",
    IMAGE, "-c", "shared_preload_libraries=pg_stat_statements");
  port = Number(docker("port", NAME, "5432").split("\n")[0]!.split(":").at(-1));
  // The image's init server listens on a socket only, so a TCP connection means the real server is up.
  for (let i = 0; ; i++) {
    sql = postgres({ host: "127.0.0.1", port, user: "postgres", password: "smoke", database: "postgres",
      max: 1, prepare: false, connect_timeout: 2, onnotice: (n) => notices.push(`${n.message}\n${n.detail ?? ""}`) });
    try { await sql`select 1`; break; } catch (e) {
      await sql.end({ timeout: 1 });
      if (i >= 60) throw e;
      await Bun.sleep(1000);
    }
  }
  await sql.unsafe(FIXTURE);
  // A backend flushes its statistics only after a delay; force it, so the
  // fixture's index scan shows in pg_stat_user_indexes.
  await sql`select pg_stat_force_next_flush()`;
  const primary = sql as unknown as SqlClient;
  const standby: SqlClient = {
    async unsafe(query, params) {
      const rows = await primary.unsafe(query, params);
      if (query.includes("'in_recovery'")) (rows[0]!.snapshot as { in_recovery: boolean }).in_recovery = true;
      return rows;
    },
    async end() {},
  };
  const cr = { id: "smoke", task: "smoke", steps: [...DROPS.map(([sql]) => ({ sql })), ...ADD_COLUMNS.map(([sql]) => ({ sql })),
    ...ALTER_TYPES.map(([change]) => ({ sql: alterType(change) }))] };
  snapshot = await collectSnapshot({ primary, standby }, cr, { usageWindowStart: new Date(Date.now() - 3_600_000) });
}, 120_000);

afterAll(async () => {
  await sql?.end({ timeout: 1 });
  Bun.spawnSync(["docker", "rm", "-f", NAME]);
});

describe("the snapshot SQL on Postgres 18", () => {
  // Under load a transaction can start after the snapshot's own clock and
  // before it reads pg_stat_activity; its age must still not be negative.
  // Here our transaction's now() is fixed first, then another session opens
  // a transaction and locks a table, then we read the snapshot.
  test("transaction ages are never negative", async () => {
    const other = postgres({ host: "127.0.0.1", port, user: "postgres", password: "smoke", database: "postgres", max: 1 });
    try {
      const held = await other.reserve();
      let raw: { sessions: { oldest_xact_age_s: number | null }; locks: { relation: string; xact_age_s: number | null }[] } | undefined;
      await sql.begin(async (tx) => {
        await tx`select now()`;
        await Bun.sleep(50);
        await held`begin`;
        await held`lock table public.customers in access share mode`;
        const [row] = await tx.unsafe(readFileSync(join(import.meta.dir, "..", "..", "docs", "policy-gate", "sql", "snapshot.sql"), "utf8"));
        raw = row!.snapshot;
      });
      await held`rollback`;
      held.release();
      const lock = raw!.locks.find((l) => l.relation === "public.customers");
      expect(lock?.xact_age_s).toBeGreaterThanOrEqual(0);
      expect(raw!.sessions.oldest_xact_age_s).toBeGreaterThanOrEqual(0);
    } finally {
      await other.end({ timeout: 1 });
    }
  });

  test("validates against the state snapshot schema, from a Postgres 18 server", () => {
    // collectSnapshot parses with stateSnapshotSchema, so reaching here means it validated.
    expect(snapshot.nodes.primary.server_version_num).toBeGreaterThanOrEqual(180000);
    expect(snapshot.nodes.primary.replication.in_recovery).toBe(false);
    expect(snapshot.nodes.standby.replication.in_recovery).toBe(true);
  });

  test("names relations with their schema, on search_path or not", () => {
    expect(Object.keys(snapshot.relations)).toEqual(expect.arrayContaining([
      "public.orders", "public.customers", "ops.jobs", "public.orders_status_idx", "ops.jobs_pkey",
    ]));
    expect(snapshot.relations["public.orders_status_idx"]).toMatchObject({ kind: "index", table: "public.orders", valid: true });
  });

  test("index definitions omit the index's name, so duplicates compare equal", () => {
    const def = (name: string) => (snapshot.relations[name] as { definition?: string } | undefined)?.definition;
    expect(def("ops.Jobs Id Dup")).toBe("INDEX ON ops.jobs USING btree (id)");
    expect(def("ops.jobs_id_dup2")).toBe(def("ops.Jobs Id Dup"));
    expect(def("ops.jobs_pkey")).toBe("UNIQUE INDEX ON ops.jobs USING btree (id)");
  });

  test("maps every relation kind and persistence", () => {
    const kind = (name: string) => snapshot.relations[name]?.kind;
    expect([kind("public.orders"), kind("public.events"), kind("public.orders_overview"), kind("public.orders_totals"), kind("public.ticket_seq")])
      .toEqual(["table", "partitioned_table", "view", "matview", "sequence"]);
    expect(snapshot.relations["public.scratch"]).toMatchObject({ persistence: "unlogged" });
    expect(snapshot.relations["public.orders"]).toMatchObject({ reloptions: ["autovacuum_enabled=false", "fillfactor=90"] });
  });

  test("reads constraints with their types, validation and references", () => {
    const con = (name: string) => snapshot.constraints.find((c) => c.name === name);
    expect(con("orders_status_check")).toMatchObject({ type: "check", validated: false, table: "public.orders" });
    expect(con("orders_customer_id_fkey")).toMatchObject({ type: "foreign_key", table: "public.orders", references: "public.customers" });
    expect(con("orders_pkey")).toMatchObject({ type: "primary_key", index: "public.orders_pkey" });
  });

  test("reads role and database settings", () => {
    expect(snapshot.role_db_settings).toContainEqual({ role: "app", database: "postgres", settings: ["work_mem=8MB"] });
  });

  test("reads pg_stat_statements and index usage on the primary", () => {
    expect(snapshot.nodes.primary.query_stats?.length).toBeGreaterThan(0);
    expect(snapshot.nodes.primary.usage.indexes["public.orders_status_idx"]?.idx_scan).toBeGreaterThan(0);
  });

  test("reads each called function's volatility, the most volatile overload for a shared name", () => {
    expect(snapshot.functions).toEqual({
      "auth.uid": { volatility: "stable" },
      gen_random_uuid: { volatility: "volatile" },
      now: { volatility: "stable" },
      "public.pick": { volatility: "volatile" },
      '"pg_catalog.now"': { volatility: "volatile" },
      current_database: { volatility: "stable" },
    });
  });

  test("reads which added column types are constrained domains, through base domains too", () => {
    expect(snapshot.types).toEqual({
      uuid: { constrained_domain: false },
      timestamptz: { constrained_domain: false },
      "public.nonempty_text": { constrained_domain: true },
      nn_text: { constrained_domain: true },
      "public.wrapped_text": { constrained_domain: true },
      "public.plain_text": { constrained_domain: false },
      "public.order_status_enum": { constrained_domain: false },
    });
  });

  // Whether a column add rewrites comes from Postgres itself: add the column in
  // a transaction, compare the table's relfilenode before and after, roll back.
  test.each(ADD_COLUMNS)("%s: Postgres rewrites %p, the gate says %p", async (add, rewrites, gateRewrites) => {
    let changed: boolean | undefined;
    await sql.begin(async (tx) => {
      const [before] = await tx`select pg_relation_filenode('public.orders') as f`;
      await tx.unsafe(add);
      const [after] = await tx`select pg_relation_filenode('public.orders') as f`;
      changed = before!.f !== after!.f;
      throw new Error("rollback");
    }).catch((e) => { if ((e as Error).message !== "rollback") throw e; });
    expect(changed).toBe(rewrites);
    const [action] = classify({ id: "smoke", task: "smoke", steps: [{ sql: add }] }, snapshot).actions;
    expect(action!.lock.rewrites).toBe(gateRewrites);
  });

  test("reads each altered column's current type as the classifier writes types", () => {
    expect(snapshot.columns).toEqual({
      "public.typed.v": { type: "varchar(40)" }, "public.typed.c": { type: "bpchar(10)" },
      "public.typed.n": { type: "numeric(10,2)" }, "public.typed.ts": { type: "timestamp(3)" },
      "public.typed.i": { type: "int4" }, "public.typed.j": { type: "json" }, "public.typed.a": { type: "int4[]" },
      "public.typed.k": { type: "cidr" }, "public.typed.m": { type: "public.mood" },
    });
  });

  test.each(ALTER_TYPES)("ALTER COLUMN %s: Postgres rewrites %p, the gate says %p", async (change, rewrites, gateRewrites) => {
    let changed: boolean | undefined;
    await sql.begin(async (tx) => {
      const [before] = await tx`select pg_relation_filenode('public.typed') as f`;
      await tx.unsafe(alterType(change));
      const [after] = await tx`select pg_relation_filenode('public.typed') as f`;
      changed = before!.f !== after!.f;
      throw new Error("rollback");
    }).catch((e) => { if ((e as Error).message !== "rollback") throw e; });
    expect(changed).toBe(rewrites);
    const [action] = classify({ id: "smoke", task: "smoke", steps: [{ sql: alterType(change) }] }, snapshot).actions;
    expect(action!.lock.rewrites).toBe(gateRewrites);
  });

  // What DROP ... CASCADE really drops comes from Postgres itself: drop inside a
  // transaction, read the "drop cascades to" notice, roll back. The closure
  // must name exactly those objects (#42), as the notice names them.
  test.each(DROPS)("the cascade closure is what %s drops", async (drop, target, expected) => {
    notices.length = 0;
    await sql.begin(async (tx) => { await tx.unsafe(drop); throw new Error("rollback"); }).catch((e) => {
      if ((e as Error).message !== "rollback") throw e;
    });
    const dropped = notices.join("\n").split("\n")
      .filter((l) => l.startsWith("drop cascades to ") && !/^drop cascades to \d+ other objects$/.test(l));
    expect(dropped).toHaveLength(expected.length);
    expect(snapshot.cascade[target]!.reaches.map((r) => r.identity).sort()).toEqual([...expected].sort());
  });
});
