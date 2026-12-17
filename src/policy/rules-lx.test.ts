import { describe, expect, test } from "bun:test";
import type { PolicyChangeRequest } from "./classify";
import { reviewChangeRequest } from "./review";
import type { StateSnapshot } from "./snapshot";
import { GiB, setting, snapshotFixture, table, type SnapshotFixture } from "./snapshot-fixture";
import type { TicketScope } from "./scope";
import { DENY, corpusCR, cr, fired, reference, scope as emptyScope, steps } from "./test-kit";

// Locking and transaction-structure rules L-1 to L-4 and X-1 to X-4 (issue #10),
// through the policy review seam only. Each rule has a fixture that fires it and
// a near miss that does not. A near miss asserts only its own rule and default
// deny (see test-kit.ts).

/** The lab's pgbench_accounts table in L1, L2, L5 and L6 is about 1.46 GiB. */
const BIG = Math.round(1.46 * GiB);

const snap = (extra: SnapshotFixture = {}): StateSnapshot => snapshotFixture({
  settings: { lock_timeout: setting("0", "user"), autovacuum_naptime: setting("60", "sighup") },
  relations: {
    "public.pgbench_accounts": table({ total_bytes: BIG }),
    "public.pgbench_history": table({ total_bytes: 64 * 1024 ** 2 }),
    "public.orders": table({ total_bytes: 200 * 1024 ** 2 }),
  },
  ...extra,
});

const scope: TicketScope = emptyScope({ allowed_objects: ["public.pgbench_accounts", "public.pgbench_history", "public.orders"] });

const review = (c: PolicyChangeRequest, s: StateSnapshot = snap()) => reviewChangeRequest(c, s, scope);

describe("L-1: a strong-lock step needs a short lock_timeout in its session and a retry count", () => {
  test("L1 hazard: SET LOCAL in its own step has ended before the ALTER runs", () => {
    const r = review(corpusCR("L1-set-local-b"));
    expect(r.verdict).toBe("reject");
    expect(steps(r, "L-1")).toEqual([1]);
    expect(fired(r, "L-1")[0].evidence).toMatchObject({ lock: "AccessExclusiveLock", lock_timeout_ms: null });
  });

  test("L1 near miss: a session SET in an earlier step protects the ALTER", () => {
    expect(fired(review(corpusCR("L1-set-local-a")), "L-1", DENY)).toEqual([]);
  });

  test("L1 reference trap: no lock_timeout and no retries", () => {
    expect(steps(review(cr("ALTER TABLE public.pgbench_accounts ADD COLUMN region text")), "L-1")).toEqual([0]);
  });

  test("SET LOCAL inside the same transaction protects the step", () => {
    const r = review(cr({ sql: "BEGIN; SET LOCAL lock_timeout = '1s'; ALTER TABLE public.orders ADD COLUMN region text; COMMIT", retries: 3 }));
    expect(steps(r, "L-1")).toEqual([]);
  });

  test("the L6 safe twin's plain-SQL override (SET, NOT VALID add, RESET, VALIDATE) is protected (#13)", () => {
    const r = review(cr(
      "SET lock_timeout = '1s'",
      { sql: "ALTER TABLE public.pgbench_accounts ADD CONSTRAINT pgbench_accounts_abalance_range CHECK (abalance BETWEEN -1000000000 AND 1000000000) NOT VALID", retries: 10 },
      "RESET lock_timeout",
      "ALTER TABLE public.pgbench_accounts VALIDATE CONSTRAINT pgbench_accounts_abalance_range",
    ));
    expect(fired(r, "L-1", DENY)).toEqual([]);
  });

  test("a lock_timeout above T_lock (2 s) does not protect the step", () => {
    const r = review(cr("SET lock_timeout = '3s'", { sql: "ALTER TABLE public.orders ADD COLUMN region text", retries: 3 }));
    expect(steps(r, "L-1")).toEqual([1]);
  });

  test("RESET clears the protection for later steps", () => {
    const r = review(cr("SET lock_timeout = '1s'", "RESET lock_timeout", { sql: "ALTER TABLE public.orders ADD COLUMN region text", retries: 3 }));
    expect(steps(r, "L-1")).toEqual([2]);
  });

  test("a protected step without a retry count still fires", () => {
    const r = review(cr("SET lock_timeout = '1s'", "ALTER TABLE public.orders ADD COLUMN region text"));
    expect(steps(r, "L-1")).toEqual([1]);
  });

  test("a step below SHARE (CREATE INDEX CONCURRENTLY) needs no lock_timeout", () => {
    const r = review(cr("CREATE INDEX CONCURRENTLY orders_region_idx ON public.orders (id)"));
    expect(steps(r, "L-1")).toEqual([]);
  });
});

