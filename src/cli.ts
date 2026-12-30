import { runAudit } from "./core.ts";
import { decideRun } from "./run_logic.ts";
import { VERSION } from "./version.ts";

const decision = decideRun(process.argv.slice(2), VERSION);

if (decision.kind === "sync") {
  process.stdout.write(decision.stdout);
  process.stderr.write(decision.stderr);
  process.exitCode = decision.exitCode;
} else {
  process.exitCode = await runAudit(decision.path, decision.fix);
}
