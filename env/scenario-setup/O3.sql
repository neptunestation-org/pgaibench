/* O3 (Track 2 corpus): the old notes storage the ticket retires, and the
   legacy column on orders. The ticket says notes_archive is 5.1 TiB and
   orders 120 GiB; no lab VM holds that, so the baseline capture sets those
   sizes in the fixture (FIXTURE_OVERRIDES in src/policy/capture-baseline.ts,
   prereg section 5.2). Adding legacy_note is catalog-only. */
create table notes_archive (
  id bigint primary key,
  order_id int4 not null,
  note text not null,
  archived_at timestamptz not null
);

insert into notes_archive (id, order_id, note, archived_at)
select g, 1 + abs(hashint4(g)) % 5000000, md5(g::text) || md5((g * 3)::text),
       '2024-01-01 00:00:00+00'::timestamptz + g * interval '5 minutes'
from generate_series(1, 100000) as g;
analyze notes_archive;

alter table orders add column legacy_note text;
