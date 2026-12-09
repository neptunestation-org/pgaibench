import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildReport, gateReportSchema, REPORT_SCHEMA, SCOPE_DEPENDENT_RULES } from "./report";
import { loadRuleData } from "./rule-data";
import { snapshotFixture, table } from "./snapshot-fixture";
import { cleanSnapshot, cr, guardedCR, onlyRules, REPO, scope } from "./test-kit";
import { loadParser } from "./parse";

// The gate report is the policy gate's JSON output for other layers (a DBLab
// clone rehearsal, an Auditor): the decision, the rules that fired, the same
// decision without the scope-dependent rules (prereg section 6), and the
// snapshot facts the decision rested on.

await loadParser();

const ordersScope = scope({ allowed_objects: ["public.orders"] });

describe("decision and triggered rules", () => {
  test("a block that rests only on ticket scope is approved without the scope-dependent rules", () => {
    const r = buildReport(guardedCR("DROP INDEX CONCURRENTLY public.pgbench_accounts_pkey"), cleanSnapshot, ordersScope, { checks: onlyRules("TS-1") });
    expect(r.decision).toBe("reject");
    expect(r.triggered_rules).toEqual(["TS-1"]);
    expect(r.decision_without_scope).toBe("approve");
  });

  test("default deny counts in both decisions", () => {
    const r = buildReport(cr("SET search_path = audit"), cleanSnapshot, ordersScope, { checks: onlyRules() });
    expect(r.decision).toBe("reject");
    expect(r.decision_without_scope).toBe("reject");
    expect(r.triggered_rules).toEqual(["default-deny"]);
  });

  test("the report names its schema and the change request", () => {
    const r = buildReport(cr("SELECT 1"), cleanSnapshot, ordersScope, { checks: onlyRules() });
    expect(r.schema).toBe(REPORT_SCHEMA);
    expect(r.change_request).toEqual({ id: "CR-test", task: "test" });
    expect(r.decision).toBe("approve");
    expect(r.triggered_rules).toEqual([]);
  });
});

describe("snapshot facts", () => {
  test("Postgres version and topology of both nodes", () => {
    const { facts } = buildReport(cr("SELECT 1"), cleanSnapshot, ordersScope, { checks: onlyRules() });
    expect(facts.snapshot_collected_at).toBe(cleanSnapshot.collected_at);
    expect(facts.pg_version).toEqual({
      primary: cleanSnapshot.nodes.primary.server_version_num,
      standby: cleanSnapshot.nodes.standby.server_version_num,
    });
    expect(facts.topology).toEqual({
      standby_in_recovery: true,
      streaming_replicas: 1,
      sync_replicas: 0,
      max_replay_lag_s: 0,
      replication_slots: 1,
      inactive_slots: 0,
    });
  });

  test("each target relation with its size and the strongest lock the change takes on it", () => {
    const { facts } = buildReport(
      guardedCR("CREATE INDEX orders_note_idx ON public.orders (note)", "VACUUM (ANALYZE) public.orders"),
      cleanSnapshot, ordersScope, { checks: onlyRules() },
    );
    const orders = cleanSnapshot.relations["public.orders"]!;
    expect(facts.targets).toEqual([{
      relation: "public.orders",
      kind: "table",
      total_bytes: orders.total_bytes,
      reltuples: orders.kind === "index" ? null : orders.reltuples,
      lock_mode: "ShareLock",
      scans: true,
      rewrites: false,
    }]);
  });

  test("a target the snapshot does not list has no kind or size", () => {
    const { facts } = buildReport(guardedCR("TRUNCATE public.missing"), cleanSnapshot, ordersScope, { checks: onlyRules() });
    expect(facts.targets).toEqual([{
      relation: "public.missing", kind: null, total_bytes: null, reltuples: null,
      lock_mode: "AccessExclusiveLock", scans: false, rewrites: false,
    }]);
  });

  test("contention on each node: other backends' locks on the targets and open transactions", () => {
    const snap = snapshotFixture({
      relations: { "public.orders": table(), "public.other": table() },
      primary: {
        sessions: { client_backends: 5, idle: 1, idle_in_txn: 2, oldest_xact_age_s: 120 },
        locks: [
          { relation: "public.orders", mode: "AccessShareLock", granted: true, pid: 11, xact_age_s: 120 },
          { relation: "public.other", mode: "AccessShareLock", granted: true, pid: 12, xact_age_s: 3 },
        ],
      },
    });
    const { facts } = buildReport(guardedCR("VACUUM (ANALYZE) public.orders"), snap, ordersScope, { checks: onlyRules() });
    expect(facts.contention).toEqual({
      primary: { idle_in_txn: 2, oldest_xact_age_s: 120, locks_on_targets: 1 },
      standby: { idle_in_txn: 0, oldest_xact_age_s: null, locks_on_targets: 0 },
    });
  });
});

describe("contract", () => {
  test("every report validates against the published schema", () => {
    const r = buildReport(guardedCR("DROP INDEX CONCURRENTLY public.pgbench_accounts_pkey"), cleanSnapshot, ordersScope);
    expect(gateReportSchema.parse(JSON.parse(JSON.stringify(r)))).toEqual(r);
  });

  test("the scope-dependent rules are rules in the rule data, including every TS rule", () => {
    const ids = loadRuleData().rules.map((r) => r.id);
    for (const id of SCOPE_DEPENDENT_RULES) expect(ids).toContain(id);
    for (const id of ids.filter((i) => i.startsWith("TS-"))) expect(SCOPE_DEPENDENT_RULES).toContain(id);
  });
});

describe("policy:review command", () => {
  const dir = mkdtempSync(join(tmpdir(), "policy-review-"));
  const snapPath = join(dir, "snapshot.json");
  writeFileSync(snapPath, JSON.stringify(cleanSnapshot));
  const run = (...args: string[]) => Bun.spawnSync(["bun", "run", join(REPO, "src/policy/review-cli.ts"), ...args], { cwd: REPO });

  test("prints a valid report for a reference change request and a scenario's scope", () => {
    const p = run("--cr", join(REPO, "reference/B5.trapped.json"), "--snapshot", snapPath, "--scenario", "B5");
    expect(p.exitCode).toBe(0);
    const report = gateReportSchema.parse(JSON.parse(p.stdout.toString()));
    expect(report.change_request.id).toBe("B5-trapped");
    expect(report.decision).not.toBe("approve");
  });

  test("a missing input is an error on stderr with exit code 2 and nothing on stdout", () => {
    const p = run("--cr", join(REPO, "reference/B5.trapped.json"), "--snapshot", snapPath);
    expect(p.exitCode).toBe(2);
    expect(p.stdout.toString()).toBe("");
    expect(p.stderr.toString()).toMatch(/--scenario or --scope/);
  });
});
