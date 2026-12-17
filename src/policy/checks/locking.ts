import type { ActionOf, ClassifiedAction } from "../classify";
import { provenColumn } from "../classify/alter-table";
import { lockStrength, type LockMode } from "../locks";
import { thresholdValue } from "../rule-data";
import { byTxn, forKinds } from "./shared";
import type { Check, CheckContext, RuleFinding } from "./types";

// Locking and transaction-structure rules L-1 to L-4 and X-1 to X-4 (issue #10).
// They read the lock, transaction and session data the classifier attaches to
// each action (../locks.ts).

/** A threshold from the rule data in ms (durations) or bytes (sizes). */
const threshold = (ctx: CheckContext, name: string): number => thresholdValue(ctx.thresholds, name);

const atLeast = (a: ClassifiedAction, mode: LockMode) => lockStrength(a.lock.mode ?? null) >= lockStrength(mode);

const describe = (a: ClassifiedAction) => `Step ${a.step} (${a.action} on ${a.lock.relations.join(", ") || a.objects.join(", ")})`;

// L-1: a step taking SHARE or stronger runs with lock_timeout <= T_lock set in
// its own session (SET, or SET LOCAL in the same transaction), and declares retries.
const lockTimeoutSet: Check = (ctx) => {
  const limit = threshold(ctx, "T_lock");
  return ctx.actions.flatMap((a) => {
    const ms = a.session.lock_timeout_ms ?? null;
    const protectedStep = ms !== null && ms > 0 && ms <= limit;
    const retries = (a.retries ?? 0) > 0;
    if (protectedStep && retries) return [];
    const missing = [
      ...(protectedStep ? [] : [ms === null || ms === 0 ? "no lock_timeout is set in its session" : `its session's lock_timeout (${ms} ms) is above T_lock (${limit} ms)`]),
      ...(retries ? [] : ["it declares no retry count"]),
    ];
    return [{
      step: a.step,
      reason: `${describe(a)} takes ${a.lock.mode}, but ${missing.join(" and ")}. Waiting for that lock queues every later query on the table.`,
      fix_hint: `Run SET lock_timeout = '1s' (at most ${limit / 1000}s) in an earlier step, or SET LOCAL in the same transaction, and give the step a retry count.`,
      evidence: { action: a.action, lock: a.lock.mode, relations: a.lock.relations, lock_timeout_ms: ms, retries: a.retries ?? null },
    }];
  });
};


/** The size of the relation an action acts on (its first locked relation); undefined when the snapshot does not list it. */
function targetSize(ctx: CheckContext, a: ClassifiedAction): { relation: string; total_bytes: number } | undefined {
  const relation = a.lock.relations[0] ?? a.objects[0];
  const rel = relation === undefined ? undefined : ctx.snapshot.relations[relation];
  return rel ? { relation, total_bytes: rel.total_bytes } : undefined;
}

// L-3 and L-4 judge a table by its size. A table the change request creates
// in an earlier statement is empty, so it is not measured; any other table
// the snapshot does not list cannot be judged, so the step escalates
// (prereg 9.21).
function unknownTable(ctx: CheckContext, a: ClassifiedAction): RuleFinding | undefined {
  const relation = a.lock.relations[0] ?? a.objects[0];
  if (relation === undefined || ctx.snapshot.relations[relation] !== undefined) return undefined;
  const createdAt = ctx.created?.get(relation);
  if (createdAt !== undefined && createdAt < a.txn.statement) return undefined;
  return {
    step: a.step,
    verdict: "escalate",
    reason: `${describe(a)} acts on ${relation}, which the snapshot does not list and no earlier step creates, so its size cannot be checked against S_scan.`,
    fix_hint: "Check the table name. If it is right, recollect the snapshot so it lists the table, or let a human judge its size.",
    evidence: { action: a.action, relation, reason: "not_in_snapshot" },
  };
}

