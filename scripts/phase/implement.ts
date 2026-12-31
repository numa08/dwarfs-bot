import { runPhase } from "./run.ts";

process.exitCode = await runPhase("implement", process.argv.slice(2));
