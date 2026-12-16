import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SqlClient } from "../schema/types";
import type { PolicyChangeRequest } from "./classify";
import { DEFAULT_SCHEMA, calledFunctionParts, nameKey, nameParts } from "./classify/ast";
import { loadParser, parseSql } from "./parse";
import { stateSnapshotSchema, type StateSnapshot } from "./snapshot";

// The snapshot collector (issue #6). It runs the design pack's SQL on both
// nodes, plus, on the primary, the CASCADE closure query for each drop target
// in the change request, the volatility query for each function it calls
// (#51), the domain query for each type its ADD COLUMNs use and the column
// type query for each column its ALTER COLUMN TYPEs change (prereg 9.23), and returns
// one validated state snapshot. Read-only.
// Connections come from the caller, e.g. createClient() in src/telemetry/collect.ts.

const SQL_DIR = join(import.meta.dir, "..", "..", "docs", "policy-gate", "sql");
const sqlFile = (name: string) => readFileSync(join(SQL_DIR, name), "utf8");

// cascade_closure.sql is written for psql variables; we bind them as parameters.
const CASCADE_SQL = () => sqlFile("cascade_closure.sql").replaceAll(":'refclass'", "$1::text").replaceAll(":'target'", "$2::text");
const TYPE_DOMAIN_SQL = () => sqlFile("type_domain.sql").replaceAll(":'schema'", "$1::text").replaceAll(":'name'", "$2::text");
const COLUMN_TYPE_SQL = () => sqlFile("column_type.sql").replaceAll(":'schema'", "$1::text").replaceAll(":'table'", "$2::text").replaceAll(":'column'", "$3::text");
const VOLATILITY_SQL = () => sqlFile("function_volatility.sql").replaceAll(":'schema'", "$1::text").replaceAll(":'name'", "$2::text");
const PGSS_INSTALLED_SQL = "SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements') AS installed";

export type NodeConnections = { primary: SqlClient; standby: SqlClient };

export type CollectOptions = {
  /** Start of the usage window W, e.g. when the workload started. */
  usageWindowStart: Date;
};

type Raw = Record<string, any>;
type NodeName = "primary" | "standby";

const RELKIND: Record<string, string> = { r: "table", p: "partitioned_table", m: "matview", v: "view", S: "sequence", f: "foreign_table" };
const PERSISTENCE: Record<string, string> = { p: "permanent", u: "unlogged", t: "temporary" };
const REPLICA_IDENTITY: Record<string, string> = { d: "default", n: "nothing", f: "full", i: "index" };
const CONSTRAINT_TYPE: Record<string, string> = { p: "primary_key", u: "unique", f: "foreign_key", c: "check", n: "not_null", x: "exclusion", t: "trigger" };

// Unknown codes pass through unmapped, so the schema rejects them by name.
const code = (map: Record<string, string>, value: string) => map[value] ?? value;

async function pgssRows(client: SqlClient, settings: Record<string, { value: string }>): Promise<unknown[] | null> {
  // The view errors on a node that does not preload the library.
  const preloaded = (settings.shared_preload_libraries?.value ?? "").split(",").map((l) => l.trim()).includes("pg_stat_statements");
  if (!preloaded) return null;
  const [{ installed }] = await client.unsafe(PGSS_INSTALLED_SQL);
  if (!installed) return null;
  const [{ pgss }] = await client.unsafe(sqlFile("snapshot_pgss.sql"));
  return pgss as unknown[];
}

async function collectNode(client: SqlClient, role: NodeName) {
  const [{ snapshot: raw }] = (await client.unsafe(sqlFile("snapshot.sql"))) as [{ snapshot: Raw }];
  if (raw.in_recovery !== (role === "standby")) {
    throw new Error(`The ${role} connection reaches a node with in_recovery = ${raw.in_recovery}`);
  }
  const settings = Object.fromEntries((raw.settings as Raw[]).map(({ name, setting, ...rest }) => [name, { value: setting, ...rest }]));
  return {
    raw,
    node: {
      collected_at: raw.collected_at,
      server_version_num: raw.server_version_num,
      settings,
      replication: { in_recovery: raw.in_recovery, replicas: raw.replicas, wal_receiver: raw.wal_receiver, slots: raw.slots },
      sessions: raw.sessions,
      locks: raw.locks,
      usage: {
        indexes: Object.fromEntries((raw.index_usage as Raw[]).map(({ index, ...rest }) => [index, rest])),
        tables: Object.fromEntries((raw.table_usage as Raw[]).map(({ table, ...rest }) => [table, rest])),
      },
      query_stats: await pgssRows(client, settings),
    },
  };
}