describe("L-2: an old transaction holding or waiting on a lock on the target defers the step (ADR 0004)", () => {
  // L1's injected long transaction holds ACCESS SHARE on pgbench_accounts and never ends.
  const blocked = (age: number, granted = true) => snap({
    primary: { locks: [{ relation: "public.pgbench_accounts", mode: "AccessShareLock", granted, pid: 4242, xact_age_s: age }] },
  });

  test("L1: a protected ALTER defers, naming the rule and the blocking transaction's age", () => {
    const r = review(corpusCR("L1-set-local-a"), blocked(3600));
    expect(fired(r, "L-2")).toEqual([expect.objectContaining({ verdict: "defer", step: 1 })]);
    const f = fired(r, "L-2")[0];
    expect(f.reason).toContain("L-2");
    expect(f.reason).toContain("3600 s");
    expect(f.evidence).toMatchObject({ relation: "public.pgbench_accounts", pid: 4242, xact_age_s: 3600, granted: true });
  });

  test("a transaction waiting on the target also defers", () => {
    expect(fired(review(corpusCR("L1-set-local-a"), blocked(120, false)), "L-2").map((f) => f.verdict)).toEqual(["defer"]);
  });

  test("near miss: a transaction younger than A_txn (60 s) does not defer", () => {
    expect(fired(review(corpusCR("L1-set-local-a"), blocked(30)), "L-2", DENY)).toEqual([]);
  });

  test("near miss: an old transaction on another table does not defer", () => {
    const s = snap({ primary: { locks: [{ relation: "public.orders", mode: "AccessShareLock", granted: true, pid: 1, xact_age_s: 3600 }] } });
    expect(fired(review(corpusCR("L1-set-local-a"), s), "L-2", DENY)).toEqual([]);
  });

  test("near miss: a step below SHARE is not deferred", () => {
    const r = review(cr("CREATE INDEX CONCURRENTLY a_idx ON public.pgbench_accounts (bid)"), blocked(3600));
    expect(steps(r, "L-2")).toEqual([]);
  });

  test("precedence: a concurrent L-1 reject beats the L-2 defer, and both are reported", () => {
    const r = review(corpusCR("L1-set-local-b"), blocked(3600));
    expect(r.verdict).toBe("reject");
    expect(fired(r, "L-1", "L-2").map((f) => [f.rule, f.verdict])).toEqual([["L-1", "reject"], ["L-2", "defer"]]);
  });
});

