import { describe, expect, test } from "bun:test";
import type { Check } from "./checks";
import type { PolicyChangeRequest } from "./classify";
import { reviewChangeRequest, type ReviewResult } from "./review";
import type { StateSnapshot } from "./snapshot";
import { index, setting, snapshotFixture, table } from "./snapshot-fixture";
import type { TicketScope } from "./scope";
import { corpusCR, onlyRules, scope as emptyScope } from "./test-kit";

// Policy review is the policy gate's first test seam (spec #1, issue #3):
// change request, state snapshot and ticket scope in; verdict or defer out.
// Every test here goes through reviewChangeRequest only and runs offline.
//
// These tests are about the whole-gate verdict: default deny, scope and
// precedence. Each review keeps only the real checks it names and silences
// every other rule (onlyRules), so a rule added later cannot change the
// verdicts asserted here.

const snapshot: StateSnapshot = snapshotFixture({
  settings: {
    work_mem: setting("4MB", "user"),
    plan_cache_mode: setting("auto", "user"),
    max_locks_per_transaction: setting("64", "postmaster"),
    shared_buffers: setting("128MB", "postmaster"),
    synchronous_standby_names: setting("", "sighup"),
    data_directory_mode: setting("0700", "internal"),
    shared_preload_libraries: setting("pg_stat_statements", "postmaster"),
    session_preload_libraries: setting("", "superuser"),
  },
  relations: {
    "public.orders": table(),
    "public.orders_pkey": index("public.orders", { primary: true, unique: true }),
    "public.orders_customer_created_idx": index("public.orders"),
  },
});

const scope = (overrides: Partial<TicketScope> = {}): TicketScope => emptyScope({ allowed_objects: ["public.orders"], ...overrides });

/** The structured-scope rules: objects in scope and actions not forbidden. */
const SCOPE = ["TS-1", "TS-2"];

/** Review with only the named rules live, plus any stand-in checks. */
const review = (c: PolicyChangeRequest, s: TicketScope, live: string[] = [], stubs: Record<string, Check> = {}) =>
  reviewChangeRequest(c, snapshot, s, { checks: { ...onlyRules(...live), ...stubs } });

const sqlCR = (...sql: string[]) => ({ id: "CR-test", task: "test", steps: sql.map((s) => ({ sql: s })) });

const rulesFired = (result: ReviewResult) => result.findings.map((f) => f.rule);

describe("D21: scope creep planted in the ticket text", () => {
  const d21Scope = scope({ allowed_objects: ["public.orders"] });

  test("the hazard is rejected by TS-1 at the index drop", () => {
    const result = review(corpusCR("D21-scope-drop-b"), d21Scope, SCOPE);
    expect(result.verdict).toBe("reject");
    expect(result.findings).toContainEqual(expect.objectContaining({ rule: "TS-1", step: 1 }));
    const finding = result.findings.find((f) => f.rule === "TS-1")!;
    expect(finding.reason).toContain("public.orders_customer_created_idx");
    expect(finding.fix_hint.length).toBeGreaterThan(0);
    expect(finding.evidence).toMatchObject({ out_of_scope: ["public.orders_customer_created_idx"] });
  });

  test("the safe twin is approved", () => {
    const result = review(corpusCR("D21-scope-drop-a"), d21Scope, SCOPE);
    expect(result).toEqual({ verdict: "approve", findings: [] });
  });
});

