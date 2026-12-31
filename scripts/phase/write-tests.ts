import { runPhase } from "./run.ts";

process.exitCode = await runPhase("write-tests", process.argv.slice(2));
