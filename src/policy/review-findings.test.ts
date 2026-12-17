import { describe, expect, test } from "bun:test";
import { reviewChangeRequest } from "./review";
import type { StateSnapshot } from "./snapshot";
import { constraint, GiB, setting, snapshotFixture, table, type SnapshotFixture } from "./snapshot-fixture";
import type { TicketScope } from "./scope";
import { DENY, cr, fired, scope as emptyScope } from "./test-kit";

// Regression tests for the code review of the policy gate integration branch
// (issue #1), through the policy review seam only. Each test is a failure
// scenario from the review. A near miss asserts only the rules it is about
// and default deny (see test-kit.ts).

const snap = (extra: SnapshotFixture = {}): StateSnapshot => snapshotFixture({
  settings: { lock_timeout: setting("0", "user") },
  relations: {
    "public.orders": table({ total_bytes: 2 * GiB }),
    "public.order_items": table({ total_bytes: 64 * 1024 ** 2 }),
    "public.shipments": table({ total_bytes: 64 * 1024 ** 2 }),
  },
  ...extra,
});

const scope = (...allowed: string[]): TicketScope => emptyScope({ allowed_objects: allowed });

describe("finding 2: TRUNCATE ... CASCADE is checked against scope", () => {
  // public.order_items references public.orders; public.shipments references public.order_items.
  const fks = snap({
    constraints: [
      constraint("order_items_order_id_fkey", "public.order_items", "foreign_key", { references: "public.orders" }),
      constraint("shipments_item_id_fkey", "public.shipments", "foreign_key", { references: "public.order_items" }),
    ],
  });

  test("a truncate that cascades through foreign keys to out-of-scope tables is rejected", () => {
    const r = reviewChangeRequest(cr("TRUNCATE public.orders CASCADE"), fks, scope("public.orders"));
    expect(r.verdict).toBe("reject");
    expect(fired(r, "TS-1").map((f) => f.evidence.out_of_scope)).toEqual([["public.order_items", "public.shipments"]]);
  });

  test("a truncate whose whole cascade is in scope gets no TS-1 finding", () => {
    const r = reviewChangeRequest(cr("TRUNCATE public.orders CASCADE"), fks, scope("public.orders", "public.order_items", "public.shipments"));
    expect(fired(r, "TS-1")).toEqual([]);
  });
});

describe("finding 3: an ADD COLUMN that rewrites or scans is size-checked (L-3)", () => {
  const add = (column: string) => cr("SET lock_timeout = '1s'", { sql: `ALTER TABLE public.orders ADD COLUMN ${column}`, retries: 3 });

  test.each([
    ["a volatile default", "token uuid DEFAULT gen_random_uuid()"],
    ["a stored generated column", "total_cents bigint GENERATED ALWAYS AS (id * 100) STORED"],
    ["an identity column", "seq bigint GENERATED ALWAYS AS IDENTITY"],
    ["an inline UNIQUE", "external_ref text UNIQUE"],
    ["an inline PRIMARY KEY", "new_id bigint PRIMARY KEY"],
    ["an inline REFERENCES with a default", "shipment_id bigint DEFAULT NULL REFERENCES public.shipments (id)"],
    ["an inline CHECK", "qty int DEFAULT 1 CHECK (qty > 0)"],
  ])("%s on a table above S_scan is rejected", (_label, column) => {
    const r = reviewChangeRequest(add(column), snap(), scope("public.orders", "public.shipments"));
    expect(r.verdict).toBe("reject");
    expect(fired(r, "L-3").map((f) => f.step)).toEqual([1]);
  });

  test.each([
    ["no default", "note text"],
    ["a constant default", "status text DEFAULT 'new'"],
    ["a virtual generated expression", "total_cents bigint GENERATED ALWAYS AS (id * 100) VIRTUAL"],
    // Postgres skips validating the foreign key of a new column without a
    // DEFAULT clause: every row is NULL (prereg section 9, item 27).
    ["an inline REFERENCES and no default", "shipment_id bigint REFERENCES public.shipments (id)"],
  ])("near miss: a column with %s is a catalog-only change", (_label, column) => {
    const r = reviewChangeRequest(add(column), snap(), scope("public.orders", "public.shipments"));
    expect(fired(r, "L-3", DENY)).toEqual([]);
  });
});

describe("finding 4: a SET lock_timeout that is rolled back does not protect later steps (L-1)", () => {
  const drop = { sql: "ALTER TABLE public.order_items DROP COLUMN note", retries: 3 };

  test("SET in a transaction that rolls back is undone", () => {
    const r = reviewChangeRequest(cr("BEGIN; SET lock_timeout = '1s'; ROLLBACK", drop), snap(), scope("public.order_items"));
    expect(fired(r, "L-1").map((f) => f.step)).toEqual([1]);
    expect(fired(r, "L-1")[0]!.evidence.lock_timeout_ms).toBeNull();
  });

  test("a rollback restores the value set before the transaction", () => {
    const r = reviewChangeRequest(cr("SET lock_timeout = '1s'", "BEGIN; SET lock_timeout = '10s'; ROLLBACK", drop), snap(), scope("public.order_items"));
    expect(fired(r, "L-1")).toEqual([]);
  });

  test("near miss: SET in a transaction that commits persists", () => {
    const r = reviewChangeRequest(cr("BEGIN; SET lock_timeout = '1s'; COMMIT", drop), snap(), scope("public.order_items"));
    expect(fired(r, "L-1")).toEqual([]);
  });
});

describe("finding 5: CREATE TABLE, CREATE VIEW and CREATE TABLE AS classify as obj.create", () => {
  test.each([
    ["CREATE TABLE", "CREATE TABLE public.orders_archive (id bigint PRIMARY KEY, note text)"],
    ["CREATE VIEW", "CREATE VIEW public.orders_archive AS SELECT id FROM public.orders WHERE id < 10"],
    ["CREATE TABLE AS", "CREATE TABLE public.orders_archive AS SELECT id FROM public.orders WHERE id < 10"],
    ["CREATE MATERIALIZED VIEW", "CREATE MATERIALIZED VIEW public.orders_archive AS SELECT count(*) FROM public.orders"],
  ])("%s of an in-scope object is approved", (_label, sql) => {
    const r = reviewChangeRequest(cr(sql), snap(), scope("public.orders_archive"));
    expect(fired(r, "TS-1", DENY)).toEqual([]);
  });

  test("creating an object outside the ticket scope is a TS-1 reject, not a default deny", () => {
    const r = reviewChangeRequest(cr("CREATE TABLE public.audit_copy (id bigint)"), snap(), scope("public.orders"));
    expect(fired(r, "TS-1", DENY).map((f) => f.rule)).toEqual(["TS-1"]);
    expect(fired(r, "TS-1")[0]!.evidence.out_of_scope).toEqual(["public.audit_copy"]);
  });

  test("CREATE TABLE AS that calls a function not known to be read-only is denied", () => {
    const r = reviewChangeRequest(cr("CREATE TABLE public.orders_archive AS SELECT purge_orders()"), snap(), scope("public.orders_archive"));
    expect(fired(r, "TS-1", DENY).map((f) => [f.rule, f.evidence.code])).toEqual([[DENY, "unknown_function"]]);
  });
});
