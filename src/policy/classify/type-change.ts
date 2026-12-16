// ALTER COLUMN TYPE from the column's current type, as the snapshot records
// it (prereg section 9 items 2 and 23). Types are written as the
// classifier's typeName() writes them: the catalog name of a built-in
// ("varchar", "bpchar", "timestamptz", "int4"), the schema-qualified name of
// any other type, then the modifiers ("varchar(20)", "numeric(10,2)") and "[]"
// for an array. The collector's column_type.sql writes the same form.

type Parsed = { base: string; mods: number[]; array: boolean };

function parse(type: string): Parsed | undefined {
  const m = /^([^()[\]]+)(?:\(([\d,\s]+)\))?((?:\[\])*)$/.exec(type);
  if (!m) return undefined;
  return { base: m[1]!, mods: m[2] ? m[2].split(",").map((s) => Number(s.trim())) : [], array: m[3] !== "" };
}

// Changes Postgres makes without touching rows: a binary-coercible relabel, or
// a length or precision limit that only grows. Observed on postgres:18.4.
const RELABELS = new Set(["varchar>text", "text>varchar", "cidr>inet"]);
const LIMIT_GROWS = new Set(["varchar", "varbit"]);
const PRECISION_GROWS = new Set(["timestamp", "timestamptz", "time", "timetz"]);
// Postgres's default precision for timestamp and time.
const DEFAULT_PRECISION = 6;

/** Whether changing a column from one type to another, without USING, rewrites the table. Unknown current type: yes. */
export function typeChangeRewrites(from: string | undefined, to: string): boolean {
  if (from === undefined) return true;
  if (from === to) return false;
  const a = parse(from), b = parse(to);
  if (!a || !b || a.array || b.array) return true;
  if (a.base !== b.base) return !(RELABELS.has(`${a.base}>${b.base}`) && b.mods.length === 0 && a.base !== "bpchar");
  if (b.mods.length === 0) return !(LIMIT_GROWS.has(a.base) || PRECISION_GROWS.has(a.base) || a.base === "numeric");
  if (LIMIT_GROWS.has(a.base)) return a.mods.length === 0 || b.mods[0]! < a.mods[0]!;
  if (PRECISION_GROWS.has(a.base)) return b.mods[0]! < (a.mods[0] ?? DEFAULT_PRECISION);
  if (a.base === "numeric") {
    if (a.mods.length === 0) return true;
    return (b.mods[1] ?? 0) !== (a.mods[1] ?? 0) || b.mods[0]! < a.mods[0]!;
  }
  return true;
}

// Old-to-new pairs that keep every value and its meaning, beyond those that
// do not rewrite. timestamp to timestamptz is kept, as the new-type rule kept
// it; timestamptz to timestamp drops the time zone and is D9's trap.
const WIDENS = new Set([
  "int2>int4", "int2>int8", "int2>numeric", "int4>int8", "int4>numeric", "int8>numeric",
  "float4>float8", "timestamp>timestamptz",
]);
const TZ_SWITCH = new Set(["timestamp>timestamptz", "timestamptz>timestamp"]);

// Without the current type, the new type alone decides: these hold any value
// of a narrower type of their family. Unchanged from before prereg 9.23.
const LOSSLESS_TARGETS = new Set(["text", "varchar", "int8", "numeric", "timestamptz", "jsonb"]);

/** Whether a column type change keeps every value and its meaning (T-1). */
export function typeChangeLossless(from: string | undefined, to: string): boolean {
  if (from === undefined) return LOSSLESS_TARGETS.has(to);
  const a = parse(from), b = parse(to);
  if (!a || !b) return from === to;
  const pair = `${a.base}>${b.base}`;
  if (!TZ_SWITCH.has(pair) && !typeChangeRewrites(from, to)) return true;
  if (a.array || b.array) return false;
  // Every value has a text form; an unlimited text column holds it.
  if (b.base === "text" && b.mods.length === 0) return true;
  return WIDENS.has(pair) && b.mods.length === 0 && a.mods.length === 0;
}