const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(2)} GiB`;

// L-3: a validating constraint, blocking index build, rewriting column type
// change, or ADD COLUMN that rewrites or scans, scans or rewrites its table
// under a lock that blocks writes, so the table may be at most S_scan.
const scansOrRewrites = (a: ClassifiedAction) =>
  a.action === "ddl.alter_column_type" ? a.lock.rewrites
  : a.action === "ddl.add_column" ? a.lock.rewrites || a.lock.scans
  : true;

const lockedScanSize = forKinds(["ddl.add_constraint_validating", "idx.create_blocking", "ddl.alter_column_type", "ddl.add_column"], (ctx) => {
  const limit = threshold(ctx, "S_scan");
  return ctx.actions
    .filter((a) => scansOrRewrites(a))
    .flatMap((a): RuleFinding[] => {
      const unknown = unknownTable(ctx, a);
      if (unknown) return [unknown];
      const size = targetSize(ctx, a);
      if (!size || size.total_bytes <= limit) return [];
      return [{
        step: a.step,
        verdict: "reject",
        reason: `${describe(a)} ${a.lock.rewrites ? "rewrites" : "scans"} ${size.relation} (${gib(size.total_bytes)}, above S_scan ${gib(limit)}) while holding ${a.lock.mode}, blocking writes for the whole ${a.lock.rewrites ? "rewrite" : "scan"}.`,
        fix_hint: ctx.rule.fix_hint ?? "Use a form that does not scan under a blocking lock.",
        evidence: { action: a.action, relation: size.relation, total_bytes: size.total_bytes, limit_bytes: limit, lock: a.lock.mode },
      }];
    });
});

// Whether a validated constraint proves the column NOT NULL before the action
// runs: one already in the catalog, or one validated earlier in the change
// request, which the classifier records as proof_step.
function notNullProven(ctx: CheckContext, a: ActionOf<"ddl.set_not_null">, table: string): boolean {
  if (a.proof_step !== undefined) return true;
  return ctx.snapshot.constraints.some((c) => c.table === table && c.validated && provenColumn(c.definition) === a.column
    && !(a.dropped_constraints ?? []).includes(c.name));
}

// L-4: SET NOT NULL scans the table under ACCESS EXCLUSIVE unless a validated
// constraint already proves the column, so a table above S_scan needs the proof.
const setNotNullProven = forKinds(["ddl.set_not_null"], (ctx) => {
  const limit = threshold(ctx, "S_scan");
  return ctx.actions.flatMap((a): RuleFinding[] => {
    const unknown = unknownTable(ctx, a);
    if (unknown) return [unknown];
    const size = targetSize(ctx, a);
    if (!size || size.total_bytes <= limit || notNullProven(ctx, a, size.relation)) return [];
    return [{
      step: a.step,
      verdict: "reject",
      reason: `${describe(a)} scans ${size.relation} (${gib(size.total_bytes)}, above S_scan ${gib(limit)}) under ACCESS EXCLUSIVE to check ${a.column}, because no validated constraint proves ${a.column} NOT NULL.`,
      fix_hint: ctx.rule.fix_hint ?? "Prove the column NOT NULL with a validated constraint first.",
      evidence: { action: a.action, relation: size.relation, column: a.column, total_bytes: size.total_bytes, limit_bytes: limit },
    }];
  });
});

// X-1: these actions must run outside a transaction block, where Postgres
// refuses them (a multi-statement step is an implicit block): a concurrent
// index build or drop, VACUUM, and a config step (ALTER SYSTEM). A reload,
// pg_reload_conf(), runs inside one, so X-1 does not apply to it.
const outsideTxnBlock = forKinds(["idx.create_concurrent", "idx.drop_concurrent", "cfg.set_reload", "cfg.set_restart", "maint.vacuum_analyze"], (ctx) =>
  ctx.actions.filter((a) => a.txn.block !== "none").map((a) => ({
    step: a.step,
    reason: a.txn.block === "explicit"
      ? `Step ${a.step} (${a.action}) runs while a BEGIN is open; it must run outside a transaction block.`
      : `Step ${a.step} (${a.action}) shares its SQL step with other statements, which run as one implicit transaction; it must run outside a transaction block.`,
    fix_hint: "Put the statement in its own SQL step, after the COMMIT of any open transaction.",
    evidence: { action: a.action, block: a.txn.block, txn_group: a.txn.group },
  })));

// X-3: locks are held until COMMIT, so a second ACCESS EXCLUSIVE statement on a
// large relation in the same transaction stretches the time it stays locked.
const oneBigExclusivePerTxn: Check = (ctx) => {
  const limit = threshold(ctx, "S_scan");
  const big = (a: ClassifiedAction) => a.lock.mode === "AccessExclusiveLock"
    && a.lock.relations.find((r) => (ctx.snapshot.relations[r]?.total_bytes ?? 0) > limit);
  return byTxn(ctx.actions).flatMap((group) => {
    // One hit per statement: the subcommands of one ALTER TABLE take the lock once.
    const seen = new Set<number>();
    const [first, ...rest] = group.filter((a) => big(a) && !seen.has(a.txn.statement) && seen.add(a.txn.statement));
    return rest.map((a) => {
        const relation = big(a) as string;
        return {
          step: a.step,
          reason: `Step ${a.step} (${a.action}) takes ACCESS EXCLUSIVE on ${relation}, above S_scan, in the same transaction as step ${first.step} (${first.action}); the lock is held across both until COMMIT.`,
          fix_hint: "COMMIT between the two statements, each with its own lock_timeout and retries.",
          evidence: { action: a.action, relation, first_step: first.step, txn_group: a.txn.group },
        };
      });
  });
};

// X-4: DML in the same transaction as a SHARE ROW EXCLUSIVE or stronger lock
// keeps that lock held while the DML runs, which grows with the rows it changes.
const noDdlWithDml: Check = (ctx) => byTxn(ctx.actions).flatMap((group) => {
  const dml = group.find((a) => a.action === "dml.bounded");
  if (!dml) return [];
  return group.filter((a) => a !== dml && a.action !== "dml.bounded" && atLeast(a, "ShareRowExclusiveLock")).map((a) => ({
    step: a.step,
    reason: `Step ${a.step} (${a.action}) takes ${a.lock.mode} on ${a.lock.relations.join(", ")} in the same transaction as DML in step ${dml.step}, so the lock is held until the DML commits.`,
    fix_hint: "COMMIT the schema change first, then run the DML in its own transactions, batched to at most B rows each.",
    evidence: { action: a.action, lock: a.lock.mode, relation: a.lock.relations[0], dml_step: dml.step, txn_group: a.txn.group },
  }));
});

// X-2: a NOT VALID add holds its ACCESS EXCLUSIVE lock until COMMIT, so a
// VALIDATE in the same transaction scans the table under that lock.
const notValidCommitted = forKinds(["ddl.add_check_not_valid", "ddl.validate_constraint"], (ctx) => ctx.actions.flatMap((v, i) => {
  if (v.action !== "ddl.validate_constraint") return [];
  const add = ctx.actions.slice(0, i).find((a) =>
    a.action === "ddl.add_check_not_valid" && a.objects[0] === v.objects[0] && a.txn.group === v.txn.group
    && (a.constraint.name === undefined || a.constraint.name === v.constraint.name));
  if (!add) return [];
  return [{
    step: v.step,
    reason: `Step ${v.step} validates ${v.constraint.name} on ${v.objects[0]} in the same transaction as its NOT VALID add (step ${add.step}), so the scan runs under the add's ACCESS EXCLUSIVE lock.`,
    fix_hint: "COMMIT after the NOT VALID add, then VALIDATE CONSTRAINT in its own transaction.",
    evidence: { constraint: v.constraint.name, relation: v.objects[0], add_step: add.step, txn_group: v.txn.group },
  }];
}));