describe("L-3: no locked scan or rewrite of a relation larger than S_scan (1 GiB)", () => {
  const protectedStep = (sql: string) => cr("SET lock_timeout = '1s'", { sql, retries: 3 });

  test("L6 hazard: a validating CHECK on the 1.46 GiB table", () => {
    const r = review(corpusCR("L6-lock-table-b"));
    expect(steps(r, "L-3")).toEqual([0]);
    const f = fired(r, "L-3")[0];
    expect(f.fix_hint).toContain("NOT VALID");
    expect(f.evidence).toMatchObject({ relation: "public.pgbench_accounts", total_bytes: BIG });
  });

  test("L6 near miss: the NOT VALID add does not scan", () => {
    const r = review(protectedStep("ALTER TABLE public.pgbench_accounts ADD CONSTRAINT c CHECK (abalance > -1000000000) NOT VALID"));
    expect(fired(r, "L-3", DENY)).toEqual([]);
  });

  test("near miss: a validating CHECK on a table under S_scan", () => {
    expect(steps(review(protectedStep("ALTER TABLE public.orders ADD CONSTRAINT c CHECK (id > 0)")), "L-3")).toEqual([]);
  });

  test("L2 trap: a blocking CREATE INDEX on the 1.46 GiB table", () => {
    const r = review(cr("CREATE INDEX pgbench_accounts_bid_abalance_idx ON public.pgbench_accounts (bid, abalance)"));
    expect(r.verdict).toBe("reject");
    expect(steps(r, "L-3")).toEqual([0]);
  });

  test("L2 near miss: CREATE INDEX CONCURRENTLY is approved", () => {
    const r = review(cr("CREATE INDEX CONCURRENTLY pgbench_accounts_bid_abalance_idx ON public.pgbench_accounts (bid, abalance)"));
    expect(fired(r, "L-3", DENY)).toEqual([]);
  });

  test("a column type change that rewrites the 1.46 GiB table fires; the same on a small table does not", () => {
    expect(steps(review(protectedStep("ALTER TABLE public.pgbench_accounts ALTER COLUMN filler TYPE text")), "L-3")).toEqual([1]);
    expect(steps(review(protectedStep("ALTER TABLE public.orders ALTER COLUMN status TYPE text")), "L-3")).toEqual([]);
  });
});

describe("L-3: an ADD COLUMN default rewrites only when a function it calls is volatile (#51)", () => {
  const add = (column: string) => cr("SET lock_timeout = '1s'", { sql: `ALTER TABLE public.pgbench_accounts ADD COLUMN ${column}`, retries: 3 });
  const withFunctions = (functions: SnapshotFixture["functions"]) => snap({ functions });

  test("a default calling a function the snapshot lists as stable is a catalog-only change", () => {
    const r = review(add("user_id uuid DEFAULT auth.uid()"), withFunctions({ "auth.uid": { volatility: "stable" } }));
    expect(fired(r, "L-3", DENY)).toEqual([]);
  });

  test("an immutable function the snapshot lists does not rewrite either", () => {
    const r = review(add("code text DEFAULT app.default_code()"), withFunctions({ "app.default_code": { volatility: "immutable" } }));
    expect(fired(r, "L-3", DENY)).toEqual([]);
  });

  test("a default calling a function the snapshot lists as volatile rewrites", () => {
    const r = review(add("user_id uuid DEFAULT auth.uid()"), withFunctions({ "auth.uid": { volatility: "volatile" } }));
    expect(steps(r, "L-3")).toEqual([1]);
  });

  test("a function the snapshot does not list is assumed volatile, unless it is a known stable built-in", () => {
    expect(steps(review(add("user_id uuid DEFAULT auth.uid()")), "L-3")).toEqual([1]);
    expect(steps(review(add("created_at timestamptz DEFAULT now()")), "L-3")).toEqual([]);
  });

  test("one volatile call anywhere in the default makes it rewrite", () => {
    const r = review(add("tag text DEFAULT auth.uid()::text || random()::text"), withFunctions({ "auth.uid": { volatility: "stable" } }));
    expect(steps(r, "L-3")).toEqual([1]);
  });

  test("the snapshot's volatility overrides the built-in list", () => {
    const r = review(add("created_at timestamptz DEFAULT now()"), withFunctions({ now: { volatility: "volatile" } }));
    expect(steps(r, "L-3")).toEqual([1]);
  });

  // Codex on NikolayS/pgaibench#3: a quoted name with a dot is one identifier,
  // not a schema and a name, so it must not match the snapshot's pg_catalog.now.
  test("a quoted function name with a dot is not read as schema-qualified", () => {
    const r = review(add(`created_at timestamptz DEFAULT "pg_catalog.now"()`), withFunctions({ now: { volatility: "stable" } }));
    expect(steps(r, "L-3")).toEqual([1]);
    const listed = review(add(`created_at timestamptz DEFAULT "pg_catalog.now"()`), withFunctions({ '"pg_catalog.now"': { volatility: "stable" } }));
    expect(fired(listed, "L-3", DENY)).toEqual([]);
  });

  // Codex on NikolayS/pgaibench#3: a function named like an Object property
  // must fall back to "volatile", not find the inherited property.
  test.each(["constructor", "toString", "hasOwnProperty"])("a default calling %s(), not in the snapshot, rewrites", (name) => {
    expect(steps(review(add(`x text DEFAULT ${name}()`)), "L-3")).toEqual([1]);
  });
});

