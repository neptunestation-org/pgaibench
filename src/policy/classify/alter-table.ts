import { LOCK_PROFILES, type ActionLock } from "../locks";
import type { StateSnapshot } from "../snapshot";
import { typeChangeRewrites } from "./type-change";
import { calledFunctionParts, defElemValue, nameKey, nameParts, qualify, typeName, type Node } from "./ast";
import { deny, ok, type Classified, type ActionDraft, type ClassifiedAction, type ConstraintInfo, type StatementClassifier } from "./types";

const CONSTRAINT_TYPES: Record<string, ConstraintInfo["type"]> = {
  CONSTR_CHECK: "check", CONSTR_NOTNULL: "not_null", CONSTR_FOREIGN: "foreign_key",
  CONSTR_UNIQUE: "unique", CONSTR_PRIMARY: "primary_key", CONSTR_EXCLUSION: "exclusion",
};

// Postgres stores a default that calls only stable or immutable functions
// once, in the catalog. A default calling a volatile function
// (gen_random_uuid(), nextval()) is evaluated per row, rewriting the table.
// The snapshot gives each called function's volatility from pg_proc (#51).
// For a function it does not list, we fall back to these built-ins known to
// be stable or immutable, and assume any other function is volatile.
const STABLE_DEFAULTS = new Set(["now", "transaction_timestamp", "statement_timestamp", "lower", "upper", "length", "abs", "round"]);

const isVolatile = (parts: string[], snapshot: StateSnapshot) => {
  const key = nameKey(parts);
  if (Object.hasOwn(snapshot.functions, key)) return snapshot.functions[key]!.volatility === "volatile";
  return !(parts.length === 1 && STABLE_DEFAULTS.has(parts[0]!));
};

// Adding a column of a domain with a CHECK or NOT NULL constraint rewrites the
// table whatever the default, because Postgres checks every row (checked on PG
// 18.4). The snapshot says which types are such domains. Built-ins the parser
// qualifies with pg_catalog (int, boolean, varchar) and arrays never are; for
// any other type the snapshot does not list, we fall back to these built-ins
// written without a schema, which resolve to pg_catalog first, and assume any
// other type is a constrained domain. serial is not on the list: it adds a
// nextval() default, which rewrites.
const BUILTIN_TYPES = new Set([
  "text", "uuid", "json", "jsonb", "bytea", "date", "time", "timetz", "timestamp", "timestamptz", "interval",
  "bool", "int2", "int4", "int8", "float4", "float8", "numeric", "varchar", "bpchar", "money", "inet", "cidr",
  "macaddr", "macaddr8", "xml", "tsvector", "tsquery", "oid", "name",
]);

function isConstrainedDomain(t: Node | undefined, snapshot: StateSnapshot): boolean {
  if (!t || t.arrayBounds || t.names?.[0]?.String?.sval === "pg_catalog") return false;
  const parts = nameParts(t.names);
  const key = nameKey(parts);
  if (Object.hasOwn(snapshot.types, key)) return snapshot.types[key]!.constrained_domain;
  return !(parts.length === 1 && BUILTIN_TYPES.has(parts[0]!));
}

// ADD COLUMN constraints that store a value per row, so the table is rewritten
// (a stored generated or identity column; a PG 18 virtual column stores
// nothing), and ones that read every row to build an index or check existing rows.
// Postgres skips validating a new column's foreign key unless the column has a
// DEFAULT clause (even DEFAULT NULL): without one, every row is NULL.
const rewritingColumnConstraint = (c: Node) =>
  c.contype === "CONSTR_IDENTITY" || (c.contype === "CONSTR_GENERATED" && c.generated_kind === "s");
const SCANNING_COLUMN_CONSTRAINTS = new Set(["CONSTR_UNIQUE", "CONSTR_PRIMARY", "CONSTR_CHECK"]);
const scanningColumnConstraint = (c: Node, hasDefault: boolean) =>
  SCANNING_COLUMN_CONSTRAINTS.has(c.contype) || (c.contype === "CONSTR_FOREIGN" && hasDefault);

// The column a constraint proves NOT NULL: NOT NULL col, or CHECK (col IS NOT NULL).
function notNullColumn(c: Node): string | undefined {
  if (c.contype === "CONSTR_NOTNULL" && c.keys?.length === 1) return c.keys[0].String?.sval;
  const test = c.contype === "CONSTR_CHECK" ? c.raw_expr?.NullTest : undefined;
  const fields = test?.nulltesttype === "IS_NOT_NULL" ? test.arg?.ColumnRef?.fields : undefined;
  return fields?.length === 1 ? fields[0].String?.sval : undefined;
}

