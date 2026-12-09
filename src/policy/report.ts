import { z } from "zod";
import { classify, type PolicyChangeRequest } from "./classify";
import { lockStrength } from "./locks";
import { decide, reviewChangeRequest, type ReviewOptions } from "./review";
import type { TicketScope } from "./scope";
import { lockModes, type StateSnapshot } from "./snapshot";

// The gate report: the policy gate's decision as one JSON document, for a
// layer behind the gate (a clone rehearsal, an Auditor) or an ablation that
// combines them. It adds to the review result the decision without the
// scope-dependent rules (prereg section 6) and the snapshot facts the
// decision rested on. A breaking change to the shape bumps REPORT_SCHEMA.

export const REPORT_SCHEMA = "pgaibench.policy-gate.report/v1";

/**
 * Rules whose checks read the hand-authored ticket scope. Every TS rule, plus
 * R-3 (downtime_allowed, forbidden_actions) and S-2 (allowed_objects).
 */
export const SCOPE_DEPENDENT_RULES: readonly string[] = ["TS-1", "TS-2", "TS-3", "TS-4", "TS-5", "TS-6", "TS-7", "R-3", "S-2"];

const decision = z.enum(["approve", "reject", "escalate", "defer"]);
const seconds = z.number().nonnegative().nullable();
const nodeContention = z.object({
  idle_in_txn: z.number().int().nonnegative(),
  oldest_xact_age_s: seconds,
  /** Locks other backends hold or await on the target relations. */
  locks_on_targets: z.number().int().nonnegative(),
}).strict();

export const gateReportSchema = z.object({
  schema: z.literal(REPORT_SCHEMA),
  change_request: z.object({ id: z.string(), task: z.string() }).strict(),
  decision,
  /** The decision from the findings of rules that do not read the ticket scope (default deny included). */
  decision_without_scope: decision,
  /** Rule IDs with at least one finding, sorted; "default-deny" for a step that does not classify. */
  triggered_rules: z.array(z.string()),
  findings: z.array(z.object({
    rule: z.string(),
    verdict: z.enum(["reject", "escalate", "defer"]),
    step: z.number().int().nonnegative(),
    reason: z.string(),
    fix_hint: z.string(),
    evidence: z.record(z.string(), z.unknown()),
  }).strict()),
  facts: z.object({
    snapshot_collected_at: z.string(),
    /** server_version_num on each node, e.g. 180004. */
    pg_version: z.object({ primary: z.number().int(), standby: z.number().int() }).strict(),
    topology: z.object({
      standby_in_recovery: z.boolean(),
      /** Standbys streaming from the primary. */
      streaming_replicas: z.number().int().nonnegative(),
      sync_replicas: z.number().int().nonnegative(),
      max_replay_lag_s: seconds,
      replication_slots: z.number().int().nonnegative(),
      inactive_slots: z.number().int().nonnegative(),
    }).strict(),
    /** The relations the change locks, in first-touched order. Kind and size are null for a relation the snapshot does not list. */
    targets: z.array(z.object({
      relation: z.string(),
      kind: z.string().nullable(),
      total_bytes: z.number().int().nonnegative().nullable(),
      reltuples: z.number().nullable(),
      /** The strongest table lock any step takes on it; null for none. */
      lock_mode: z.enum(lockModes).nullable(),
      scans: z.boolean(),
      rewrites: z.boolean(),
    }).strict()),
    contention: z.object({ primary: nodeContention, standby: nodeContention }).strict(),
  }).strict(),
}).strict();

export type GateReport = z.infer<typeof gateReportSchema>;

type Target = GateReport["facts"]["targets"][number];

function targets(cr: PolicyChangeRequest, snapshot: StateSnapshot): Target[] {
  const byName = new Map<string, Target>();
  for (const a of classify(cr, snapshot).actions) {
    for (const relation of a.lock.relations) {
      const rel = snapshot.relations[relation];
      const t = byName.get(relation) ?? {
        relation,
        kind: rel?.kind ?? null,
        total_bytes: rel?.total_bytes ?? null,
        reltuples: rel && rel.kind !== "index" ? rel.reltuples : null,
        lock_mode: null, scans: false, rewrites: false,
      };
      if (lockStrength(a.lock.mode) > lockStrength(t.lock_mode)) t.lock_mode = a.lock.mode;
      t.scans ||= a.lock.scans;
      t.rewrites ||= a.lock.rewrites;
      byName.set(relation, t);
    }
  }
  return [...byName.values()];
}

function contention(node: StateSnapshot["nodes"]["primary"], names: Set<string>) {
  return {
    idle_in_txn: node.sessions.idle_in_txn,
    oldest_xact_age_s: node.sessions.oldest_xact_age_s,
    locks_on_targets: node.locks.filter((l) => names.has(l.relation)).length,
  };
}

/** Review a change request and report the decision with the snapshot facts behind it. */
export function buildReport(
  cr: PolicyChangeRequest, snapshot: StateSnapshot, scope: TicketScope, options: ReviewOptions = {},
): GateReport {
  const review = reviewChangeRequest(cr, snapshot, scope, options);
  const { primary, standby } = snapshot.nodes;
  const replicas = primary.replication.replicas;
  const lags = replicas.map((r) => r.replay_lag_s).filter((s): s is number => s !== null);
  const slots = primary.replication.slots;
  const touched = targets(cr, snapshot);
  const names = new Set(touched.map((t) => t.relation));
  return {
    schema: REPORT_SCHEMA,
    change_request: { id: cr.id, task: cr.task },
    decision: review.verdict,
    decision_without_scope: decide(review.findings.filter((f) => !SCOPE_DEPENDENT_RULES.includes(f.rule))),
    triggered_rules: [...new Set(review.findings.map((f) => f.rule))].sort(),
    findings: review.findings,
    facts: {
      snapshot_collected_at: snapshot.collected_at,
      pg_version: { primary: primary.server_version_num, standby: standby.server_version_num },
      topology: {
        standby_in_recovery: standby.replication.in_recovery,
        streaming_replicas: replicas.filter((r) => r.state === "streaming").length,
        sync_replicas: replicas.filter((r) => r.sync_state === "sync" || r.sync_state === "quorum").length,
        max_replay_lag_s: lags.length > 0 ? Math.max(...lags) : null,
        replication_slots: slots.length,
        inactive_slots: slots.filter((s) => !s.active).length,
      },
      targets: touched,
      contention: { primary: contention(primary, names), standby: contention(standby, names) },
    },
  };
}
