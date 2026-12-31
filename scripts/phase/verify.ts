import { runPhase } from "./run.ts";

process.exitCode = await runPhase("verify", process.argv.slice(2));
