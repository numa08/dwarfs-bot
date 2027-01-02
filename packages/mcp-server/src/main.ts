// MCPサーバーの入口。設定を環境変数から読み、127.0.0.1で待ち受ける。
import { consumeTool } from "@dwarfs-bot/bot-tools-consume/tool";
import { craftTool } from "@dwarfs-bot/bot-tools-craft/tool";
import { digTool } from "@dwarfs-bot/bot-tools-dig/tool";
import { findBlocksTool } from "@dwarfs-bot/bot-tools-find-blocks/tool";
import { findEntitiesTool } from "@dwarfs-bot/bot-tools-find-entities/tool";
import { findPathTool } from "@dwarfs-bot/bot-tools-find-path/tool";
import { followPathTool } from "@dwarfs-bot/bot-tools-follow-path/tool";
import { getInventoryTool } from "@dwarfs-bot/bot-tools-get-inventory/tool";
import { getStateTool } from "@dwarfs-bot/bot-tools-get-state/tool";
import { holdItemTool } from "@dwarfs-bot/bot-tools-hold-item/tool";
import { lookAroundTool } from "@dwarfs-bot/bot-tools-look-around/tool";
import { placeTool } from "@dwarfs-bot/bot-tools-place/tool";
import { sayTool } from "@dwarfs-bot/bot-tools-say/tool";
import { useDoorTool } from "@dwarfs-bot/bot-tools-use-door/tool";
import { walkTool } from "@dwarfs-bot/bot-tools-walk/tool";
import { serve } from "@hono/node-server";
import { localhostHostValidation, localhostOriginValidation } from "@modelcontextprotocol/hono";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { Hono } from "hono";
import type { z } from "zod";
import { createEventsApi } from "./events.ts";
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
  registerBotTool(server, getInventoryTool);
  registerBotTool(server, sayTool);
  registerBotTool(server, walkTool);
  registerBotTool(server, lookAroundTool);
  registerBotTool(server, digTool);
  registerBotTool(server, placeTool);
  registerBotTool(server, findBlocksTool);
  registerBotTool(server, findEntitiesTool);
  registerBotTool(server, findPathTool);
  registerBotTool(server, holdItemTool);
  registerBotTool(server, consumeTool);
  registerBotTool(server, followPathTool);
  registerBotTool(server, useDoorTool);
  registerBotTool(server, craftTool);
  return server;
}

const mcpHandler = createMcpHandler(buildServer, { legacy: "reject" });
const app = new Hono();
app.use(localhostHostValidation(), localhostOriginValidation());
app.all("/mcp", (c) => mcpHandler.fetch(c.req.raw));
app.route("/", createLifecycleApi(leases));
app.route("/", createEventsApi(leases));

serve({ fetch: app.fetch, port: mcpPort, hostname: "127.0.0.1" }, () => {
  console.log(`http://127.0.0.1:${mcpPort}/mcp`);
});
