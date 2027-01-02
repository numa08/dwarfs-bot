// ACPクライアントを別のプロセスで起動し、偽のエージェントが受け取ったものを読むための道具。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import type { Rcon } from "@dwarfs-bot/test-server/rcon";
import { waitFor } from "../../mcp-server/tests/harness.ts";
import type { AgentName, AgentRecord, Plan } from "./fake-agent.ts";

const MAIN = path.join(import.meta.dirname, "../src/main.ts");
const FAKE_AGENT = path.join(import.meta.dirname, "fake-agent.ts");
export const PERSONA = "あなたは試験用のボットです。\n2行目の指示です。\n";

type RecordOf<Type extends AgentRecord["type"]> = Extract<AgentRecord, { type: Type }>;

/** 記録のファイル */
export type Log = { file: string; text: string; rows: Record<string, unknown>[] };

export type ClientRun = {
  pid: number | undefined;
  /** 一時フォルダの中の、既定の記録先 */
  logDir: string;
  /** 標準出力と標準エラー出力を合わせたもの */
  output(): string;
  records<Type extends AgentRecord["type"]>(type: Type): RecordOf<Type>[];
  /** 差し込みを含めて、プロンプトがcount回届くまで待ち、届いたものをすべて返す。 */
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
  const logDir = path.join(dir, "logs");
  fs.writeFileSync(recordFile, "");
  fs.writeFileSync(personaFile, PERSONA);
  const args = options.args ?? ["--agent", agent, "--bot", bot, "--prompt", personaFile];

  const child = spawn(process.execPath, [MAIN, ...args, ...extraArgs], {
    env: {
      ...process.env,
      CLAUDE_TEST_MARKER: "1",
      ANTHROPIC_TEST_MARKER: "1",
      MCP_PORT: String(mcpPort),
      START_LIMIT_SECONDS: "20",
      MAX_TOKENS: "3000000",
      AGENT_COMMAND: FAKE_AGENT,
      // 本物の記録に混ざらないようにする。
      HOME: dir,
      LOG_DIR: logDir,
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
  const agentIsRunning = () => records("process").some(({ pid }) => isRunning(pid));

  t.after(() => {
    child.kill("SIGKILL");
    for (const { pid } of records("process")) if (isRunning(pid)) process.kill(pid, "SIGKILL");
    fs.rmSync(dir, { recursive: true });
  });

  return {
    pid: child.pid,
    logDir,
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

/** フォルダの中の記録を、名前の順に、すべてJSONとして読む。 */
export const readLogs = (dir: string): Log[] =>
  fs
    .readdirSync(dir)
    .sort()
    .map((name) => {
      const file = path.join(dir, name);
      const text = fs.readFileSync(file, "utf8");
      assert.ok(text.endsWith("\n"), `行の途中で終わっている: ${text}`);
      const rows = text
        .slice(0, -1)
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      return { file, text, rows };
    });

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** プロンプトに1行に1つずつ書かれた出来事を読む。 */
export const eventsIn = (prompt: string) =>
  prompt.split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);

export type Relay = {
  port: number;
  /** いまのGET /eventsの接続だけを切る。 */
  cutEvents(): void;
  /** trueの間は、GET /eventsにつながせない。 */
  blockEvents(blocked: boolean): void;
  /** GET /eventsにつながった回数 */
  opened(): number;
};

/** クライアントとMCPサーバーの間に置く中継。GET /eventsの接続だけを切るために使う。 */
export async function startRelay(t: TestContext, mcpPort: number): Promise<Relay> {
  const streams = new Set<http.ServerResponse>();
  let blocked = false;
  let opened = 0;
  const server = http.createServer((req, res) => {
    const isEvents = req.url?.startsWith("/events") ?? false;
    if (isEvents && blocked) {
      res.destroy();
      return;
    }
    const upstream = http.request(
      { host: "127.0.0.1", port: mcpPort, path: req.url, method: req.method, headers: req.headers },
      (reply) => {
        if (isEvents && reply.statusCode === 200) {
          opened++;
          streams.add(res);
        }
        res.writeHead(reply.statusCode ?? 502, reply.headers);
        res.flushHeaders();
        reply.on("error", () => res.destroy());
        reply.pipe(res);
      },
    );
    upstream.on("error", () => res.destroy());
    res.on("close", () => {
      streams.delete(res);
      upstream.destroy();
    });
    req.pipe(upstream);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return {
    port: (server.address() as AddressInfo).port,
    cutEvents: () => {
      for (const res of streams) res.destroy();
    },
    blockEvents: (value) => {
      blocked = value;
    },
    opened: () => opened,
  };
}

export async function positionOf(rcon: Rcon, bot: string): Promise<{ x: number; y: number; z: number }> {
  const reply = await rcon.send(`data get entity ${bot} Pos`);
  const [x, y, z] = (/\[(.+)\]/.exec(reply)?.[1] ?? "").split(",").map((value) => Number.parseFloat(value));
  assert.ok(x !== undefined && y !== undefined && z !== undefined, `位置を読めない: ${reply}`);
  return { x, y, z };
}
