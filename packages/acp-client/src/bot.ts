// MCPサーバーを通して、ボットを参加、退出させ、状態を読む。
import { Client, StreamableHTTPClientTransport, type Tool } from "@modelcontextprotocol/client";

export type BotServer = {
  tools: Tool[];
  join(botId: string): Promise<Bot>;
  close(): Promise<void>;
};

export type Bot = {
  leaseId: string;
  /** 状態を読むツールを呼び、送る文章にする。すべてのツールが失敗したら、エラーを投げる。 */
  observe(toolNames: string[]): Promise<string>;
  leave(): Promise<void>;
};

export async function connectBotServer(mcpUrl: string): Promise<BotServer> {
  const client = new Client(
    { name: "dwarfs-bot-acp-client", version: "0.1.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl)));
  } catch (err) {
    throw new Error(`MCPサーバーに接続できません（${mcpUrl}）。pnpm mcpで起動しているかを確かめてください。`, {
      cause: err,
    });
  }
  const { tools } = await client.listTools();

  return {
    tools,
    close: () => client.close(),
    async join(botId) {
      const { lease_id: leaseId } = await callApi<{ lease_id: string }>(mcpUrl, "/join", { bot_id: botId });
      return {
        leaseId,
        observe: (toolNames) => observe(client, leaseId, toolNames),
        leave: async () => {
          await callApi(mcpUrl, "/leave", { lease_id: leaseId });
        },
      };
    },
  };
}

async function callApi<Body>(mcpUrl: string, path: string, body: unknown): Promise<Body> {
  const response = await fetch(new URL(path, mcpUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const reply = await response.json();
  if (!response.ok) throw new Error((reply as { error: string }).error);
  return reply as Body;
}

async function observe(client: Client, leaseId: string, toolNames: string[]): Promise<string> {
  const results = await Promise.all(
    toolNames.map(async (name) => {
      const { content, isError } = await client.callTool({ name, arguments: { lease_id: leaseId } });
      const text = content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
      return { name, text, failed: isError === true };
    }),
  );
  if (results.every(({ failed }) => failed)) {
    throw new Error(`ボットの状態を読めません。サーバーから切断されたとみなします: ${results[0]?.text}`);
  }
  return results.map(({ name, text }) => `## ${name}\n${text}`).join("\n\n");
}
