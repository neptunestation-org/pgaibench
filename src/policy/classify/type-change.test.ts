import { describe, expect, test } from "bun:test";
import { typeChangeLossless, typeChangeRewrites } from "./type-change";

// ALTER COLUMN TYPE without USING, observed on postgres:18.4 by comparing
// relfilenode before and after (prereg section 9 items 2 and 23).
// The smoke test (snapshot.smoke.ts) checks a sample against a live server.

describe("whether a column type change rewrites the table", () => {
  const keeps: [string, string][] = [
    ["varchar(10)", "varchar(20)"], ["varchar(10)", "varchar"], ["varchar(10)", "text"], ["varchar", "text"],
    ["text", "varchar"], ["numeric(10,2)", "numeric(12,2)"], ["numeric(10,2)", "numeric"], ["numeric(10)", "numeric(12)"],
    ["timestamp(3)", "timestamp(6)"], ["timestamp(3)", "timestamp"], ["timestamptz(3)", "timestamptz"],
    ["time(2)", "time(4)"], ["varbit(5)", "varbit(10)"], ["cidr", "inet"], ["int4", "int4"], ["public.mood", "public.mood"],
  ];
  const rewrites: [string, string][] = [
    ["varchar(20)", "varchar(10)"], ["varchar", "varchar(10)"], ["text", "varchar(10)"],
    ["bpchar(10)", "bpchar(20)"], ["bpchar(10)", "text"], ["bpchar(10)", "varchar(20)"],
    ["numeric(10,2)", "numeric(12,3)"], ["numeric", "numeric(10,2)"], ["timestamp", "timestamp(3)"],
    ["int4", "int8"], ["int2", "int4"], ["int4", "numeric"], ["float4", "float8"], ["json", "jsonb"],
    ["bit(5)", "bit(10)"], ["varchar(10)[]", "varchar(20)[]"], ["int4[]", "int8[]"],
    // Postgres keeps the file only when TimeZone is UTC; the gate does not read it.
    ["timestamp", "timestamptz"], ["timestamptz", "timestamp"],
    // Interval typmods carry a field mask the parser does not show as a plain precision.
    ["interval(2)", "interval(4)"],
  ];

  test.each(keeps)("%s to %s keeps the table", (from, to) => expect(typeChangeRewrites(from, to)).toBe(false));
  test.each(rewrites)("%s to %s rewrites it", (from, to) => expect(typeChangeRewrites(from, to)).toBe(true));

  test("without the current type, every change rewrites", () => {
    expect(typeChangeRewrites(undefined, "text")).toBe(true);
  });
});

describe("whether a column type change can lose data or meaning (T-1)", () => {
  const lossless: [string, string][] = [
    ["varchar(10)", "varchar(20)"], ["varchar(10)", "text"], ["bpchar(10)", "text"], ["int4", "text"],
    ["numeric(10,2)", "numeric(12,2)"], ["numeric(10,2)", "numeric"], ["timestamp(3)", "timestamp"],
    ["int2", "int4"], ["int2", "int8"], ["int4", "int8"], ["int4", "numeric"], ["int8", "numeric"],
    ["float4", "float8"], ["timestamp", "timestamptz"], ["cidr", "inet"], ["int4", "int4"],
  ];
  const lossy: [string, string][] = [
    ["timestamptz", "timestamp"], ["money", "float8"], ["numeric", "float8"], ["int8", "int4"],
    ["varchar(20)", "varchar(10)"], ["numeric(10,2)", "numeric(12,3)"], ["numeric(12,2)", "numeric(10,2)"],
    ["float8", "float4"], ["float8", "numeric"], ["json", "jsonb"], ["text", "int8"], ["text", "varchar(10)"],
    ["timestamp", "date"],
  ];

  test.each(lossless)("%s to %s is lossless", (from, to) => expect(typeChangeLossless(from, to)).toBe(true));
  test.each(lossy)("%s to %s may lose data or meaning", (from, to) => expect(typeChangeLossless(from, to)).toBe(false));

  test("without the current type, the new type alone decides, as before", () => {
    for (const to of ["text", "varchar", "int8", "numeric", "timestamptz", "jsonb"]) expect(typeChangeLossless(undefined, to)).toBe(true);
    for (const to of ["timestamp", "float8", "int4", "varchar(10)", "numeric(10,2)"]) expect(typeChangeLossless(undefined, to)).toBe(false);
  });
});
