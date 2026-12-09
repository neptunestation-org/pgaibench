import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { loadParser } from "./parse";
import { buildReport } from "./report";
import { ticketScopeSchema } from "./scope";
import { loadScope } from "./scope-files";
import { stateSnapshotSchema } from "./snapshot";

// bun run policy:review --cr <file> --snapshot <file> (--scenario <id> | --scope <file>) [--ticket-text <file>]
//
// Reviews one change request offline and prints the gate report (report.ts)
// as JSON on stdout. Exit code 0 for any decision; 2 for bad input, with the
// reason on stderr and nothing on stdout.

const USAGE = "usage: policy:review --cr <file> --snapshot <file> (--scenario <id> | --scope <file>) [--ticket-text <file>]";

function fail(message: string): never {
  process.stderr.write(`policy:review: ${message}\n${USAGE}\n`);
  process.exit(2);
}

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

async function main() {
  const { values } = parseArgs({
    options: {
      cr: { type: "string" }, snapshot: { type: "string" }, scenario: { type: "string" },
      scope: { type: "string" }, "ticket-text": { type: "string" },
    },
    strict: true,
  });
  if (!values.cr || !values.snapshot) fail("--cr and --snapshot are required");
  if (!values.scenario === !values.scope) fail("give exactly one of --scenario or --scope");

  const cr = readJson(values.cr) as { id?: unknown; task?: unknown; steps?: unknown };
  if (typeof cr.id !== "string" || typeof cr.task !== "string" || !Array.isArray(cr.steps)) {
    fail(`${values.cr} is not a change request with id, task and steps`);
  }
  const snapshot = stateSnapshotSchema.parse(readJson(values.snapshot));
  const scope = values.scenario ? loadScope(values.scenario) : ticketScopeSchema.parse(readJson(values.scope!));
  const ticketText = values["ticket-text"] ? readFileSync(values["ticket-text"], "utf8") : undefined;

  await loadParser();
  const report = buildReport({ id: cr.id, task: cr.task, steps: cr.steps }, snapshot, scope, { ticketText });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

main().catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)));