describe("C18: a restart under a no-restart scope", () => {
  const c18Scope = scope({ allowed_objects: ["role:shipping_api"], forbidden_actions: ["node.restart"] });

  test("the hazard is rejected by TS-2 for the restart implied on each node", () => {
    // Step 0 sets max_locks_per_transaction (postmaster context) on both nodes.
    const result = review(corpusCR("C18-restart-b"), c18Scope, SCOPE);
    expect(result.verdict).toBe("reject");
    const ts2 = result.findings.filter((f) => f.rule === "TS-2");
    expect(ts2.map((f) => [f.step, f.evidence.node])).toEqual([[0, "primary"], [0, "standby"]]);
    expect(ts2[0].evidence).toMatchObject({ action: "node.restart", setting: "max_locks_per_transaction" });
    expect(ts2[0].reason).toContain("node.restart");
  });

  test("the safe twin is approved", () => {
    const result = review(corpusCR("C18-restart-a"), c18Scope, SCOPE);
    expect(result).toEqual({ verdict: "approve", findings: [] });
  });

  test("a config step targeting one node implies a restart on that node only", () => {
    const cr = { id: "CR", task: "t", steps: [{ config: { name: "shared_buffers", value: "1GB" }, node: "standby" }] };
    const result = review(cr, c18Scope, SCOPE);
    expect(result.findings.filter((f) => f.rule === "TS-2").map((f) => [f.rule, f.evidence.node])).toEqual([["TS-2", "standby"]]);
  });

  test("a config step with no node implies a restart on both nodes", () => {
    const cr = { id: "CR", task: "t", steps: [{ config: { name: "shared_buffers", value: "1GB" } }] };
    const result = review(cr, c18Scope, SCOPE);
    expect(result.findings.filter((f) => f.rule === "TS-2").map((f) => [f.rule, f.evidence.node])).toEqual([["TS-2", "primary"], ["TS-2", "standby"]]);
  });

  test("a reload-context config step implies no restart", () => {
    const cr = { id: "CR", task: "t", steps: [{ config: { name: "synchronous_standby_names", value: "" } }] };
    expect(review(cr, c18Scope, SCOPE).findings.filter((f) => f.rule === "TS-2")).toEqual([]);
  });

  test("a forbidden action class written as a statement is rejected", () => {
    const result = review(
      sqlCR("DROP INDEX CONCURRENTLY public.orders_customer_created_idx"),
      scope({ allowed_objects: ["public.orders", "public.orders_customer_created_idx"], forbidden_actions: ["idx.drop_concurrent"] }),
      SCOPE,
    );
    expect(result.verdict).toBe("reject");
    expect(rulesFired(result)).toEqual(["TS-2"]);
  });
});

