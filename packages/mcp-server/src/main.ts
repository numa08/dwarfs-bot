// MCPサーバーの仮の実装。MCPのリクエストには応答するが、joinとleaveは「未実装」のエラーを返す。
import { createServer } from "node:http";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const port = Number(process.env.MCP_PORT || 3000);

function buildServer(): McpServer {
  const server = new McpServer({ name: "dwarfs-bot", version: "0.1.0" });
  for (const name of ["join", "leave"]) {
    server.registerTool(name, { description: "未実装", inputSchema: z.looseObject({}) }, () => {
      throw new Error("未実装");
    });
  }
  return server;
}

const handle = toNodeHandler(createMcpHandler(buildServer, { legacy: "reject" }));
createServer((req, res) => void handle(req, res)).listen(port, "127.0.0.1", () => {
  console.log(`http://127.0.0.1:${port}/mcp`);
});