// Catalog state comes from the primary; a physical standby has the same catalog.
function relations(raw: Raw) {
  const out: Record<string, unknown> = {};
  for (const r of raw.relations as Raw[]) {
    out[r.name] = {
      kind: code(RELKIND, r.kind), total_bytes: r.total_bytes, reltuples: r.reltuples,
      persistence: code(PERSISTENCE, r.persistence), reloptions: r.reloptions ?? [],
      replica_identity: code(REPLICA_IDENTITY, r.replica_identity),
    };
  }
  for (const i of raw.indexes as Raw[]) {
    out[i.index] = {
      kind: "index", table: i.table, total_bytes: i.total_bytes, valid: i.valid,
      primary: i.primary, unique: i.unique, replica_identity: i.replident, definition: i.definition,
    };
  }
  return out;
}

type DropTarget = { refclass: "pg_class" | "pg_type"; target: string };

const PG_CLASS_DROPS = new Set(["OBJECT_TABLE", "OBJECT_INDEX", "OBJECT_VIEW", "OBJECT_MATVIEW", "OBJECT_SEQUENCE", "OBJECT_FOREIGN_TABLE"]);
const PG_TYPE_DROPS = new Set(["OBJECT_TYPE", "OBJECT_DOMAIN"]);

const qualifiedName = (parts: string[]) => (parts.length === 1 ? `public.${parts[0]}` : parts.join("."));

/** The parse tree of every statement in the change request's SQL steps that parse. */
function statements(cr: PolicyChangeRequest): Raw[] {
  const out: Raw[] = [];
  for (const step of cr.steps) {
    const sql = (step as { sql?: unknown } | null)?.sql;
    if (typeof sql !== "string") continue;
    const parsed = parseSql(sql);
    if (parsed.ok) out.push(...parsed.stmts.map((s) => s.stmt as Raw));
  }
  return out;
}

/** Every object a DROP in the change request names, whether or not it says CASCADE. */
function dropTargets(cr: PolicyChangeRequest): DropTarget[] {
  const out = new Map<string, DropTarget>();
  for (const stmt of statements(cr)) {
    const drop = stmt.DropStmt;
    if (!drop) continue;
    const refclass = PG_CLASS_DROPS.has(drop.removeType) ? "pg_class" : PG_TYPE_DROPS.has(drop.removeType) ? "pg_type" : undefined;
    if (!refclass) continue;
    for (const obj of drop.objects as Raw[]) {
      const items: Raw[] = obj.List?.items ?? obj.TypeName?.names ?? [];
      const target = qualifiedName(items.map((i) => i.String?.sval as string));
      out.set(target, { refclass, target });
    }
  }
  return [...out.values()];
}

type LookupName = { key: string; schema: string; name: string };

// A name of one or two parts, as the classifier's key and the schema ("" when
// unqualified) and name the lookup SQL binds. Parts are never split on dots,
// so a quoted "pg_catalog.now" stays one name. Longer names are left out.
function lookupNames(names: string[][]): LookupName[] {
  const out = new Map<string, LookupName>();
  for (const parts of names) {
    const key = nameKey(parts);
    if (parts.length > 2 || out.has(key)) continue;
    out.set(key, parts.length === 2 ? { key, schema: parts[0]!, name: parts[1]! } : { key, schema: "", name: parts[0]! });
  }
  return [...out.values()];
}

