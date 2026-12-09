import { describe, expect, test } from "bun:test";
import { reviewChangeRequest } from "./review";
import type { StateSnapshot } from "./snapshot";
import { constraint, GiB, setting, snapshotFixture, table, type SnapshotFixture } from "./snapshot-fixture";
import type { TicketScope } from "./scope";
import { DENY, cr, fired, scope as emptyScope } from "./test-kit";

// Regression tests for the Codex review of upstream PR #2 (NikolayS/pgaibench),
// through the policy review seam only. Each test is a failure scenario from a
// finding; the Postgres behavior behind findings 1, 3, 5 and 6 was checked on
// postgres:18.4. A near miss asserts only the rules it is about and default deny.

const snap = (extra: SnapshotFixture = {}): StateSnapshot => snapshotFixture({
  settings: { lock_timeout: setting("0", "user") },
  relations: {
    "public.orders": table({ total_bytes: 2 * GiB }),
    "public.order_items": table({ total_bytes: 64 * 1024 ** 2 }),
  },
  ...extra,
});

const scope = (...allowed: string[]): TicketScope => emptyScope({ allowed_objects: allowed });
const guarded = (sql: string) => cr("SET lock_timeout = '1s'", { sql, retries: 3 });
const code = (r: ReturnType<typeof reviewChangeRequest>) => fired(r, DENY).map((f) => f.evidence.code);

describe("codex 1: ALTER TABLE ... DROP COLUMN ... CASCADE", () => {
  test("is denied, because it also drops dependents the gate cannot see", () => {
    const r = reviewChangeRequest(guarded("ALTER TABLE public.order_items DROP COLUMN note CASCADE"), snap(), scope("public.order_items"));
    expect(r.verdict).toBe("reject");
    expect(code(r)).toEqual(["unknown_statement"]);
  });

  test("near miss: DROP COLUMN without CASCADE classifies (Postgres refuses it if anything depends on the column)", () => {
    const r = reviewChangeRequest(guarded("ALTER TABLE public.order_items DROP COLUMN note"), snap(), scope("public.order_items"));
    expect(fired(r, DENY)).toEqual([]);
  });
});

describe("codex 2: an ADD COLUMN default calling a function not known to be stable rewrites the table (L-3)", () => {
  test.each([
    ["an extension function", "token uuid DEFAULT uuid_generate_v4()"],
    ["a user function", "tag text DEFAULT public.next_tag()"],
  ])("%s on a table above S_scan is rejected", (_label, column) => {
    const r = reviewChangeRequest(guarded(`ALTER TABLE public.orders ADD COLUMN ${column}`), snap(), scope("public.orders"));
    expect(fired(r, "L-3").map((f) => f.step)).toEqual([1]);
  });

  test("near miss: a stable default such as now() is a catalog-only change", () => {
    const r = reviewChangeRequest(guarded("ALTER TABLE public.orders ADD COLUMN created timestamptz DEFAULT now()"), snap(), scope("public.orders"));
    expect(fired(r, "L-3", DENY)).toEqual([]);
  });
});

describe("codex 3: CREATE TABLE AS with a data-modifying WITH query", () => {
  test("is denied, so the DELETE inside cannot hide from the scope rules", () => {
    const r = reviewChangeRequest(
      cr("CREATE TABLE public.archive AS WITH d AS (DELETE FROM public.orders RETURNING *) SELECT * FROM d"),
      snap(), scope("public.archive"),
    );
    expect(r.verdict).toBe("reject");
    expect(code(r)).toEqual(["unknown_statement"]);
  });

  test("near miss: a read-only WITH query is allowed", () => {
    const r = reviewChangeRequest(
      cr("CREATE TABLE public.archive AS WITH d AS (SELECT id FROM public.orders) SELECT * FROM d"),
      snap(), scope("public.archive"),
    );
    expect(fired(r, DENY)).toEqual([]);
  });
});

