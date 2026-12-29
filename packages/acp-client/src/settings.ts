// 起動時の引数と環境変数を読み、検査する。
import fs from "node:fs";
import { parseArgs } from "node:util";
import { type Service, services } from "./services.ts";

/** Node.jsのタイマーに渡せる最大の秒数。超えると、タイマーがすぐに発火する。 */
const MAX_TIMER_SECONDS = 2_147_483;

export type Settings = {
  service: Service;
  model: string;
  botId: string;
  /** --promptのファイルの中身 */
  persona: string;
  mcpUrl: string;
  observeTools: string[];
  minIntervalMs: number;
  maxIntervalMs: number;
  responseLimitMs: number;
  maxPrompts: number;
  maxMs: number;
  maxTokens: number;
  /** テスト用。エージェントの代わりに起動する実行ファイル */
  agentCommand: string | undefined;
};

/** 誤りがあれば、直し方の分かるエラーを投げる。 */
export function readSettings(argv: string[], env: NodeJS.ProcessEnv): Settings {
  const { values } = parseArgs({
    args: argv,
    options: {
      agent: { type: "string" },
      model: { type: "string" },
      bot: { type: "string" },
      prompt: { type: "string" },
    },
  });
  const names = Object.keys(services).join("か");
  const service = values.agent && Object.hasOwn(services, values.agent) ? services[values.agent] : undefined;
  if (!service) throw new Error(`--agentに、${names}を指定してください。`);
  if (!values.bot) throw new Error("--botに、ボットの名前を指定してください。");
  if (!values.prompt) throw new Error("--promptに、ふるまい方を書いたファイルを指定してください。");

  const minIntervalMs = seconds(env, "MIN_INTERVAL_SECONDS", 2);
  const maxIntervalMs = seconds(env, "MAX_INTERVAL_SECONDS", 10);
  if (maxIntervalMs < minIntervalMs) {
    throw new Error("MAX_INTERVAL_SECONDSを、MIN_INTERVAL_SECONDS以上にしてください。");
  }
  return {
    service,
    model: values.model || service.defaultModel,
    botId: values.bot,
    persona: readPersona(values.prompt),
    mcpUrl: `http://127.0.0.1:${env.MCP_PORT || 3000}/mcp`,
    observeTools: (env.OBSERVE_TOOLS || "get_state,look_around").split(",").map((name) => name.trim()),
    minIntervalMs,
    maxIntervalMs,
    responseLimitMs: seconds(env, "RESPONSE_LIMIT_SECONDS", 120),
    maxPrompts: integer(env, "MAX_PROMPTS", 100, Number.MAX_SAFE_INTEGER),
    maxMs: seconds(env, "MAX_SECONDS", 1_800),
    maxTokens: integer(env, "MAX_TOKENS", 3_000_000, Number.MAX_SAFE_INTEGER),
    agentCommand: env.AGENT_COMMAND || undefined,
  };
}

function readPersona(file: string): string {
  try {
    return fs.readFileSync(file, "utf8").trimEnd();
  } catch (err) {
    throw new Error(`--promptのファイルを読めません: ${file}`, { cause: err });
  }
}

const seconds = (env: NodeJS.ProcessEnv, name: string, fallback: number) =>
  integer(env, name, fallback, MAX_TIMER_SECONDS) * 1_000;

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, max: number): number {
  const value = Number(env[name] || fallback);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${name}を、1以上${max}以下の整数にしてください: ${env[name]}`);
  }
  return value;
}