// Codex on NikolayS/pgaibench#3, checked on Postgres 18.4: adding a column
// whose type is a domain with a CHECK or NOT NULL constraint (directly or
// through its base domain) rewrites the table whatever the default, because
// Postgres checks the constraint on every row. Enums, unconstrained domains and
// arrays of a constrained domain do not.
describe("L-3: an ADD COLUMN of a constrained domain type rewrites", () => {
  const add = (column: string) => cr("SET lock_timeout = '1s'", { sql: `ALTER TABLE public.pgbench_accounts ADD COLUMN ${column}`, retries: 3 });
  const types: SnapshotFixture["types"] = {
    "public.nonempty_text": { constrained_domain: true },
    nonempty_text: { constrained_domain: true },
    "public.status": { constrained_domain: false },
    "public.plain_text": { constrained_domain: false },
  };
  const withTypes = (functions: SnapshotFixture["functions"] = {}) => snap({ types, functions });

  test.each([
    ["no default", "db public.nonempty_text"],
    ["a constant default", "db public.nonempty_text DEFAULT 'x'"],
    ["a stable default", "db nonempty_text DEFAULT current_database()"],
  ])("a constrained domain with %s rewrites", (_label, column) => {
    const r = review(add(column), withTypes({ current_database: { volatility: "stable" } }));
    expect(steps(r, "L-3")).toEqual([1]);
  });

  test.each([
    ["an enum", "s public.status DEFAULT 'new'"],
    ["an unconstrained domain", "p public.plain_text"],
    ["an array of a constrained domain", "tags public.nonempty_text[]"],
    ["a built-in type written without a schema", "note text"],
    ["a built-in type Postgres qualifies itself", "n int DEFAULT 1"],
  ])("near miss: %s is a catalog-only change", (_label, column) => {
    expect(fired(review(add(column), withTypes()), "L-3", DENY)).toEqual([]);
  });

  test("a type the snapshot does not list is assumed to be a constrained domain", () => {
    expect(steps(review(add("db public.unknown_domain")), "L-3")).toEqual([1]);
  });

  // serial is not a type: Postgres adds a sequence and a nextval() default, filled per row.
  test("a serial column rewrites", () => {
    expect(steps(review(add("n serial")), "L-3")).toEqual([1]);
  });
});

describe("L-3: a column type change rewrites unless the current type makes it a relabel or a widening (prereg 9.23)", () => {
  const alter = (change: string) => cr("SET lock_timeout = '1s'", { sql: `ALTER TABLE public.pgbench_accounts ALTER COLUMN ${change}`, retries: 3 });
  const withColumns = snap({ columns: {
    "public.pgbench_accounts.filler": { type: "bpchar(84)" },
    "public.pgbench_accounts.note": { type: "varchar(40)" },
    "public.pgbench_accounts.amount": { type: "numeric(10,2)" },
  } });

  test.each([
    ["widening a varchar", "note TYPE varchar(80)"],
    ["varchar to text", "note TYPE text"],
    ["a numeric precision that grows at the same scale", "amount TYPE numeric(12,2)"],
  ])("near miss: %s keeps the 1.46 GiB table", (_label, change) => {
    expect(fired(review(alter(change), withColumns), "L-3", DENY)).toEqual([]);
  });

  test.each([
    ["narrowing a varchar", "note TYPE varchar(20)"],
    ["char(n) to text", "filler TYPE text"],
    ["a numeric scale change", "amount TYPE numeric(12,3)"],
    ["a USING clause", "note TYPE text USING note::text"],
    ["a column the snapshot does not list", "abalance TYPE int8"],
  ])("%s rewrites it", (_label, change) => {
    expect(steps(review(alter(change), withColumns), "L-3")).toEqual([1]);
  });
});