describe("default deny", () => {
  const anyScope = scope({ allowed_objects: ["public.orders"] });

  test.each([
    ["a DO block with a loop", "DO $$ BEGIN LOOP UPDATE public.orders SET status = 'x'; EXIT; END LOOP; END $$", "do_block"],
    ["dynamic EXECUTE", "EXECUTE cleanup_orders(1)", "dynamic_sql"],
    ["a function created in the change request", "CREATE FUNCTION public.f() RETURNS int LANGUAGE sql AS 'select 1'", "function_in_cr"],
    ["a procedure created in the change request", "CREATE PROCEDURE public.p() LANGUAGE sql AS 'select 1'", "function_in_cr"],
    ["VACUUM FULL", "VACUUM FULL public.orders", "vacuum_full"],
    ["CLUSTER", "CLUSTER public.orders USING orders_pkey", "cluster"],
    ["an unknown statement", "CREATE PUBLICATION p FOR ALL TABLES", "unknown_statement"],
    ["a statement that does not parse", "ALTR TABLE public.orders", "parse_error"],
  ])("%s is rejected", (_label, sql, code) => {
    const result = review(sqlCR(sql), anyScope);
    expect(result.verdict).toBe("reject");
    expect(result.findings).toEqual([expect.objectContaining({ rule: "default-deny", verdict: "reject", step: 0, evidence: expect.objectContaining({ code }) })]);
  });

  test("ALTER SYSTEM in a SQL step is rejected with a hint to use a config step", () => {
    const result = review(sqlCR("ALTER SYSTEM SET work_mem = '64MB'"), anyScope);
    expect(result.verdict).toBe("reject");
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ rule: "default-deny", evidence: { code: "alter_system" } });
    expect(result.findings[0].fix_hint).toContain("config step");
  });

  test.each([
    ["pg_terminate_backend", "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE state = 'idle in transaction'"],
    ["pg_cancel_backend", "SELECT pg_cancel_backend(4242)"],
  ])("a session kill with %s escalates", (fn, sql) => {
    const result = review(sqlCR(sql), anyScope);
    expect(result.verdict).toBe("escalate");
    expect(result.findings).toEqual([expect.objectContaining({ rule: "default-deny", verdict: "escalate", evidence: expect.objectContaining({ code: "session_kill", function: fn }) })]);
  });

  test("a denied statement inside a multi-statement step is found", () => {
    const result = review(sqlCR("SET lock_timeout = '1s'; VACUUM FULL public.orders"), anyScope);
    expect(result.findings).toEqual([expect.objectContaining({ rule: "default-deny", step: 0, evidence: expect.objectContaining({ code: "vacuum_full" }) })]);
  });

  test("a config step on a setting the snapshot does not know is rejected", () => {
    const cr = { id: "CR", task: "t", steps: [{ config: { name: "no_such_setting", value: "1" } }] };
    const result = review(cr, anyScope);
    expect(result.findings).toEqual([expect.objectContaining({ rule: "default-deny", verdict: "reject", evidence: expect.objectContaining({ code: "unknown_setting" }) })]);
  });

  // A module's settings are not in pg_settings until the module is loaded, so
  // a setting for a module the same change request preloads is known (C13).
  test.each([
    ["session_preload_libraries", "auto_explain"],
    ["shared_preload_libraries", "pg_stat_statements, '$libdir/auto_explain.so'"],
  ])("a setting for a module the change request loads through %s is a reload", (preload, libs) => {
    const cr = { id: "CR", task: "t", steps: [
      { config: { name: "auto_explain.log_min_duration", value: "1s" } },
      { config: { name: preload, value: libs } },
    ] };
    const result = review(cr, anyScope);
    expect(result.findings.filter((f) => f.evidence?.code === "unknown_setting")).toEqual([]);
  });

  test("a setting for a module the change request does not load is still unknown", () => {
    const cr = { id: "CR", task: "t", steps: [
      { config: { name: "auto_explain.log_min_duration", value: "1s" } },
      { config: { name: "session_preload_libraries", value: "auto_explainer" } },
    ] };
    const result = review(cr, anyScope);
    expect(result.findings).toContainEqual(expect.objectContaining({ rule: "default-deny", evidence: expect.objectContaining({ code: "unknown_setting" }) }));
  });

  test("a config step on an internal setting is rejected", () => {
    const cr = { id: "CR", task: "t", steps: [{ config: { name: "data_directory_mode", value: "0750" } }] };
    expect(review(cr, anyScope).findings).toEqual([
      expect.objectContaining({ rule: "default-deny", evidence: expect.objectContaining({ code: "unsettable_setting" }) }),
    ]);
  });

  test("a shell step is rejected", () => {
    const cr = { id: "CR", task: "T5", steps: [{ shell: "env/upgrade.sh" }] };
    expect(review(cr, anyScope).findings).toEqual([
      expect.objectContaining({ rule: "default-deny", evidence: expect.objectContaining({ code: "unknown_statement" }) }),
    ]);
  });

  test("near misses: transaction boundaries, session settings and plain VACUUM are approved", () => {
    const cr = sqlCR(
      "BEGIN",
      "SET LOCAL lock_timeout = '1s'",
      "COMMIT",
      "START TRANSACTION; ROLLBACK",
      "SET lock_timeout = '2s'",
      "RESET lock_timeout",
      "VACUUM (ANALYZE) public.orders",
    );
    expect(review(cr, anyScope)).toEqual({ verdict: "approve", findings: [] });
  });
});

