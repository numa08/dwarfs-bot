// MCPサーバーの入口。設定を環境変数から読み、127.0.0.1で待ち受ける。
import { createServer } from "node:http";
import { getStateTool } from "@dwarfs-bot/bot-tools-get-state/tool";
import { sayTool } from "@dwarfs-bot/bot-tools-say/tool";
import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { type Bot, createLeases, type LeaseId, leaseIdSchema } from "./leases.ts";
import { createLifecycleApi } from "./lifecycle-api.ts";

const INSTRUCTIONS =
  "このサーバーのツールは、Minecraftのワールドに参加しているボットを操作します。ツールを呼ぶときは、指示された`lease_id`を必ず渡してください。";

const { MC_HOST, MC_PORT, BOT_IDS } = process.env;
if (!MC_HOST || !MC_PORT || !BOT_IDS) {
  const missing = Object.entries({ MC_HOST, MC_PORT, BOT_IDS }).flatMap(([name, value]) => (value ? [] : [name]));
  console.error(`環境変数が足りないため、起動しませんでした: ${missing.join(", ")}`);
  process.exit(1);
}
const mcpPort = Number(process.env.MCP_PORT || 3000);
/** lease_idの有効期限。操作がないままこの秒数がたつと、ボットを退出させる。 */
const leaseExpirySeconds = Number(process.env.LEASE_SECONDS || 300);
/** Node.jsのタイマーに渡せる最大の秒数。超えると、タイマーがすぐに発火する。 */
const MAX_LEASE_SECONDS = 2_147_483;
if (!Number.isInteger(leaseExpirySeconds) || leaseExpirySeconds < 1 || leaseExpirySeconds > MAX_LEASE_SECONDS) {
  console.error(
    `LEASE_SECONDSが1以上${MAX_LEASE_SECONDS}以下の整数ではないため、起動しませんでした: ${process.env.LEASE_SECONDS}`,
  );
  process.exit(1);
}
const leases = createLeases({
  host: MC_HOST,
  port: Number(MC_PORT),
  botIds: BOT_IDS.split(",").map((name) => name.trim()),
  leaseExpiryMs: leaseExpirySeconds * 1_000,
});

const jsonResult = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
});

/** ボットを操作するツールの定義。packages/bot-toolsの各パッケージが公開する。 */
type BotTool<Args> = {
  name: string;
  description: string;
  args: z.ZodObject & z.ZodType<Args>;
  run(bot: Bot, args: Args): unknown;
};

/** ツールの引数にlease_idを足して登録する。lease_idの検査と期限の延長は、leases.operateが行う。 */
function registerBotTool<Args>(server: McpServer, { name, description, args, run }: BotTool<Args>) {
  const inputSchema = args.extend({
    lease_id: leaseIdSchema.describe("指示されたlease_id"),
  });
  server.registerTool(name, { description, inputSchema }, async (input) => {
    // inputSchemaで検査済み。extendした型は推論できないため、ここで付ける。
    const { lease_id, ...toolArgs } = input as Args & { lease_id: LeaseId };
    const { botId, result } = await leases.operate(lease_id, (bot) => run(bot, toolArgs as Args));
    return jsonResult(result === undefined ? { bot_id: botId } : result);
  });
}

function buildServer(): McpServer {
  const server = new McpServer({ name: "dwarfs-bot", version: "0.1.0" }, { instructions: INSTRUCTIONS });
  registerBotTool(server, getStateTool);
  registerBotTool(server, sayTool);
  return server;
}

const validateHost = localhostHostValidation();
const validateOrigin = localhostOriginValidation();
const handleMcp = toNodeHandler(createMcpHandler(buildServer, { legacy: "reject" }));
const handleLifecycle = createLifecycleApi(leases);

createServer((req, res) => {
  if (!validateHost(req, res) || !validateOrigin(req, res)) return;
  const path = req.url?.split("?")[0] ?? "/";
  void (path === "/mcp" ? handleMcp(req, res) : handleLifecycle(path, req, res));
}).listen(mcpPort, "127.0.0.1", () => {
  console.log(`http://127.0.0.1:${mcpPort}/mcp`);
});