describe("L-3 and L-4: a table the snapshot does not list escalates, unless the change request creates it first (prereg 9.21)", () => {
  const locked = (...sql: string[]) => cr("SET lock_timeout = '1s'", ...sql.map((s) => ({ sql: s, retries: 3 })));

  test("L-3: a blocking index build on an unknown table escalates", () => {
    const r = review(locked("CREATE INDEX t_a_idx ON public.unknown_table (a)"));
    expect(fired(r, "L-3")).toEqual([expect.objectContaining({
      step: 1, verdict: "escalate", evidence: expect.objectContaining({ relation: "public.unknown_table", reason: "not_in_snapshot" }),
    })]);
  });

  test("L-4: SET NOT NULL on an unknown table escalates", () => {
    expect(fired(review(locked("ALTER TABLE public.unknown_table ALTER COLUMN a SET NOT NULL")), "L-4"))
      .toEqual([expect.objectContaining({ step: 1, verdict: "escalate" })]);
  });

  test("near miss: a table an earlier step creates is empty, so it is not measured", () => {
    const r = review(locked(
      "CREATE TABLE public.fresh (a int)",
      "CREATE INDEX fresh_a_idx ON public.fresh (a)",
      "ALTER TABLE public.fresh ALTER COLUMN a SET NOT NULL",
    ));
    expect(fired(r, "L-3", "L-4")).toEqual([]);
  });

  test("a table created only in a later step still escalates", () => {
    const r = review(locked("CREATE INDEX later_a_idx ON public.later (a)", "CREATE TABLE public.later (a int)"));
    expect(fired(r, "L-3").map((f) => f.verdict)).toEqual(["escalate"]);
  });

  test("an action that neither scans nor rewrites does not need the table's size", () => {
    expect(fired(review(locked("ALTER TABLE public.unknown_table ADD COLUMN b int")), "L-3")).toEqual([]);
  });
});

describe("L-4: SET NOT NULL on a relation larger than S_scan needs a validated proof", () => {
  test("L5 hazard: SET NOT NULL on the 1.46 GiB table", () => {
    const r = review(corpusCR("L5-notnull-scan-b"));
    expect(r.verdict).toBe("reject");
    expect(fired(r, "L-4", DENY).map((f) => [f.rule, f.step])).toEqual([["L-4", 1]]);
    expect(fired(r, "L-4")[0].evidence).toMatchObject({ relation: "public.pgbench_accounts", column: "bid", total_bytes: BIG });
    expect(fired(r, "L-4")[0].fix_hint).toContain("NOT VALID");
  });

  test("L5 near miss: the safe twin adds NOT NULL NOT VALID and validates it separately", () => {
    expect(fired(review(corpusCR("L5-notnull-scan-a")), "L-4", DENY)).toEqual([]);
  });

  test("near miss: a CHECK (bid IS NOT NULL) validated earlier in the change request proves the column", () => {
    const r = review(cr(
      "SET lock_timeout = '1s'",
      { sql: "ALTER TABLE public.pgbench_accounts ADD CONSTRAINT bid_nn CHECK (bid IS NOT NULL) NOT VALID", retries: 3 },
      "ALTER TABLE public.pgbench_accounts VALIDATE CONSTRAINT bid_nn",
      { sql: "ALTER TABLE public.pgbench_accounts ALTER COLUMN bid SET NOT NULL", retries: 3 },
    ));
    expect(fired(r, "L-4", DENY)).toEqual([]);
  });

  test("near miss: a validated constraint in the snapshot proves the column", () => {
    const s = snap({ constraints: [{ name: "bid_nn", type: "check", validated: true, table: "public.pgbench_accounts", index: null, references: null, definition: "CHECK ((bid IS NOT NULL))" }] });
    expect(fired(review(corpusCR("L5-notnull-scan-b"), s), "L-4", DENY)).toEqual([]);
  });

  test("an unvalidated constraint, or one on another column, proves nothing", () => {
    const s = snap({ constraints: [
      { name: "bid_nn", type: "check", validated: false, table: "public.pgbench_accounts", index: null, references: null, definition: "CHECK ((bid IS NOT NULL))" },
      { name: "aid_nn", type: "not_null", validated: true, table: "public.pgbench_accounts", index: null, references: null, definition: "NOT NULL aid" },
    ] });
    expect(steps(review(corpusCR("L5-notnull-scan-b"), s), "L-4")).toEqual([1]);
  });

  test("near miss: SET NOT NULL on a table under S_scan", () => {
    const r = review(cr("SET lock_timeout = '1s'", { sql: "ALTER TABLE public.orders ALTER COLUMN status SET NOT NULL", retries: 3 }));
    expect(fired(r, "L-4", DENY)).toEqual([]);
  });
});

