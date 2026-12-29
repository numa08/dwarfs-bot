// MCPサーバーの入口。設定を環境変数から読み、127.0.0.1で待ち受ける。
import { createServer } from "node:http";
import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createLeases } from "./leases.ts";

const INSTRUCTIONS =
  "このサーバーでMinecraftのボットを操作するときは、最初に`join`を呼び、最後に`leave`を呼んでください。`join`が返す`lease_id`を控え、ほかのツールを呼ぶときは必ず渡してください。";

const { MC_HOST, MC_PORT, BOT_IDS } = process.env;
if (!MC_HOST || !MC_PORT || !BOT_IDS) {
  const missing = Object.entries({ MC_HOST, MC_PORT, BOT_IDS }).flatMap(([name, value]) => (value ? [] : [name]));
  console.error(`環境変数が足りないため、起動しませんでした: ${missing.join(", ")}`);
  process.exit(1);
}
const mcpPort = Number(process.env.MCP_PORT || 3000);
/** lease_idの有効期限。参加してからこの秒数がたつと、ボットを退出させる。 */
const leaseExpirySeconds = Number(process.env.LEASE_SECONDS || 300);
/** joinの説明文に書く、有効期限の表示。「5分」など */
const leaseExpiryText = leaseExpirySeconds % 60 === 0 ? `${leaseExpirySeconds / 60}分` : `${leaseExpirySeconds}秒`;

const leases = createLeases({
  host: MC_HOST,
  port: Number(MC_PORT),
  botIds: BOT_IDS.split(",").map((name) => name.trim()),
  leaseExpiryMs: leaseExpirySeconds * 1_000,
});

const jsonResult = (value: Record<string, string>) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
});

const leaseIdSchema = z
  .uuid({ error: "lease_idが正しくありません。joinを呼び、返ってきたlease_idをそのまま渡してください。" })
  .describe("joinが返したlease_id");

function buildServer(): McpServer {
  const server = new McpServer({ name: "dwarfs-bot", version: "0.1.0" }, { instructions: INSTRUCTIONS });
  server.registerTool(
    "join",
    {
      description: `ボットをMinecraftのワールドに参加させ、操作に使うlease_idを返す。ボットは、参加してから${leaseExpiryText}たつと自動で退出し、lease_idは無効になる。`,
      inputSchema: z.object({
        bot_id: z
          .string({ error: "bot_idに、自分に割り当てられたボットの名前を文字列で渡してください。" })
          .describe(
            "自分に割り当てられたボットの名前。分からなければ、推測せずに依頼した人に確かめる。大文字と小文字を区別する。",
          ),
      }),
    },
    async ({ bot_id }) => jsonResult({ lease_id: await leases.join(bot_id) }),
  );
  server.registerTool(
    "leave",
    {
      description: "ボットをワールドから退出させ、退出したボットのbot_idを返す。lease_idは無効になる。",
      inputSchema: z.object({ lease_id: leaseIdSchema }),
    },
    async ({ lease_id }) => jsonResult({ bot_id: await leases.leave(lease_id) }),
  );
  server.registerTool("get_state", { inputSchema: z.object({ lease_id: leaseIdSchema }) }, async () => {
    throw new Error("未実装");
  });
  server.registerTool("say", { inputSchema: z.object({ lease_id: leaseIdSchema, text: z.string() }) }, async () => {
    throw new Error("未実装");
  });
  return server;
}

const validateHost = localhostHostValidation();
const validateOrigin = localhostOriginValidation();
const handle = toNodeHandler(createMcpHandler(buildServer, { legacy: "reject" }));

createServer((req, res) => {
  if (validateHost(req, res) && validateOrigin(req, res)) void handle(req, res);
}).listen(mcpPort, "127.0.0.1", () => {
  console.log(`http://127.0.0.1:${mcpPort}/mcp`);
});