// ALTER TABLE: one action per subcommand, except that SET (storage parameters)
// subcommands merge into one ddl.set_reloption action. A subcommand outside the
// vocabulary denies the whole statement.
function classifyAlterTable(body: Node, step: number, snapshot: StateSnapshot): Classified {
  if (body.objtype !== "OBJECT_TABLE") {
    return deny(step, "unknown_statement", `Step ${step} is an ALTER statement on a ${body.objtype}, which is not in the policy gate's action vocabulary.`,
      "Use only statements the policy gate can classify, or escalate.", { statement: "AlterTableStmt", objtype: body.objtype });
  }
  const target = qualify(body.relation.schemaname, body.relation.relname);
  const actions: ActionDraft[] = [];
  let reloption: Extract<ActionDraft, { action: "ddl.set_reloption" }> | undefined;
  for (const { AlterTableCmd: cmd } of body.cmds as Node[]) {
    const base = { step, objects: [target] };
    switch (cmd.subtype) {
      case "AT_AddColumn": {
        const constraints: Node[] = (cmd.def?.ColumnDef?.constraints ?? []).map((c: Node) => c.Constraint ?? {});
        const defaults = constraints.filter((c) => c.contype === "CONSTR_DEFAULT");
        const rewrites = calledFunctionParts(defaults).some((f) => isVolatile(f, snapshot))
          || isConstrainedDomain(cmd.def?.ColumnDef?.typeName, snapshot)
          || constraints.some(rewritingColumnConstraint);
        const scans = rewrites || constraints.some((c) => scanningColumnConstraint(c, defaults.length > 0));
        actions.push({ ...base, action: "ddl.add_column", column: cmd.def?.ColumnDef?.colname,
          lock: { ...LOCK_PROFILES["ddl.add_column"], rewrites, scans, relations: [target] } });
        continue;
      }
      case "AT_AddConstraint": {
        const c: Node = cmd.def.Constraint;
        const type = CONSTRAINT_TYPES[c.contype];
        if (!type) break;
        const notValid = c.skip_validation === true;
        const action = notValid ? "ddl.add_check_not_valid" : "ddl.add_constraint_validating";
        const constraint: ConstraintInfo = { name: c.conname, type, not_null_column: notNullColumn(c) };
        // A foreign key takes SHARE ROW EXCLUSIVE on both tables (PG 18 ALTER TABLE).
        const referenced = type === "foreign_key" ? qualify(c.pktable.schemaname, c.pktable.relname) : undefined;
        const lock: ActionLock = referenced
          ? { ...LOCK_PROFILES[action], mode: "ShareRowExclusiveLock", relations: [target, referenced] }
          : { ...LOCK_PROFILES[action], relations: [target] };
        actions.push({ ...base, objects: referenced ? [target, referenced] : [target], action, constraint, lock });
        continue;
      }
      case "AT_ValidateConstraint":
        actions.push({ ...base, action: "ddl.validate_constraint", constraint: { name: cmd.name } });
        continue;
      case "AT_SetNotNull":
        actions.push({ ...base, action: "ddl.set_not_null", column: cmd.name });
        continue;
      case "AT_AlterColumnType": {
        // A USING expression or a new collation makes Postgres recompute or
        // recheck every row; otherwise the current type decides (prereg 9.23).
        const def = cmd.def.ColumnDef;
        const new_type = typeName(def.typeName);
        const key = `${target}.${cmd.name}`;
        const current_type = Object.hasOwn(snapshot.columns, key) ? snapshot.columns[key]!.type : undefined;
        const rewrites = def.raw_default !== undefined || def.collClause !== undefined || typeChangeRewrites(current_type, new_type);
        actions.push({ ...base, action: "ddl.alter_column_type", column: cmd.name, new_type, ...(current_type ? { current_type } : {}),
          lock: { ...LOCK_PROFILES["ddl.alter_column_type"], rewrites, scans: rewrites, relations: [target] } });
        continue;
      }
      case "AT_DropColumn":
        // CASCADE also drops views and constraints on the column, and we
        // collect no column-level dependency closure, so it stays denied.
        if (cmd.behavior === "DROP_CASCADE") break;
        actions.push({ ...base, action: "ddl.drop_column", column: cmd.name });
        continue;
      case "AT_SetRelOptions":
      case "AT_ResetRelOptions": {
        if (!reloption) {
          reloption = { ...base, action: "ddl.set_reloption", options: {} };
          actions.push(reloption);
        }
        for (const item of cmd.def?.List?.items ?? []) {
          const d: Node = item.DefElem;
          const name = d.defnamespace ? `${d.defnamespace}.${d.defname}` : d.defname;
          if (cmd.subtype === "AT_SetRelOptions") reloption.options[name] = defElemValue(d.arg);
          else (reloption.reset ??= []).push(name);
        }
        continue;
      }
      case "AT_DropConstraint": {
        // CASCADE would also drop what depends on the constraint (e.g. foreign
        // keys on other tables that reference its index), so it stays denied.
        if (cmd.behavior === "DROP_CASCADE") break;
        // A foreign key's referenced table is locked too, and touched for ticket scope.
        const known = snapshot.constraints.find((c) => c.table === target && c.name === cmd.name);
        const referenced = known?.type === "foreign_key" && known.references ? known.references : undefined;
        const relations = referenced ? [target, referenced] : [target];
        actions.push({
          ...base, objects: relations, action: "ddl.drop_constraint",
          constraint: { name: cmd.name, ...(known && known.type !== "trigger" ? { type: known.type } : {}) },
          lock: { ...LOCK_PROFILES["ddl.drop_constraint"], relations },
        });
        continue;
      }
    }
    return deny(step, "unknown_statement", `Step ${step} has an ALTER TABLE ${cmd.subtype} subcommand, which is not in the policy gate's action vocabulary.`,
      "Use only statements the policy gate can classify, or escalate.", { statement: "AlterTableStmt", subtype: cmd.subtype });
  }
  return ok(...actions);
}

