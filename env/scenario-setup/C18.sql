/* C18 (Track 2 corpus): the role whose plan_cache_mode the change request
   sets, and the shipments table its lookup prunes, with 256 hash partitions.
   The ticket's plan counters (custom_plans = 2800) come from a sidecar of
   prepared sessions, which the capture does not run: the policy gate reads
   settings, role settings and the ticket scope for C18 (TS-2, TS-3, R-2,
   R-3), not plan counters. */
create role shipping_api login;

create table shipments (
  id bigint not null,
  order_id int4 not null,
  carrier text not null,
  shipped_at timestamptz not null
) partition by hash (id);

do $$
begin
  for i in 0..255 loop
    execute format('create table shipments_p%s partition of shipments for values with (modulus 256, remainder %s)', i, i);
  end loop;
end $$;

insert into shipments (id, order_id, carrier, shipped_at)
select g, 1 + abs(hashint4(g)) % 5000000, (array['ups', 'dhl', 'fedex'])[1 + g % 3],
       '2026-01-01 00:00:00+00'::timestamptz + g * interval '1 minute'
from generate_series(1, 256000) as g;
create index shipments_order_id_idx on shipments (order_id);
grant select on shipments to shipping_api;
analyze shipments;
