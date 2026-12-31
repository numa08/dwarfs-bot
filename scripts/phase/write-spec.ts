import { runPhase } from "./run.ts";

process.exitCode = await runPhase("write-spec", process.argv.slice(2));
