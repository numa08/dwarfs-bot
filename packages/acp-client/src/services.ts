// エージェントのサービスごとに違うところ。送信の繰り返しや終了の処理は、ここには書かない。
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { InitializeResponse, NewSessionRequest } from "@agentclientprotocol/sdk/unstable";
import type { Tool } from "@modelcontextprotocol/client";
import { antigravityTokenMeter, claudeTokenMeter, type TokenMeter } from "./tokens.ts";

/** エージェントに渡すときの、MCPサーバーの名前 */
export const MCP_SERVER_NAME = "minecraft";

export type Command = { file: string; args: string[]; env?: Record<string, string> };

/** エージェントが送ってくるツールの呼び出し。サービス独自の項目を含む。 */
export type ToolCall = {
  title?: string | null;
  name?: unknown;
  rawInput?: unknown;
  _meta?: Record<string, unknown> | null;
};

/**
 * ツールの名前と、使わせてよいかどうか。botは、このMCPサーバーのツール。
 * unlistedは、使えるツールの一覧になければ、実在しないツールの呼び出しかもしれないもの。
 */
export type ToolUse = { name: string; kind: "bot" | "harmless" | "forbidden" | "unlisted" };

export type LaunchInput = { instructions: string; tools: Tool[]; model: string };

/** 1回の起動で使う設定 */
export type Launch = {
  /** 起動する前に、作業フォルダに書くファイル。キーは相対パス */
  files: Record<string, string>;
  /** session/newに足す項目 */
  session: Partial<NewSessionRequest>;
  /** session/set_modelで選ぶモデル */
  setModel?: string;
  /** 最初のプロンプトを送る前の確認。ツールを使わずに、answerを含む返答をしなければならない。 */
  check?: { prompt: string; answer: string; failure: string };
};

export type Service = {
  defaultModel: string;
  /** 起動するコマンド。overrideは、テスト用の偽のエージェント */
  command(override: string | undefined): Command;
  launch(input: LaunchInput): Launch;
  /** 必要な機能がなければ、エラーを投げる。 */
  assertCapable(response: InitializeResponse): void;
  toolUse(call: ToolCall): ToolUse;
  /**
   * 応答の途中に、文章を差し込む方法。
   * steeringは、専用の要求で差し込む。promptは、次のsession/promptを送る。前の応答はすぐに終わり、行動は次の応答として続く。
   */
  interjection: "steering" | "prompt";
  createTokenMeter(): TokenMeter;
};

const claude: Service = {
  defaultModel: "haiku",
  command(override) {
    if (override) return { file: override, args: [] };
    // パッケージのexportsに起動用のファイルがないため、package.jsonの場所から探す。
    const manifest = fileURLToPath(import.meta.resolve("@agentclientprotocol/claude-agent-acp/package.json"));
    return {
      file: process.execPath,
      args: [path.join(path.dirname(manifest), "dist/index.js")],
      env: { CLAUDE_CODE_EXECUTABLE: findExecutable("claude") },
    };
  },
  launch: ({ instructions, model }) => ({
    files: {},
    session: {
      systemPrompt: { mode: "override", content: [{ type: "text", text: instructions }] },
      _meta: {
        claudeCode: {
          // 応答の始めに、使えるツールの一覧を、会話の要約のあとに、その前後のトークン数を知らせるように頼む。
          emitRawSDKMessages: [
            { type: "system", subtype: "init" },
            { type: "system", subtype: "compact_boundary" },
          ],
          options: {
            model,
            tools: [],
            settingSources: [],
            strictMcpConfig: true,
            persistSession: false,
            allowedTools: [`mcp__${MCP_SERVER_NAME}`],
          },
        },
      },
    },
  }),
  assertCapable({ agentCapabilities, _meta }) {
    if (!agentCapabilities?.sessionCapabilities?.systemPrompt?.mode?.override) {
      throw new Error("エージェントが、システムプロンプトの置き換えに対応していません。");
    }
    if (!(_meta?.steering as { supported?: boolean } | undefined)?.supported) {
      throw new Error("エージェントが、応答の途中での差し込みに対応していません。");
    }
  },
  toolUse({ title, _meta }) {
    const { toolName } = (_meta?.claudeCode ?? {}) as { toolName?: unknown };
    if (typeof toolName !== "string" || !toolName) return { name: title ?? "不明", kind: "forbidden" };
    const prefix = `mcp__${MCP_SERVER_NAME}__`;
    return toolName.startsWith(prefix)
      ? { name: toolName.slice(prefix.length), kind: "bot" }
      : { name: toolName, kind: "unlisted" };
  },
  interjection: "steering",
  createTokenMeter: claudeTokenMeter,
};