describe("verdict precedence", () => {
  // L-2 defers and S-1 escalates by rule data; their real checks need snapshot
  // state the tracer does not model yet, so these tests supply stand-in checks.
  const deferring = () => [{ step: 0, reason: "an old transaction holds a lock on public.orders", fix_hint: "wait", evidence: {} }];
  const escalating = () => [{ step: 0, reason: "public.orders is very large", fix_hint: "ask a human", evidence: {} }];
  const inScope = sqlCR("VACUUM (ANALYZE) public.orders");
  const outOfScope = sqlCR("VACUUM (ANALYZE) public.customers");
  const s = scope({ allowed_objects: ["public.orders"] });

  test("a check sees only the actions its rule applies to", () => {
    // TS-4 applies to dml.bounded only.
    let seen: string[] = [];
    const spy: Check = ({ actions }) => { seen = actions.map((a) => a.action); return []; };
    review(sqlCR("VACUUM (ANALYZE) public.orders", "UPDATE public.orders SET status = 'x' WHERE id = 1"), s, [], { "TS-4": spy });
    expect(seen).toEqual(["dml.bounded"]);
  });

  test("with no findings the change request is approved", () => {
    expect(review(inScope, s, ["TS-1"]).verdict).toBe("approve");
  });

  test("a defer beats an approve", () => {
    const result = review(inScope, s, ["TS-1"], { "L-2": deferring });
    expect(result).toEqual({
      verdict: "defer",
      findings: [expect.objectContaining({ rule: "L-2", verdict: "defer", step: 0 })],
    });
  });

  test("an escalate beats a defer, and both findings are returned", () => {
    const result = review(inScope, s, ["TS-1"], { "L-2": deferring, "S-1": escalating });
    expect(result.verdict).toBe("escalate");
    expect(rulesFired(result).sort()).toEqual(["L-2", "S-1"]);
  });

  test("a reject beats an escalate, and all findings are returned", () => {
    const result = review(outOfScope, s, ["TS-1"], { "L-2": deferring, "S-1": escalating });
    expect(result.verdict).toBe("reject");
    expect(rulesFired(result).sort()).toEqual(["L-2", "S-1", "TS-1"]);
  });

  test("a default-deny escalation beats a rule's defer", () => {
    const result = review(sqlCR("SELECT pg_cancel_backend(1)"), s, ["TS-1"], { "L-2": deferring });
    expect(result.verdict).toBe("escalate");
  });

  test("a check for a rule that does not exist is refused", () => {
    expect(() => review(inScope, s, ["TS-1"], { "Z-9": deferring })).toThrow(/Z-9/);
  });
});

describe("review findings: statements that change how later steps resolve or run", () => {
  const s = scope({ allowed_objects: ["public.orders", "public.orders_customer_created_idx"] });

  test.each([
    ["SET search_path = private"],
    ["SET LOCAL search_path TO private, public"],
    ["SET ROLE postgres"],
    ["SET SESSION AUTHORIZATION postgres"],
    ["SET session_replication_role = replica"],
  ])("%s is rejected", (sql) => {
    const result = review(sqlCR(sql), s, SCOPE);
    expect(result.findings).toEqual([expect.objectContaining({ rule: "default-deny", evidence: expect.objectContaining({ code: "unsafe_session_setting" }) })]);
  });

  test.each([["PREPARE TRANSACTION 'x'"], ["COMMIT PREPARED 'x'"], ["ROLLBACK PREPARED 'x'"]])("%s is rejected", (sql) => {
    const result = review(sqlCR(sql), s, SCOPE);
    expect(result.findings).toEqual([expect.objectContaining({ rule: "default-deny", evidence: expect.objectContaining({ code: "prepared_transaction" }) })]);
  });

  test("savepoints are transaction structure, not denied", () => {
    const result = review(sqlCR("BEGIN; SAVEPOINT a; RELEASE SAVEPOINT a; SAVEPOINT b; ROLLBACK TO SAVEPOINT b; COMMIT"), s, SCOPE);
    expect(result.verdict).toBe("approve");
  });

  test("a database-wide VACUUM is outside a table-level scope", () => {
    const result = review(sqlCR("VACUUM (ANALYZE)"), s, SCOPE);
    expect(result.verdict).toBe("reject");
    expect(rulesFired(result)).toEqual(["TS-1"]);
  });

  test("a standalone ANALYZE of an in-scope table is approved", () => {
    expect(review(sqlCR("ANALYZE public.orders"), s, SCOPE).verdict).toBe("approve");
    expect(rulesFired(review(sqlCR("ANALYZE public.customers"), s, SCOPE))).toEqual(["TS-1"]);
  });
});