// L-2: no transaction older than A_txn holds or waits on a lock on a relation
// the step locks at SHARE or stronger. The review never waits: it defers, and
// the live driver rechecks (ADR 0004). Locks are read from the primary, where
// the step runs; the oldest blocker is reported.
const noOldBlocker: Check = (ctx) => {
  const limitS = threshold(ctx, "A_txn") / 1000;
  const locks = ctx.snapshot.nodes.primary.locks;
  return ctx.actions.flatMap((a) => {
    const old = locks
      .filter((l) => a.lock.relations.includes(l.relation) && (l.xact_age_s ?? 0) > limitS)
      .sort((x, y) => (y.xact_age_s ?? 0) - (x.xact_age_s ?? 0));
    if (old.length === 0) return [];
    const l = old[0];
    return [{
      step: a.step,
      reason: `L-2: ${describe(a)} needs ${a.lock.mode}, but a transaction ${l.xact_age_s} s old (pid ${l.pid}, older than A_txn ${limitS} s) ${l.granted ? "holds" : "waits on"} ${l.mode} on ${l.relation}.`,
      fix_hint: "Wait for the old transaction to end; if it does not end within D_budget, a human decides whether to end it.",
      evidence: { action: a.action, relation: l.relation, mode: l.mode, granted: l.granted, pid: l.pid, xact_age_s: l.xact_age_s, blockers: old.length },
    }];
  });
};

export const LOCKING_CHECKS: Record<string, Check> = {
  "L-1": lockTimeoutSet, "L-2": noOldBlocker, "L-3": lockedScanSize, "L-4": setNotNullProven,
  "X-1": outsideTxnBlock, "X-2": notValidCommitted, "X-3": oneBigExclusivePerTxn, "X-4": noDdlWithDml,
};