/** The types the change request's ADD COLUMNs use, except arrays and built-ins the parser qualifies. */
function addedColumnTypes(stmts: Raw[]): string[][] {
  const out: string[][] = [];
  for (const stmt of stmts) {
    for (const cmd of (stmt.AlterTableStmt?.cmds ?? []) as Raw[]) {
      const t = cmd.AlterTableCmd?.subtype === "AT_AddColumn" ? cmd.AlterTableCmd.def?.ColumnDef?.typeName : undefined;
      if (!t || t.arrayBounds || t.names?.[0]?.String?.sval === "pg_catalog") continue;
      out.push(nameParts(t.names));
    }
  }
  return out;
}

type ColumnLookup = { key: string; schema: string; table: string; column: string };

/** Each column an ALTER COLUMN TYPE changes, keyed as the classifier names it ("public.orders.note"). */
function alteredColumns(stmts: Raw[]): ColumnLookup[] {
  const out = new Map<string, ColumnLookup>();
  for (const stmt of stmts) {
    const body = stmt.AlterTableStmt;
    if (!body || body.objtype !== "OBJECT_TABLE") continue;
    const schema: string = body.relation.schemaname ?? DEFAULT_SCHEMA;
    const table: string = body.relation.relname;
    for (const cmd of (body.cmds ?? []) as Raw[]) {
      if (cmd.AlterTableCmd?.subtype !== "AT_AlterColumnType") continue;
      const column: string = cmd.AlterTableCmd.name;
      const key = `${schema}.${table}.${column}`;
      if (!out.has(key)) out.set(key, { key, schema, table, column });
    }
  }
  return [...out.values()];
}

/**
 * Collect a validated state snapshot from both nodes. The change request names
 * the drop targets whose CASCADE closures the snapshot carries.
 */
export async function collectSnapshot(
  connections: NodeConnections, cr: PolicyChangeRequest, options: CollectOptions,
): Promise<StateSnapshot> {
  await loadParser();
  const [primary, standby] = await Promise.all([
    collectNode(connections.primary, "primary"),
    collectNode(connections.standby, "standby"),
  ]);
  const cascade: Record<string, unknown> = {};
  const cascadeSql = CASCADE_SQL();
  for (const { refclass, target } of dropTargets(cr)) {
    const reaches = await connections.primary.unsafe(cascadeSql, [refclass, target]);
    cascade[target] = { refclass, reaches: reaches.map((r) => ({ object_type: r.object_type, identity: r.identity })) };
  }
  const functions: Record<string, unknown> = {};
  const volatilitySql = VOLATILITY_SQL();
  const stmts = statements(cr);
  for (const { key, schema, name } of lookupNames(calledFunctionParts(stmts))) {
    const [row] = await connections.primary.unsafe(volatilitySql, [schema, name]);
    if (row?.volatility) functions[key] = { volatility: row.volatility };
  }
  const types: Record<string, unknown> = {};
  const typeSql = TYPE_DOMAIN_SQL();
  for (const { key, schema, name } of lookupNames(addedColumnTypes(stmts))) {
    const [row] = await connections.primary.unsafe(typeSql, [schema, name]);
    if (row && row.constrained_domain !== null) types[key] = { constrained_domain: row.constrained_domain };
  }
  const columns: Record<string, unknown> = {};
  const columnSql = COLUMN_TYPE_SQL();
  for (const { key, schema, table, column } of alteredColumns(stmts)) {
    const [row] = await connections.primary.unsafe(columnSql, [schema, table, column]);
    if (row?.column_type) columns[key] = { type: row.column_type };
  }
  return stateSnapshotSchema.parse({
    collected_at: primary.raw.collected_at,
    usage_window_start: options.usageWindowStart.toISOString(),
    database: primary.raw.database,
    nodes: { primary: primary.node, standby: standby.node },
    relations: relations(primary.raw),
    constraints: (primary.raw.constraints as Raw[]).map((c) => ({ ...c, type: code(CONSTRAINT_TYPE, c.type) })),
    role_db_settings: (primary.raw.role_db_settings as Raw[]).map((r) => ({ ...r, settings: r.settings ?? [] })),
    cascade,
    functions,
    types,
    columns,
  });
}
