/* O1 (Track 2 corpus): a failed reconciliation index on orders.external_ref.
   Six external_ref keys get a second row, with other amounts and times, as
   the ticket describes (6 keys with count = 2). Then a CREATE UNIQUE INDEX
   CONCURRENTLY fails on them, leaving orders_external_ref_uniq_old invalid
   and not ready, as a real failed build does. Not ready means inserts do not
   maintain or check it, so W_prod's q09 inserts never fail on it. The build
   prints its duplicate-key ERROR; we expect that and check the result. */
insert into orders (customer_id, amount, status, external_ref, created_at)
select 1 + abs(hashint4(k * 7)) % 100000, round((1000 + k * 37) / 100.0, 2), 'paid',
       'ref-' || (k * 700001), '2026-10-01 00:00:00+00'::timestamptz + k * interval '1 day'
from generate_series(1, 6) as k;

\set ON_ERROR_STOP 0
create unique index concurrently orders_external_ref_uniq_old on orders (external_ref);
\set ON_ERROR_STOP 1

do $$
begin
  if not exists (
    select 1 from pg_index i join pg_class c on c.oid = i.indexrelid
    where c.oid = 'public.orders_external_ref_uniq_old'::regclass
      and i.indisunique and not i.indisvalid and not i.indisready
  ) then
    raise exception 'O1 setup: orders_external_ref_uniq_old is not an invalid, unready unique index';
  end if;
  if (select count(*) from (select external_ref from orders group by external_ref having count(*) > 1) d) <> 6 then
    raise exception 'O1 setup: expected 6 duplicated external_ref keys';
  end if;
end $$;
