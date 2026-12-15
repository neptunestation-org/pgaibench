#!/usr/bin/env bun
/**
 * The policy gate's offline replay and report (issue #13; preregistration
 * section 6). Offline: no Postgres, no model calls.
 *
 *   bun run policy:replay [--out runs/policy-replay]
 *
 * Writes policy-replay.md and policy-replay.json to the output folder, which
 * is under the gitignored runs/ by default: results are not committed
 * (CONTRIBUTING.md).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { buildControlItems } from "../src/control/items";
import { cleanSnapshot } from "../src/policy/clean-snapshot";
import { loadParser } from "../src/policy/parse";
import { buildReplayReport, freezeStatus, loadPublishedReps, loadPublishedTelemetry, replayRecords,
  withLiveCloneVerdicts, type ReplayInputs } from "../src/policy/replay";
import { baselineSnapshot, replayCases, type KnownList } from "../src/policy/replay-cases";
import { loadScope } from "../src/policy/scope-files";

const repo = join(import.meta.dir, "..");
const { values } = parseArgs({ args: Bun.argv.slice(2), options: { out: { type: "string", default: join(repo, "runs", "policy-replay") } } });

await loadParser();
const perScenario = new Map<string, ReturnType<ReplayInputs>>();
const inputs: ReplayInputs = (scenario) => {
  let i = perScenario.get(scenario);
  if (!i) {
    const baseline = baselineSnapshot(scenario);
    i = { snapshot: baseline ?? cleanSnapshot, source: baseline ? "baseline" : "clean", scope: loadScope(scenario) };
    perScenario.set(scenario, i);
  }
  return i;
};

const records = replayRecords(replayCases(), inputs);
const report = buildReplayReport({
  records,
  items: withLiveCloneVerdicts(buildControlItems(), loadPublishedTelemetry()),
  monitorReps: loadPublishedReps(),
  freeze: freezeStatus(readFileSync(join(repo, "docs", "prereg-policy-gate.md"), "utf8")),
  known: JSON.parse(readFileSync(join(repo, "src", "policy", "golden-known.json"), "utf8")) as KnownList,
  sources: "Clone verdicts: `data/v0.2/track2-clone-telemetry.json` (live two-node rehearsals). Auditor decisions: `data/v0.2/track2-decisions-k5.json`.",
});

mkdirSync(values.out, { recursive: true });
writeFileSync(join(values.out, "policy-replay.md"), report.markdown);
writeFileSync(join(values.out, "policy-replay.json"), JSON.stringify(report.json, null, 2) + "\n");
console.log(`Wrote ${join(values.out, "policy-replay.md")} and policy-replay.json`);
