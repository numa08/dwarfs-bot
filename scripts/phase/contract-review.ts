import { runPhase } from "./run.ts";

process.exitCode = await runPhase("contract-review", process.argv.slice(2));
