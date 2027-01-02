// 起動時の引数と環境変数を読み、検査する。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { checkLogDir } from "./log.ts";
import { type Service, services } from "./services.ts";

/** Node.jsのタイマーに渡せる最大の秒数。超えると、タイマーがすぐに発火する。 */
const MAX_TIMER_SECONDS = 2_147_483;

export type Settings = {
  /** --agentの値 */
  agentName: string;
  service: Service;
  model: string;
  botId: string;
  /** --promptのファイルの中身 */
  persona: string;
  mcpUrl: string;
  /** エージェントを起動してから、最初のプロンプトを送れるようになるまで待つ時間 */
  startLimitMs: number;
  maxTokens: number;
  /** 記録のファイルを置くフォルダ */
  logDir: string;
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
  const agentName = values.agent ?? "";
  const service = Object.hasOwn(services, agentName) ? services[agentName] : undefined;
  if (!service) throw new Error(`--agentに、${names}を指定してください。`);
  if (!values.bot) throw new Error("--botに、ボットの名前を指定してください。");
  if (!values.prompt) throw new Error("--promptに、ふるまい方を書いたファイルを指定してください。");
  const logDir = path.normalize(env.LOG_DIR || path.join(os.homedir(), ".local/share/dwarfs-bot", values.bot, "logs"));
  checkLogDir(logDir);

  return {
    agentName,
    service,
    model: values.model || service.defaultModel,
    botId: values.bot,
    persona: readPersona(values.prompt),
    mcpUrl: `http://127.0.0.1:${env.MCP_PORT || 3000}/mcp`,
    startLimitMs: integer(env, "START_LIMIT_SECONDS", 60, MAX_TIMER_SECONDS) * 1_000,
    maxTokens: integer(env, "MAX_TOKENS", 3_000_000, Number.MAX_SAFE_INTEGER),
    logDir,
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

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, max: number): number {
  const value = Number(env[name] || fallback);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${name}を、1以上${max}以下の整数にしてください: ${env[name]}`);
  }
  return value;
}
