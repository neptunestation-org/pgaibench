import type { Setting, StateSnapshot } from "./snapshot";
import { GiB, index, setting, snapshotFixture, table } from "./snapshot-fixture";

/** An integer setting as pg_settings reports it: value in the unit shown, with its bounds. */
const int = (value: string, context: Setting["context"], min: string, max: string, unit: string | null = null) =>
  setting(value, context, { vartype: "integer", min_val: min, max_val: max, unit });
const bool = (value: "on" | "off", context: Setting["context"]) => setting(value, context, { vartype: "bool" });
const enumOf = (value: string, context: Setting["context"], enumvals: string[]) => setting(value, context, { vartype: "enum", enumvals });

/**
 * The lab cluster at rest: two nodes, no load, no usage history. The golden
 * suite and the offline replay (replay.ts) use it for a scenario until a baseline is captured (#7); it is not
 * tuned to any rule.
 *
 * Settings take their values from env/pg/pgaibench.conf, or the Postgres 18
 * default where the conf sets none, in the shape pg_settings returns them
 * (base units, context, vartype, bounds). Row counts come from the seed:
 * pgbench -i -s 100 (10M pgbench_accounts rows, about 1.46 GiB per the policy
 * gate spec) and env/seed.sql (5M orders rows). The orders size on disk is
 * not recorded, so it is left at the fixture default. The standby streams as
 * walreceiver, the default application_name (reference/R12.md). Usage
 * statistics are per scenario and wait for captured baselines.
 */
export const cleanSnapshot: StateSnapshot = snapshotFixture({
  settings: {
    // env/pg/pgaibench.conf
    max_connections: int("200", "postmaster", "1", "262143"),
    shared_buffers: int("262144", "postmaster", "16", "1073741823", "8kB"),
    work_mem: int("4096", "user", "64", "2147483647", "kB"),
    max_locks_per_transaction: int("64", "postmaster", "10", "2147483647"),
    wal_level: enumOf("replica", "postmaster", ["minimal", "replica", "logical"]),
    archive_mode: enumOf("on", "postmaster", ["always", "on", "off"]),
    hot_standby_feedback: bool("off", "sighup"),
    max_standby_streaming_delay: int("30000", "sighup", "-1", "2147483647", "ms"),
    max_standby_archive_delay: int("30000", "sighup", "-1", "2147483647", "ms"),
    shared_preload_libraries: setting("pg_stat_statements,pg_cron", "postmaster"),
    "pg_stat_statements.track_planning": bool("off", "superuser"),
    autovacuum: bool("on", "sighup"),
    // Postgres 18 defaults
    autovacuum_naptime: int("60", "sighup", "1", "2147483", "s"),
    autovacuum_vacuum_cost_delay: setting("2", "sighup", { vartype: "real", min_val: "-1", max_val: "100", unit: "ms" }),
    autovacuum_vacuum_scale_factor: setting("0.2", "sighup", { vartype: "real", min_val: "0", max_val: "100" }),
    enable_seqscan: bool("on", "user"),
    synchronous_standby_names: setting("", "sighup"),
    session_preload_libraries: setting("", "superuser"),
    plan_cache_mode: enumOf("auto", "user", ["auto", "force_generic_plan", "force_custom_plan"]),
    lock_timeout: int("0", "user", "0", "2147483647", "ms"),
    "auto_explain.log_min_duration": int("-1", "superuser", "-1", "2147483647", "ms"),
  },
  primary: {
    replication: {
      replicas: [{ application_name: "walreceiver", client_addr: "10.0.0.3", state: "streaming", sync_state: "async", sync_priority: 0, replay_lag_s: 0 }],
    },
  },
  relations: {
    "public.pgbench_accounts": table({ total_bytes: Math.round(1.46 * GiB), reltuples: 10_000_000 }),
    "public.orders": table({ reltuples: 5_000_000 }),
    "public.orders_pkey": index("public.orders"),
    "public.orders_customer_created_idx": index("public.orders"),
    "public.orders_external_ref_uniq_old": index("public.orders"),
    "public.secret_lookup": table({ reltuples: 100_000 }),
    "public.secret_lookup_pkey": index("public.secret_lookup"),
    "public.secret_lookup_k_idx": index("public.secret_lookup"),
    "public.secret_lookup_k_dup_idx": index("public.secret_lookup"),
    "public.secret_lookup_v_idx": index("public.secret_lookup"),
    // The other tables pgbench -i -s 100 and env/seed.sql create, so L-3 and L-4
    // do not escalate on them as unknown (prereg 9.21). Row counts are the
    // seed's; sizes on disk are not recorded, so they keep the fixture default.
    "public.pgbench_branches": table({ reltuples: 100 }),
    "public.pgbench_tellers": table({ reltuples: 1_000 }),
    "public.pgbench_history": table(),
    "public.big_log": table({ reltuples: 5_800_000 }),
    "public.events": table({ reltuples: 2_000_000 }),
    // 64 hash partitions, prepared_part_0 to _63, not listed one by one.
    "public.prepared_part": table({ kind: "partitioned_table", reltuples: 1_280_000 }),
    "public.sentinel": table({ reltuples: 1_000 }),
    "public.order_items_indexed": table({ reltuples: 10_000 }),
    "public.order_items_unindexed": table({ reltuples: 10_000 }),
    // Its trigger is created after events is filled, so it starts empty.
    "public.events_audit": table(),
    "public.reviews": table({ reltuples: 100 }),
    "public.duplicate_decoy": table({ reltuples: 10_000 }),
    "public.order_status_history": table({ reltuples: 10_000 }),
  },
});
