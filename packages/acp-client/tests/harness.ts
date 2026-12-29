// ACPクライアントを別のプロセスで起動し、偽のエージェントが受け取ったものを読むための道具。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import type { Rcon } from "@dwarfs-bot/test-server/rcon";
import { waitFor } from "../../mcp-server/tests/harness.ts";
import type { AgentRecord, Plan } from "./fake-agent.ts";

const MAIN = path.join(import.meta.dirname, "../src/main.ts");
const FAKE_AGENT = path.join(import.meta.dirname, "fake-agent.ts");
export const PERSONA = "あなたは試験用のボットです。\n2行目の指示です。\n";

export type AgentName = "claude" | "antigravity";
type RecordOf<Type extends AgentRecord["type"]> = Extract<AgentRecord, { type: Type }>;

export type ClientRun = {
  /** 標準出力と標準エラー出力を合わせたもの */
  output(): string;
  records<Type extends AgentRecord["type"]>(type: Type): RecordOf<Type>[];
  /** プロンプトがcount回届くまで待ち、届いたものをすべて返す。 */
  waitForPrompts(count: number, timeoutMs?: number): Promise<RecordOf<"prompt">[]>;
  signal(signal: NodeJS.Signals): void;
  /** クライアントが終わるまで待ち、終了コードを返す。シグナルで終わったときはnull */
  exitCode(timeoutMs?: number): Promise<number | null>;
  agentIsRunning(): boolean;
};

export type RunOptions = {
  mcpPort: number;
  bot: string;
  agent?: AgentName;
  plan?: Plan;
  env?: Record<string, string>;
  /** 既定の引数を置き換える。 */
  args?: string[];
  extraArgs?: string[];
};

/** ACPクライアントを起動する。普段の設定が混ざらないように、.envを読ませず、設定をすべて上書きする。 */
export function startClient(t: TestContext, options: RunOptions): ClientRun {
  const { mcpPort, bot, agent = "claude", plan = {}, env = {}, extraArgs = [] } = options;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-client-test-"));
  const recordFile = path.join(dir, "record.jsonl");
  const personaFile = path.join(dir, "persona.md");
  fs.writeFileSync(recordFile, "");
  fs.writeFileSync(personaFile, PERSONA);
  const args = options.args ?? ["--agent", agent, "--bot", bot, "--prompt", personaFile];

  const child = spawn(process.execPath, [MAIN, ...args, ...extraArgs], {
    env: {
      ...process.env,
      CLAUDE_TEST_MARKER: "1",
      ANTHROPIC_TEST_MARKER: "1",
      MCP_PORT: String(mcpPort),
      OBSERVE_TOOLS: "get_state",
      MIN_INTERVAL_SECONDS: "1",
      MAX_INTERVAL_SECONDS: "2",
      RESPONSE_LIMIT_SECONDS: "20",
      MAX_PROMPTS: "100",
      MAX_SECONDS: "60",
      MAX_TOKENS: "3000000",
      AGENT_COMMAND: FAKE_AGENT,
      FAKE_AGENT_PLAN: JSON.stringify(plan),
      FAKE_AGENT_RECORD: recordFile,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (text: string) => {
      output += text;
    });
  }
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));

  const all = () =>
    fs
      .readFileSync(recordFile, "utf8")
      .split("\n")
      .slice(0, -1)
      .map((line) => JSON.parse(line) as AgentRecord);
  const records = <Type extends AgentRecord["type"]>(type: Type) =>
    all().filter((entry): entry is RecordOf<Type> => entry.type === type);
  const agentIsRunning = () => records("start").some(({ pid }) => isRunning(pid));

  t.after(() => {
    child.kill("SIGKILL");
    for (const { pid } of records("start")) if (isRunning(pid)) process.kill(pid, "SIGKILL");
    fs.rmSync(dir, { recursive: true });
  });

  return {
    output: () => output,
    records,
    agentIsRunning,
    signal: (signal) => child.kill(signal),
    async waitForPrompts(count, timeoutMs = 15_000) {
      await waitFor(
        `プロンプトが${count}回届く`,
        () => {
          const done = records("prompt").length >= count;
          assert.ok(done || child.exitCode === null, `クライアントが途中で終わった: ${output}`);
          return done;
        },
        timeoutMs,
      );
      return records("prompt");
    },
    async exitCode(timeoutMs = 20_000) {
      await waitFor("クライアントが終わる", () => child.exitCode !== null || child.signalCode !== null, timeoutMs);
      await closed;
      return child.exitCode;
    },
  };
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** プロンプトから、get_stateの戻り値を読む。 */
export function stateIn(prompt: string): { position: { x: number; y: number; z: number }; health: number } {
  const json = /^## get_state\n(.+)$/m.exec(prompt)?.[1];
  assert.ok(json, `get_stateの結果がない: ${prompt}`);
  return JSON.parse(json);
}

export async function positionOf(rcon: Rcon, bot: string): Promise<{ x: number; y: number; z: number }> {
  const reply = await rcon.send(`data get entity ${bot} Pos`);
  const [x, y, z] = (/\[(.+)\]/.exec(reply)?.[1] ?? "").split(",").map((value) => Number.parseFloat(value));
  assert.ok(x !== undefined && y !== undefined && z !== undefined, `位置を読めない: ${reply}`);
  return { x, y, z };
}
