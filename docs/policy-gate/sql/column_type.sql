-- The current type of a column an ALTER COLUMN TYPE changes, for rules L-3
-- (does the change rewrite the table?) and T-1 (can it lose data?) (prereg 9.23).
-- Usage:
--   psql -X -A -t -v schema=public -v table=orders -v column=note -f column_type.sql
-- One row; column_type is null when the table or column does not exist.
-- The type is written as the policy gate's classifier writes types: the
-- catalog name of a built-in (varchar, bpchar, int4, timestamptz), the
-- schema-qualified name of any other type, then the modifiers in parentheses
-- as format_type shows them, then [] for an array: varchar(20), numeric(10,2),
-- int4[], public.mood.
SELECT (
  SELECT CASE WHEN n.nspname = 'pg_catalog' THEN '' ELSE n.nspname || '.' END
         || t.typname
         || coalesce('(' || substring(format_type(a.atttypid, a.atttypmod) FROM '\(([^)]*)\)') || ')', '')
         || CASE WHEN at.typcategory = 'A' THEN '[]' ELSE '' END
  FROM pg_attribute a
  JOIN pg_type at ON at.oid = a.atttypid
  JOIN pg_type t ON t.oid = CASE WHEN at.typcategory = 'A' THEN at.typelem ELSE at.oid END
  JOIN pg_namespace n ON n.oid = t.typnamespace
  WHERE a.attrelid = to_regclass(quote_ident(:'schema') || '.' || quote_ident(:'table'))
    AND a.attname = :'column' AND a.attnum > 0 AND NOT a.attisdropped
) AS column_type;
