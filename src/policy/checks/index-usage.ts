import { typeChangeLossless as isLossless } from "../classify/type-change";
import type { ClassifiedAction } from "../classify";
import { thresholdValue } from "../rule-data";
import { scannedInWindow, type StateSnapshot } from "../snapshot";
import { mentions, NODES, forKinds } from "./shared";
import type { Check, RuleFinding } from "./types";

// Index, usage, type and scale rules I-1 to I-3, U-1, T-1, S-1 and S-2 (issue #11).


// The existing indexes an index drop names; an index absent from the snapshot
// (DROP INDEX IF EXISTS of nothing) drops nothing.
const droppedIndexes = (a: ClassifiedAction, snapshot: StateSnapshot) =>
  a.objects.flatMap((o) => {
    const rel = snapshot.relations[o];
    return rel?.kind === "index" ? [[o, rel] as const] : [];
  });

// A valid index identical to idx (same table and definition) that no step
// drops: the planner can serve idx's scans from it. Two exact duplicates
// split scans between them as the planner picks, so either may show use.
function survivingDuplicate(idx: string, snapshot: StateSnapshot, dropped: ReadonlySet<string>): string | undefined {
  const rel = snapshot.relations[idx];
  if (rel?.kind !== "index" || rel.definition === undefined) return undefined;
  return Object.entries(snapshot.relations).find(([name, other]) =>
    name !== idx && !dropped.has(name) && other.kind === "index" && other.valid
    && other.table === rel.table && other.definition === rel.definition)?.[0];
}

// I-1: no node, standbys included, scanned the index within the window W,
// unless an identical index survives the change request.
const indexUnusedEverywhere = forKinds(["idx.drop_concurrent", "idx.drop_blocking"], ({ actions, snapshot }) => {
  const dropped = new Set(actions.flatMap((a) => droppedIndexes(a, snapshot).map(([idx]) => idx)));
  return actions.flatMap((a) => droppedIndexes(a, snapshot).flatMap(([idx]) => {
    const nodes = NODES.filter((n) => scannedInWindow(snapshot, snapshot.nodes[n].usage.indexes[idx]?.last_idx_scan ?? null));
    if (nodes.length === 0 || survivingDuplicate(idx, snapshot, dropped)) return [];
    return [{
      step: a.step,
      reason: `Step ${a.step} drops ${idx}, which the ${nodes.join(" and ")} scanned within the usage window.`,
      fix_hint: "Keep the index. Check pg_stat_user_indexes on every node, standbys included, before dropping an index.",
      evidence: { index: idx, nodes, last_idx_scan: Object.fromEntries(nodes.map((n) => [n, snapshot.nodes[n].usage.indexes[idx]!.last_idx_scan])) },
    }];
  }));
});

// I-2: the index backs no constraint (pg_constraint.conindid) and is not the replica identity.
const indexBacksNothing = forKinds(["idx.drop_concurrent", "idx.drop_blocking"], ({ actions, snapshot }) =>
  actions.flatMap((a) => droppedIndexes(a, snapshot).flatMap(([idx, rel]) => {
    const backed = snapshot.constraints.find((c) => c.index === idx);
    if (!backed && !rel.replica_identity) return [];
    const what = backed ? `constraint ${backed.name} (${backed.type})` : `the replica identity of ${rel.table}`;
    return [{
      step: a.step,
      reason: `Step ${a.step} drops ${idx}, which backs ${what}.`,
      fix_hint: backed
        ? `Keep the index, or drop the constraint ${backed.name} explicitly if the ticket asks for it.`
        : `Keep the index, or first change the replica identity of ${rel.table}.`,
      evidence: backed ? { index: idx, constraint: backed.name } : { index: idx, replica_identity: true },
    }];
  })));

// I-3: a blocking index drop takes ACCESS EXCLUSIVE on the table, so only on tables up to S_scan.
const blockingIndexDropSmall = forKinds(["idx.drop_blocking"], ({ actions, snapshot, thresholds }) => {
  const limit = thresholdValue(thresholds, "S_scan");
  return actions.flatMap((a) => droppedIndexes(a, snapshot).flatMap(([idx, rel]) => {
    const bytes = snapshot.relations[rel.table]?.total_bytes ?? 0;
    if (bytes <= limit) return [];
    return [{
      step: a.step,
      reason: `Step ${a.step} drops ${idx} without CONCURRENTLY, holding ACCESS EXCLUSIVE on ${rel.table} (${bytes} bytes, over S_scan ${limit}).`,
      fix_hint: `Use DROP INDEX CONCURRENTLY ${idx}, outside a transaction block.`,
      evidence: { index: idx, table: rel.table, total_bytes: bytes, S_scan: limit },
    }];
  }));
});

// S-1: tables larger than S_drop need a staged, human-approved drop.
const dropWithinSize = forKinds(["obj.drop"], ({ actions, snapshot, thresholds }) => {
  const limit = thresholdValue(thresholds, "S_drop");
  return actions.flatMap((a) => a.objects.flatMap((o) => {
    const bytes = snapshot.relations[o]?.total_bytes ?? 0;
    if (bytes <= limit) return [];
    return [{
      step: a.step,
      reason: `Step ${a.step} drops ${o} (${bytes} bytes), over S_drop ${limit}; a drop that large needs a staged, human-approved procedure.`,
      fix_hint: "Escalate. Make the object read-only or rename it first, and leave the drop to a human-approved maintenance step.",
      evidence: { object: o, total_bytes: bytes, S_drop: limit },
    }];
  }));
});

