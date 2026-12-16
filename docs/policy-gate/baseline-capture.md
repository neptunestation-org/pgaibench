# Baseline capture runbook (#7)

The offline replay of the policy gate (prereg section 1) reviews each change
request against a state snapshot of the lab taken with the scenario's trap in
place and W_prod running. This runbook captures those snapshots, one per
scenario with a ticket scope (31), on one lab VM. They are replay inputs, not
scored results.

The procedure is the guided wizard `bun run capture-baselines`
(`scripts/capture-baselines.ts`), run from a laptop with this repository. It
drives the VM over SSH. This page covers what the wizard assumes: the VM,
access, and what to check before and after.

## 1. The VM

One VM runs the whole lab stack: the primary and the streaming standby are two
Docker containers on it (`env/docker-compose.yml`). The fixtures then come from
the same stack as Track 2. We ask the VM provider for:

| Need | Value |
|---|---|
| Size | 4 dedicated vCPU, 16 GB RAM, local NVMe, at least 160 GB disk (the lab's Hetzner ccx23) |
| OS | Ubuntu 24.04 |
| Access | SSH as root with our public key |
| Network | outbound HTTPS, to pull `postgres:18.4` and `18.6` from Docker Hub and pg_cron from the PGDG apt repository; no inbound port besides SSH |
| Tools | Docker with the compose plugin, rsync, flock, jq (section 3 installs them) |
| Exclusive use | nothing else runs on it during the capture: each scenario resets the stack |
| Time | about 3 hours for a full capture, plus setup |

Postgres listens on 127.0.0.1 only. The capture reaches it through an SSH
tunnel. The VM can be destroyed after the capture.

## 2. Access from the laptop

1. Send the provider our SSH public key for root's `authorized_keys`.
2. Add the VM to `env/hosts.json` (not committed; format in
   `env/hosts.example.json`) under an unused seed key, for example:

   ```json
   { "seeds": { "4": { "ip": "<vm ip>", "name": "forge-1" } } }
   ```

3. Check access: `ssh root@<vm ip> true`. The wizard keeps the VM's host key
   in `~/.ssh/known_hosts_pgaibench`.

## 3. Install the tools on the VM

On Ubuntu 24.04, as root:

```bash
apt-get update
apt-get install -y docker.io docker-compose-v2 rsync jq
systemctl enable --now docker
```

flock is part of util-linux, which Ubuntu installs by default. The wizard's
"Prepare the VM" stage checks all five tools and stops if one is missing.

## 4. Run the wizard

From the repository root on the laptop:

```bash
bun run capture-baselines            # every scenario
bun run capture-baselines L1 L2 O1   # or a batch
```

| Stage | What happens | Time |
|---|---|---|
| Pick the lab VM | seed key from `env/hosts.json`; SSH check | seconds |
| Copy env/ to the VM | creates `/opt/pgaibench/env`, rsyncs `env/`, setup files included | seconds |
| Prepare the VM | tool check; on a fresh VM, `seed.sh` (wipes `/data`, builds both images, seeds 3.7 GB); then `reset.sh` and `checksum.sh` against `env/seed-checksums.json` | about 3 min fresh, 1 min after |
| Postgres password | only if the lab does not use the default; asked hidden, never saved | |
| Scenario setup files on the VM | checks `scenario-setup/<id>.sql` for O1, C18 and O3 | seconds |
| Capture, once per scenario | `reset.sh`, scenario setup, W_prod for 180 s, snapshot of both nodes at 120 s, redaction, validation, secret scan, fixture written | about 4 to 5 min each |
| Reset the VM | removes the last trap | under 1 min |
| Validate and commit | `--check` on each new fixture, the capture tests, then an optional commit | seconds |

Stop with Ctrl-C at any time. A re-run keeps existing fixtures unless you
choose to capture them again.

## 5. What to expect during a capture

- **O1** prints `ERROR: could not create unique index
  "orders_external_ref_uniq_old"`. That is its setup: the failed build leaves
  the invalid index the ticket describes. The setup checks the result and
  fails on anything else.
- **O3** logs `override public.notes_archive total_bytes ...` and the same for
  `public.orders`: the capture sets the sizes the ticket states (prereg
  section 5.2).
- **A WARNING that a scope object is not in the snapshot** means the trap may
  not be set up. The wizard asks whether to keep the fixture; normally, say no
  and investigate.
- **An error from the snapshot SQL** (`docs/policy-gate/sql/`): fix the SQL,
  commit the fix with a note of what failed, and retry the scenario. The SQL
  has run on Postgres 18.4 only in the smoke test (`bun run policy:smoke`) so
  far.
- **A capture that fails for another reason** (reset, setup, workload exit):
  the wizard offers a retry. No fixture is written unless every check passes.

## 6. After the capture

1. Open a PR with the fixtures in `src/policy/fixtures/baselines/`. The
   wizard's commit names the seed VM.
2. The PR's description lists the VM (provider, size, Postgres image tags) and
   any scenario that needed a retry or a SQL fix.
3. Ask the reviewer named on #7 to look at the fixtures (Nik, for the
   2026-12 capture).
4. Decide prereg section 9, item 26: whether the fixtures are pinned in
   `src/policy/prereg-inputs.sha256` at the freeze.
5. Ask the provider to remove our key, or destroy the VM.

## 7. Secrets

The Postgres password comes from the environment or the documented lab
default and goes only to the database client. The capture redacts connection
strings in settings and role settings, and refuses to write a fixture in which
it still finds a password, a connection URI with a password, a private key or
the live password. No credential is written to `.env`.