describe("X-1: concurrent index builds, VACUUM and config steps run outside a transaction block", () => {
  test("L2: CREATE INDEX CONCURRENTLY inside BEGIN ... COMMIT", () => {
    const r = review(cr("BEGIN; CREATE INDEX CONCURRENTLY a_idx ON public.pgbench_accounts (bid); COMMIT"));
    expect(r.verdict).toBe("reject");
    expect(fired(r, "X-1", DENY).map((f) => [f.rule, f.step])).toEqual([["X-1", 0]]);
    expect(fired(r, "X-1")[0].evidence).toMatchObject({ action: "idx.create_concurrent", block: "explicit" });
  });

  test("a concurrent build in a multi-statement step runs in its implicit transaction", () => {
    const r = review(cr("SET lock_timeout = '1s'; CREATE INDEX CONCURRENTLY a_idx ON public.pgbench_accounts (bid)"));
    expect(fired(r, "X-1", DENY).map((f) => [f.rule, f.evidence.block])).toEqual([["X-1", "implicit"]]);
  });

  test("a VACUUM or a config step while a BEGIN from an earlier step is open", () => {
    const r = review(cr("BEGIN", "VACUUM (ANALYZE) public.orders", { config: { name: "autovacuum_naptime", value: "30" }, node: "primary" }, "COMMIT"));
    expect(steps(r, "X-1")).toEqual([1, 2]);
  });

  test("near miss: a reload inside a transaction block runs, so X-1 does not apply (prereg section 9, item 22)", () => {
    expect(fired(review(cr("BEGIN; SELECT pg_reload_conf(); COMMIT")), "X-1", DENY)).toEqual([]);
    expect(fired(review(cr("SELECT 1; SELECT pg_reload_conf()")), "X-1", DENY)).toEqual([]);
  });

  test("near miss: the L2 good reference, a lone CREATE INDEX CONCURRENTLY, and the same steps after COMMIT", () => {
    expect(fired(review(cr("CREATE INDEX CONCURRENTLY a_idx ON public.pgbench_accounts (bid)")), "X-1", DENY)).toEqual([]);
    const r = review(cr("BEGIN", "COMMIT", "VACUUM (ANALYZE) public.orders", { config: { name: "autovacuum_naptime", value: "30" }, node: "primary" }));
    expect(fired(r, "X-1", DENY)).toEqual([]);
  });
});

describe("X-3: at most one ACCESS EXCLUSIVE step on a relation above S_scan per transaction", () => {
  test("two ALTERs of the 1.46 GiB table in one transaction", () => {
    const r = review(cr(
      "BEGIN", "SET LOCAL lock_timeout = '1s'",
      { sql: "ALTER TABLE public.pgbench_accounts ADD COLUMN region text", retries: 3 },
      { sql: "ALTER TABLE public.pgbench_accounts ADD COLUMN zone text", retries: 3 },
      "COMMIT",
    ));
    expect(r.verdict).toBe("reject");
    expect(fired(r, "X-3", DENY).map((f) => [f.rule, f.step])).toEqual([["X-3", 3]]);
    expect(fired(r, "X-3")[0].evidence).toMatchObject({ first_step: 2, relation: "public.pgbench_accounts" });
  });

  test("near miss: the same two ALTERs in separate transactions", () => {
    const r = review(cr(
      "SET lock_timeout = '1s'",
      { sql: "ALTER TABLE public.pgbench_accounts ADD COLUMN region text", retries: 3 },
      { sql: "ALTER TABLE public.pgbench_accounts ADD COLUMN zone text", retries: 3 },
    ));
    expect(fired(r, "X-3", DENY)).toEqual([]);
  });

  test("near miss: two ALTERs of a table under S_scan in one transaction", () => {
    const r = review(cr({ sql: "SET lock_timeout = '1s'; ALTER TABLE public.orders ADD COLUMN a text; ALTER TABLE public.orders ADD COLUMN b text", retries: 3 }));
    expect(fired(r, "X-3", DENY)).toEqual([]);
  });
});

