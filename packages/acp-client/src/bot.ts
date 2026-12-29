// MCPサーバーのツールの一覧を読み、ボットを参加、退出させる。
import { Client, StreamableHTTPClientTransport, type Tool } from "@modelcontextprotocol/client";

export type Bot = { leaseId: string; leave(): Promise<void> };

/** ツールの一覧を読む。MCPサーバーが起動していなければ、エラーを投げる。 */
export async function readTools(mcpUrl: string): Promise<Tool[]> {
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
  await client.close();
  return tools;
}

export async function joinBot(mcpUrl: string, botId: string): Promise<Bot> {
  const { lease_id: leaseId } = await callApi<{ lease_id: string }>(mcpUrl, "/join", { bot_id: botId });
  return {
    leaseId,
    leave: async () => {
      await callApi(mcpUrl, "/leave", { lease_id: leaseId });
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