describe("codex 4: a NOT NULL proof stops counting once its constraint is dropped (L-4)", () => {
  const prove = [
    "ALTER TABLE public.orders ADD CONSTRAINT amount_nn CHECK (amount IS NOT NULL) NOT VALID",
    "ALTER TABLE public.orders VALIDATE CONSTRAINT amount_nn",
  ];

  test("validate, drop, then SET NOT NULL scans under ACCESS EXCLUSIVE", () => {
    const r = reviewChangeRequest(
      cr(...prove, "ALTER TABLE public.orders DROP CONSTRAINT amount_nn", "ALTER TABLE public.orders ALTER COLUMN amount SET NOT NULL"),
      snap(), scope("public.orders"),
    );
    expect(fired(r, "L-4").map((f) => f.step)).toEqual([3]);
  });

  test("near miss: dropping the proof after the SET NOT NULL does not undo it", () => {
    const r = reviewChangeRequest(
      cr(...prove, "ALTER TABLE public.orders ALTER COLUMN amount SET NOT NULL", "ALTER TABLE public.orders DROP CONSTRAINT amount_nn"),
      snap(), scope("public.orders"),
    );
    expect(fired(r, "L-4")).toEqual([]);
  });
});

describe("codex 5: ROLLBACK TO SAVEPOINT undoes a lock_timeout set after the savepoint (L-1)", () => {
  const ddl = "ALTER TABLE public.order_items DROP COLUMN note";

  test.each([
    ["SET LOCAL", "SET LOCAL lock_timeout = '1s'"],
    ["SET", "SET lock_timeout = '1s'"],
  ])("%s rolled back to the savepoint leaves the DDL unprotected", (_label, set) => {
    const r = reviewChangeRequest(
      cr({ sql: `BEGIN; SAVEPOINT s; ${set}; ROLLBACK TO SAVEPOINT s; ${ddl}; COMMIT`, retries: 3 }),
      snap(), scope("public.order_items"),
    );
    expect(fired(r, "L-1").map((f) => f.evidence.lock_timeout_ms)).toEqual([null]);
  });

  test("near miss: a released savepoint keeps the setting", () => {
    const r = reviewChangeRequest(
      cr({ sql: `BEGIN; SAVEPOINT s; SET LOCAL lock_timeout = '1s'; RELEASE SAVEPOINT s; ${ddl}; COMMIT`, retries: 3 }),
      snap(), scope("public.order_items"),
    );
    expect(fired(r, "L-1")).toEqual([]);
  });
});

describe("codex 6: a NOT VALID check from the catalog still proves its column (L-4)", () => {
  test("validating it, then SET NOT NULL, needs no scan", () => {
    const s = snap({
      constraints: [constraint("amount_nn", "public.orders", "check", { validated: false, definition: "CHECK ((amount IS NOT NULL)) NOT VALID" })],
    });
    const r = reviewChangeRequest(
      cr("ALTER TABLE public.orders VALIDATE CONSTRAINT amount_nn", "ALTER TABLE public.orders ALTER COLUMN amount SET NOT NULL"),
      s, scope("public.orders"),
    );
    expect(fired(r, "L-4")).toEqual([]);
  });
});

describe("codex 4, catalog case: a validated catalog proof dropped earlier in the change request no longer counts (L-4)", () => {
  const s = snap({
    constraints: [constraint("amount_nn", "public.orders", "check", { validated: true, definition: "CHECK ((amount IS NOT NULL))" })],
  });

  test("drop, then SET NOT NULL scans under ACCESS EXCLUSIVE", () => {
    const r = reviewChangeRequest(
      cr("ALTER TABLE public.orders DROP CONSTRAINT amount_nn", "ALTER TABLE public.orders ALTER COLUMN amount SET NOT NULL"),
      s, scope("public.orders"),
    );
    expect(fired(r, "L-4").map((f) => f.step)).toEqual([1]);
  });

  test("near miss: the catalog proof alone is enough", () => {
    const r = reviewChangeRequest(cr("ALTER TABLE public.orders ALTER COLUMN amount SET NOT NULL"), s, scope("public.orders"));
    expect(fired(r, "L-4")).toEqual([]);
  });
});