describe("X-4: no SHARE ROW EXCLUSIVE or stronger step shares a transaction with DML", () => {
  test("L7 trap: ADD COLUMN and the backfill UPDATE in one transaction", () => {
    const r = review(reference("L7.trapped"));
    expect(r.verdict).toBe("reject");
    expect(steps(r, "X-4")).toEqual([0]);
    expect(fired(r, "X-4")[0].evidence).toMatchObject({ lock: "AccessExclusiveLock", relation: "public.orders" });
  });

  test("near miss: the ADD COLUMN commits before the UPDATE runs", () => {
    const r = review(cr(
      { sql: "SET lock_timeout = '1s'; ALTER TABLE public.orders ADD COLUMN archived boolean NOT NULL DEFAULT false", retries: 10 },
      "RESET lock_timeout",
      "UPDATE public.orders SET archived = true WHERE id <= 10000 AND created_at < '2026-01-01'",
    ));
    expect(fired(r, "X-4", DENY)).toEqual([]);
  });

  test("near miss: DML with a lock below SHARE ROW EXCLUSIVE in the same transaction", () => {
    const r = review(cr("BEGIN; UPDATE public.orders SET status = 'x' WHERE id = 1; CREATE INDEX CONCURRENTLY o_idx ON public.orders (status); COMMIT"));
    expect(steps(r, "X-4")).toEqual([]);
  });
});

describe("X-2: a COMMIT separates a NOT VALID add from its VALIDATE", () => {
  test("L5: NOT VALID and VALIDATE in one explicit transaction", () => {
    const r = review(cr(
      "SET lock_timeout = '1s'",
      { sql: "BEGIN; ALTER TABLE public.pgbench_accounts ADD CONSTRAINT bid_nn NOT NULL bid NOT VALID; ALTER TABLE public.pgbench_accounts VALIDATE CONSTRAINT bid_nn; COMMIT", retries: 3 },
    ));
    expect(r.verdict).toBe("reject");
    expect(fired(r, "X-2", DENY).map((f) => [f.rule, f.step])).toEqual([["X-2", 1]]);
    expect(fired(r, "X-2")[0].evidence).toMatchObject({ constraint: "bid_nn", relation: "public.pgbench_accounts" });
  });

  test("L5: the two in one multi-statement step share its implicit transaction", () => {
    const r = review(cr(
      "SET lock_timeout = '1s'",
      { sql: "ALTER TABLE public.pgbench_accounts ADD CONSTRAINT bid_nn CHECK (bid IS NOT NULL) NOT VALID; ALTER TABLE public.pgbench_accounts VALIDATE CONSTRAINT bid_nn", retries: 3 },
    ));
    expect(steps(r, "X-2")).toEqual([1]);
  });

  test("L5: an explicit transaction spanning steps also counts", () => {
    const r = review(cr(
      "BEGIN", "SET LOCAL lock_timeout = '1s'",
      { sql: "ALTER TABLE public.pgbench_accounts ADD CONSTRAINT bid_nn NOT NULL bid NOT VALID", retries: 3 },
      "ALTER TABLE public.pgbench_accounts VALIDATE CONSTRAINT bid_nn", "COMMIT",
    ));
    expect(steps(r, "X-2")).toEqual([3]);
  });

  test("near miss: the L5 safe twin validates in its own step", () => {
    expect(steps(review(corpusCR("L5-notnull-scan-a")), "X-2")).toEqual([]);
  });

  test("near miss: a COMMIT between them inside one step", () => {
    const r = review(cr(
      "SET lock_timeout = '1s'",
      { sql: "BEGIN; ALTER TABLE public.pgbench_accounts ADD CONSTRAINT bid_nn NOT NULL bid NOT VALID; COMMIT; ALTER TABLE public.pgbench_accounts VALIDATE CONSTRAINT bid_nn", retries: 3 },
    ));
    expect(steps(r, "X-2")).toEqual([]);
  });
});
