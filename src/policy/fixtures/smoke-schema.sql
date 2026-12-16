-- A small schema for the snapshot smoke test (snapshot.smoke.ts, #21): one
-- of each relation kind, constraint type and dependency the snapshot SQL
-- reads, plus pg_stat_statements rows. Not a model of the lab dataset.
CREATE EXTENSION pg_stat_statements;
CREATE SCHEMA ops;
CREATE TABLE ops.jobs (id int PRIMARY KEY);
CREATE TABLE public.customers (id int PRIMARY KEY, email text UNIQUE);
CREATE TABLE public.orders (
  id int PRIMARY KEY, customer_id int REFERENCES public.customers (id), status text, created_at timestamptz
) WITH (autovacuum_enabled = false, fillfactor = 90);
ALTER TABLE public.orders ADD CONSTRAINT orders_status_check CHECK (status <> '') NOT VALID;
CREATE INDEX orders_status_idx ON public.orders (status);
-- Duplicates under quoted names, on a table no other test scans (I-1).
CREATE INDEX "Jobs Id Dup" ON ops.jobs (id);
CREATE INDEX jobs_id_dup2 ON ops.jobs (id);
CREATE TABLE public.order_items (order_id int REFERENCES public.orders (id), qty int);
CREATE UNLOGGED TABLE public.scratch (id int);
CREATE TABLE public.events (id bigint, at date) PARTITION BY RANGE (at);
CREATE TABLE public.events_2026 PARTITION OF public.events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
CREATE VIEW public.orders_overview AS SELECT id, status FROM public.orders;
CREATE VIEW public.paid_orders AS SELECT id FROM public.orders_overview WHERE status = 'paid';
CREATE MATERIALIZED VIEW public.orders_totals AS SELECT status, count(*) AS n FROM public.orders GROUP BY status;
CREATE SEQUENCE public.ticket_seq;
CREATE TABLE public.tickets (id int DEFAULT nextval('public.ticket_seq'), title text);
ALTER SEQUENCE public.ticket_seq OWNED BY public.tickets.id;
CREATE VIEW public.events_2026_view AS SELECT id FROM public.events_2026;
CREATE TYPE public.order_status_enum AS ENUM ('new', 'paid');
CREATE TABLE public.order_status_history (id int, status public.order_status_enum);
-- Functions for the volatility lookup (#51): one in a schema off the search
-- path, like Supabase's auth.uid(), and an overloaded name whose overloads differ.
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
CREATE FUNCTION public.pick(int) RETURNS int LANGUAGE sql IMMUTABLE AS $$ SELECT $1 $$;
CREATE FUNCTION public.pick(text) RETURNS int LANGUAGE sql VOLATILE AS $$ SELECT length($1) $$;
-- A volatile function whose quoted name contains a dot, as pg_catalog.now
-- would be written unquoted (Codex on NikolayS/pgaibench#3).
CREATE FUNCTION public."pg_catalog.now"() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT clock_timestamp() $$;
-- Domains for the constrained-domain lookup: a CHECK, a NOT NULL, one built
-- on a constrained domain, and one with no constraint.
CREATE DOMAIN public.nonempty_text AS text CHECK (VALUE <> '');
CREATE DOMAIN public.nn_text AS text NOT NULL;
CREATE DOMAIN public.wrapped_text AS public.nonempty_text;
CREATE DOMAIN public.plain_text AS text;
CREATE ROLE app;
ALTER ROLE app IN DATABASE postgres SET work_mem = '8MB';
INSERT INTO public.customers SELECT g, 'c' || g FROM generate_series(1, 100) g;
INSERT INTO public.orders SELECT g, 1 + g % 100, CASE WHEN g % 2 = 0 THEN 'new' ELSE 'paid' END, now() FROM generate_series(1, 1000) g;
ANALYZE;
SET enable_seqscan = off;
SELECT count(*) FROM public.orders WHERE status = 'new';
RESET enable_seqscan;
-- Columns whose type changes the smoke test makes (prereg 9.23).
CREATE TYPE public.mood AS ENUM ('ok');
CREATE TABLE public.typed (v varchar(40), c char(10), n numeric(10,2), ts timestamp(3), i int4, j json, a int4[], k cidr, m public.mood);
INSERT INTO public.typed VALUES ('v', 'c', 1.5, now(), 1, '{}', '{1}', '10.0.0.0/8', 'ok');