/**
 * claudeが実在しないツールを呼んだときの、エラーの文。
 * 消してある組み込みツールでは、途中に説明が付くので、全体が一致するかどうかで見分ける。
 */
export const missingToolError = (name: string) =>
  `<tool_use_error>Error: No such tool available: ${name}</tool_use_error>`;

/** 消せないが、このMCPサーバーでは害のないツール */
const ANTIGRAVITY_HARMLESS = ["list_resources", "read_resource", "manage_task"];

const antigravity: Service = {
  defaultModel: "gemini-4-hydrogen-low",
  command: (override) => ({ file: override ?? findExecutable("agy"), args: ["acp", "--agent", "minecraft"] }),
  launch({ instructions, tools, model }) {
    const passphrase = randomUUID();
    return {
      files: { ".agents/agents/minecraft.md": antigravityDefinition(instructions, tools, passphrase) },
      session: {},
      setModel: model,
      // 定義に誤りがあると、agyはエラーを出さず、すべての組み込みツールが使える状態で動く。
      check: {
        prompt: "確認です。システムプロンプトにある合言葉だけを答えてください。ツールは使わないでください。",
        answer: passphrase,
        failure: "エージェント定義が読み込まれたことを、合言葉で確かめられませんでした。",
      },
    };
  },
  assertCapable() {},
  toolUse({ title, name, rawInput }) {
    if (name === "call_mcp_tool") {
      const { ServerName, ToolName } = (rawInput ?? {}) as { ServerName?: unknown; ToolName?: unknown };
      return ServerName === MCP_SERVER_NAME
        ? { name: String(ToolName), kind: "bot" }
        : { name: `${ServerName}/${ToolName}`, kind: "forbidden" };
    }
    if (typeof name !== "string") return { name: title ?? "不明", kind: "forbidden" };
    return { name, kind: ANTIGRAVITY_HARMLESS.includes(name) ? "harmless" : "forbidden" };
  },
  interjection: "prompt",
  createTokenMeter: antigravityTokenMeter,
};

function antigravityDefinition(instructions: string, tools: Tool[], passphrase: string): string {
  const toolList = tools.map(
    ({ name, description, inputSchema }) =>
      `### ${name}\n\n${description ?? ""}\n\n引数: ${JSON.stringify(inputSchema)}`,
  );
  return `---
name: minecraft
description: Minecraftのボットを動かす
tools: []
mainAgent: true
subagent: false
excludeDefaultComponents: true
---
${instructions}

## ツールの呼び方

ツールは、\`call_mcp_tool\`で呼びます。\`ServerName\`は必ず\`${MCP_SERVER_NAME}\`、\`ToolName\`は下の見出しの名前、\`Arguments\`は「引数」のJSON Schemaに合うオブジェクトです。

${toolList.join("\n\n")}

確認の合言葉は「${passphrase}」です。
`;
}

export const services: Record<string, Service> = { claude, antigravity };

function findExecutable(name: string): string {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const file = path.join(dir, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return file;
    } catch {
      // 次のフォルダを探す。
    }
  }
  throw new Error(`${name}コマンドが見つかりません。インストールして、PATHを通してください。`);
}
