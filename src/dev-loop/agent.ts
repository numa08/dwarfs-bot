// 実装担当（claude -p）を1回動かし、時間とトークンの上限を見張る。
import fs from "node:fs";
import path from "node:path";
import { startGroup } from "./process.ts";

const ARGS = [
  "-p",
  "--model",
  "sonnet",
  "--output-format",
  "stream-json",
  "--verbose",
  "--tools",
  "Read,Edit,Write,Glob,Grep",
  "--strict-mcp-config",
  "--permission-mode",
  "acceptEdits",
];

export type AgentStop = {
  reason: "agent_timeout" | "agent_tokens" | "total_tokens" | "agent_error";
  detail: string;
};

type Options = {
  root: string;
  prompt: string;
  /** 出力を残すファイルの、拡張子を除いた場所。 */
  log: string;
  timeoutMs: number;
  maxTokens: number;
  maxTotalTokens: number;
  /** 前の回までのトークン。 */
  usedTokens: number;
  redact(text: string): string;
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** 応答の行なら、メッセージのIDと、キャッシュの読み込みを除いたトークン。 */
function usageOf(line: string): { id: string; tokens: number } | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isObject(value) || value.type !== "assistant" || !isObject(value.message)) return null;
  const { id, usage } = value.message;
  if (typeof id !== "string" || !isObject(usage)) return null;
  const count = (key: string) => Number(usage[key] ?? 0) || 0;
  const tokens = count("input_tokens") + count("output_tokens") + count("cache_creation_input_tokens");
  return { id, tokens };
}

export async function runAgent(options: Options): Promise<{ tokens: number; stop: AgentStop | null }> {
  const { root, prompt, log, timeoutMs, maxTokens, maxTotalTokens, usedTokens, redact } = options;
  const messages = new Map<string, number>();
  let tokens = 0;
  let stop: AgentStop | null = null;
  let kill = () => {};
  let rest = "";
  let errors = "";
  const save = (text: string) => fs.appendFileSync(`${log}.jsonl`, redact(text));
  const halt = (reason: AgentStop["reason"], detail: string) => {
    if (stop) return;
    stop = { reason, detail };
    kill();
  };

  const read = (line: string) => {
    save(`${line}\n`);
    const usage = usageOf(line);
    if (!usage) return;
    // 同じメッセージは1回だけ数える。
    const before = messages.get(usage.id) ?? 0;
    if (usage.tokens <= before) return;
    messages.set(usage.id, usage.tokens);
    tokens += usage.tokens - before;
    if (tokens > maxTokens) halt("agent_tokens", `実装担当の1回のトークンの上限(${maxTokens})を超えた`);
    else if (usedTokens + tokens > maxTotalTokens) {
      halt("total_tokens", `全体のトークンの上限(${maxTotalTokens})を超えた`);
    }
  };

  const agent = process.env.DEV_LOOP_AGENT || "claude";
  const child = startGroup(agent, ARGS, {
    cwd: path.resolve(root),
    input: prompt,
    onStdout(chunk) {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) read(line);
    },
    onStderr(chunk) {
      errors += chunk;
    },
  });
  kill = child.kill;
  const timer = setTimeout(() => halt("agent_timeout", `実装担当の時間の上限(${timeoutMs}ms)を超えた`), timeoutMs);
  const { code, signal, error } = await child.done;
  clearTimeout(timer);

  // 止めたときの途中の行は、パスワードが半分だけ残ることがあるので捨てる。
  if (rest && !stop) read(rest);
  fs.writeFileSync(`${log}.stderr.txt`, redact(errors));
  if (error) halt("agent_error", `実装担当を起動できない: ${error.message}`);
  else if (code !== 0) {
    halt("agent_error", `実装担当が異常終了した: ${signal ?? code}\n${redact(errors).slice(-2000)}`);
  }
  return { tokens, stop };
}