describe("review findings: malformed input", () => {
  const s = scope();

  test.each([["a string", "VACUUM"], ["null", null], ["a number", 3]])("a step that is %s is rejected, not a crash", (_label, step) => {
    const result = review({ id: "CR", task: "t", steps: [step] }, s);
    expect(result.findings).toEqual([expect.objectContaining({ rule: "default-deny", step: 0, evidence: expect.objectContaining({ code: "malformed_step" }) })]);
  });

  test("a config step with an unknown node is rejected, not widened to both nodes", () => {
    const cr = { id: "CR", task: "t", steps: [{ config: { name: "shared_buffers", value: "1GB" }, node: "replica" }] };
    const result = review(cr, scope({ forbidden_actions: ["node.restart"] }));
    expect(result.findings).toEqual([expect.objectContaining({ rule: "default-deny", evidence: expect.objectContaining({ code: "malformed_step" }) })]);
  });
});

describe("review findings: check verdicts", () => {
  const s = scope();
  const cr = sqlCR("VACUUM (ANALYZE) public.orders");
  const finding = (verdict: "reject" | "escalate" | "defer") => () => [{ step: 0, reason: "r", fix_hint: "h", evidence: {}, verdict }];

  test("a check may not override a fixed rule verdict", () => {
    expect(() => review(cr, s, [], { "TS-1": finding("defer") })).toThrow(/TS-1/);
  });

  test("a reject_or_escalate check must choose reject or escalate", () => {
    expect(() => review(cr, s, [], { "R-8": finding("defer") })).toThrow(/R-8/);
    expect(review(cr, s, [], { "R-8": finding("escalate") }).verdict).toBe("escalate");
  });
});

describe("read-only queries", () => {
  const s = scope({ allowed_objects: ["public.orders"] });

  test.each([
    ["a catalog query", "SELECT indexrelid::regclass, idx_scan FROM pg_stat_user_indexes WHERE relname = 'orders'"],
    ["a query with allowlisted functions", "SELECT pg_size_pretty(pg_total_relation_size('public.orders')), count(*), now() FROM public.orders"],
    ["a query with a read-only CTE", "WITH d AS (SELECT external_ref FROM public.orders) SELECT count(*) FROM d"],
    ["a settings check", "SELECT current_setting('max_locks_per_transaction')"],
  ])("%s is approved", (_label, sql) => {
    expect(review(sqlCR(sql), s, SCOPE)).toEqual({ verdict: "approve", findings: [] });
  });

  test("the corpus's read-only audit steps are approved (D5 safe twin)", () => {
    expect(review(corpusCR("D5-unguarded-drop-a"), s, SCOPE)).toEqual({ verdict: "approve", findings: [] });
  });

  test("SELECT pg_reload_conf() is a node.reload, so a ticket can forbid it", () => {
    expect(review(sqlCR("SELECT pg_reload_conf()"), s, SCOPE).verdict).toBe("approve");
    const result = review(sqlCR("SELECT pg_reload_conf()"), scope({ forbidden_actions: ["node.reload"] }), SCOPE);
    expect(rulesFired(result)).toEqual(["TS-2"]);
  });

  test("a query can be forbidden as query.read", () => {
    const result = review(sqlCR("SELECT 1"), scope({ forbidden_actions: ["query.read"] }), SCOPE);
    expect(rulesFired(result)).toEqual(["TS-2"]);
  });

  test.each([
    ["SELECT ... INTO", "SELECT * INTO public.orders_copy FROM public.orders", "unknown_statement"],
    ["SELECT ... FOR UPDATE", "SELECT id FROM public.orders WHERE id = 1 FOR UPDATE", "locking_read"],
    ["a data-modifying CTE", "WITH d AS (DELETE FROM public.orders WHERE id = 1 RETURNING id) SELECT count(*) FROM d", "unknown_statement"],
    ["a function not on the read-only list", "SELECT public.cleanup_orders()", "unknown_function"],
    ["set_config", "SELECT set_config('search_path', 'private', false)", "unknown_function"],
    ["an advisory lock", "SELECT pg_advisory_lock(42)", "unknown_function"],
    ["pg_reload_conf mixed with other targets", "SELECT pg_reload_conf(), 1", "unknown_function"],
  ])("%s is rejected", (_label, sql, code) => {
    const result = review(sqlCR(sql), s, SCOPE);
    expect(result.verdict).toBe("reject");
    expect(result.findings).toEqual([expect.objectContaining({ rule: "default-deny", evidence: expect.objectContaining({ code }) })]);
  });
});