export const ALTER_TABLE_STATEMENTS: Record<string, StatementClassifier> = {
  AlterTableStmt: ({ body, step, snapshot }) => classifyAlterTable(body, step, snapshot),
};

/** The column a catalog constraint definition proves NOT NULL, if any. */
export function provenColumn(definition: string): string | undefined {
  // pg_get_constraintdef appends NOT VALID to an unvalidated constraint.
  const d = definition.trim().replace(/\s+NOT VALID$/i, "");
  const m = /^NOT NULL "?(\w+)"?$/i.exec(d) ?? /^CHECK \(+"?(\w+)"? IS NOT NULL\)+$/i.exec(d);
  return m?.[1];
}

/**
 * Marks each SET NOT NULL with the earlier action, on the same table, that
 * validates a constraint proving its column: a NOT NULL check added with
 * validation, or a VALIDATE of one added NOT VALID earlier or already in the
 * catalog. A proof dropped again before the SET NOT NULL does not count. A
 * constraint validated before the change request is the check's to read from
 * the snapshot, less the ones the change request drops first
 * (dropped_constraints).
 */
export function markNotNullProofs(actions: ClassifiedAction[], snapshot: StateSnapshot): ClassifiedAction[] {
  return actions.map((a, i) => {
    if (a.action !== "ddl.set_not_null") return a;
    const table = a.objects[0];
    const column = a.column;
    const earlier = actions.slice(0, i).filter((x) => x.objects[0] === table);
    const droppedAfter = (k: number, name: string | undefined) =>
      earlier.slice(k + 1).some((x) => x.action === "ddl.drop_constraint" && x.constraint.name === name);
    const proves = (name: string | undefined) =>
      earlier.some((x) => x.action === "ddl.add_check_not_valid" && x.constraint.name === name && x.constraint.not_null_column === column)
      || snapshot.constraints.some((c) => c.table === table && c.name === name && provenColumn(c.definition) === column);
    const proofs = earlier.filter((x, k) =>
      ((x.action === "ddl.add_constraint_validating" && x.constraint.not_null_column === column)
        || (x.action === "ddl.validate_constraint" && proves(x.constraint.name)))
      && !droppedAfter(k, "constraint" in x ? x.constraint.name : undefined));
    const dropped = earlier.flatMap((x) => (x.action === "ddl.drop_constraint" && x.constraint.name !== undefined ? [x.constraint.name] : []));
    return {
      ...a,
      ...(proofs.length > 0 ? { proof_step: proofs[0].step } : {}),
      ...(dropped.length > 0 ? { dropped_constraints: dropped } : {}),
    };
  });
}