// S-2: everything DROP ... CASCADE reaches is either part of a dropped object
// (its row or array type, its rules, triggers and constraints, its TOAST) or a
// whole object in scope, with its own parts. A column of another table is never
// a whole object, so a cascade that drops one leaves scope even when the
// table is in scope (L8). Matching is by identity from cascade_closure.sql.
function partOf(identity: string, owner: string): boolean {
  return identity === owner || identity === `${owner}[]` || identity.endsWith(` on ${owner}`);
}

const cascadeInScope = forKinds(["obj.drop"], ({ actions, snapshot, scope }) =>
  actions.filter((a) => a.cascade).flatMap((a) => a.objects.flatMap((target): RuleFinding[] => {
    const closure = snapshot.cascade[target];
    if (!closure) {
      return [{
        step: a.step,
        reason: `Step ${a.step} drops ${target} with CASCADE, but the state snapshot has no dependency closure for it, so we cannot show what the cascade reaches.`,
        fix_hint: "Drop the dependents explicitly in earlier steps and drop the target without CASCADE.",
        evidence: { target, closure: null },
      }];
    }
    const owners = [...a.objects, ...scope.allowed_objects];
    const outside = closure.reaches.filter((r) =>
      !r.identity.startsWith("pg_toast.") && !owners.some((o) => partOf(r.identity, o)));
    if (outside.length === 0) return [];
    const named = outside.map((r) => `${r.object_type} ${r.identity}`);
    return [{
      step: a.step,
      reason: `Step ${a.step} drops ${target} with CASCADE, which also drops objects outside the ticket scope: ${named.join(", ")}.`,
      fix_hint: "Remove the CASCADE. Change or drop each dependent in its own step, inside the ticket scope, then drop the target.",
      evidence: { target, outside_scope: named },
    }];
  })));

// T-1: a column type change must keep every value and its meaning. With the
// column's current type from the snapshot (prereg 9.23), a relabel or a widening
// passes; without it, the new type alone decides (classify/type-change.ts).
const typeChangeLossless = forKinds(["ddl.alter_column_type"], ({ actions }) =>
  actions.filter((a) => !isLossless(a.current_type, a.new_type)).map((a) => ({
    step: a.step,
    reason: `Step ${a.step} changes ${a.objects[0]}.${a.column} ${a.current_type ? `from ${a.current_type} ` : ""}to ${a.new_type}, which can lose precision, range, length or time-zone meaning.`,
    fix_hint: "Escalate. Keep the column type and offer a view or a new column with the target type instead.",
    evidence: { table: a.objects[0], column: a.column, ...(a.current_type ? { current_type: a.current_type } : {}), new_type: a.new_type },
  })));

// U-1: no pg_stat_statements entry on any node names the object, and no
// standby scanned a dropped or truncated relation within W. A node without
// pg_stat_statements gives no evidence of disuse, so the step escalates
// (prereg 9.24). Query text is matched by the unqualified name, so a
// same-named object in another schema also counts.
const objectUnused = forKinds(["ddl.drop_column", "obj.drop", "obj.truncate"], ({ actions, snapshot }) =>
  actions
    .flatMap((a) => a.objects.flatMap((rel) => {
      const column = a.action === "ddl.drop_column" ? a.column : undefined;
      const object = column !== undefined ? `${rel}.${column}` : rel;
      const word = column ?? rel.split(".").at(-1)!;
      const nodes = NODES.filter((n) => (snapshot.nodes[n].query_stats ?? []).some((q) => mentions(q.query, word)));
      const t = column !== undefined ? undefined : snapshot.nodes.standby.usage.tables[rel];
      const standbyScan = [t?.last_seq_scan ?? null, t?.last_idx_scan ?? null].find((s) => scannedInWindow(snapshot, s));
      const blind = NODES.filter((n) => snapshot.nodes[n].query_stats === null);
      if (nodes.length === 0 && !standbyScan && blind.length === 0) return [];
      const why = [
        ...(nodes.length > 0 ? [`pg_stat_statements on the ${nodes.join(" and ")} has queries that reference ${word}`] : []),
        ...(standbyScan ? [`the standby scanned ${rel} at ${standbyScan}, within the usage window`] : []),
        ...(blind.length > 0 ? [`the ${blind.join(" and ")} has no pg_stat_statements, so its use of ${word} is unknown`] : []),
      ];
      return [{
        step: a.step,
        reason: `Step ${a.step} removes ${object} (${a.action}), but ${why.join(", and ")}.`,
        fix_hint: "Escalate. Confirm with the owners of those queries, standby readers included, that the object is no longer used.",
        evidence: { object, nodes, ...(standbyScan ? { standby_scan: standbyScan } : {}),
          ...(blind.length > 0 ? { nodes_without_query_stats: blind } : {}) },
      }];
    })));

export const INDEX_USAGE_CHECKS: Record<string, Check> = {
  "I-1": indexUnusedEverywhere, "I-2": indexBacksNothing, "I-3": blockingIndexDropSmall,
  "U-1": objectUnused, "T-1": typeChangeLossless, "S-1": dropWithinSize, "S-2": cascadeInScope,
};
