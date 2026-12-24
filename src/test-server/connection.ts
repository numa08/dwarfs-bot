// このworktreeのテスト用サーバーの接続先。scripts/test-server.tsが起動時に.env.testへ書く。
import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { connectRcon, type Rcon } from "../rcon.ts";

export const root = path.join(import.meta.dirname, "../..");
export const envFile = path.join(root, ".env.test");

export type TestServer = { host: string; gamePort: number; rconPort: number; rconPassword: string };

export function loadTestServer(): TestServer {
  if (!fs.existsSync(envFile)) {
    throw new Error("テスト用サーバーが起動していない。pnpm server start で起動する");
  }
  const env = parseEnv(fs.readFileSync(envFile, "utf8"));
  const { TEST_GAME_PORT, TEST_RCON_PORT, TEST_RCON_PASSWORD } = env;
  if (!TEST_GAME_PORT || !TEST_RCON_PORT || !TEST_RCON_PASSWORD) {
    throw new Error(".env.testに足りない項目がある。pnpm server stop のあと start し直す");
  }
  return {
    host: "127.0.0.1",
    gamePort: Number(TEST_GAME_PORT),
    rconPort: Number(TEST_RCON_PORT),
    rconPassword: TEST_RCON_PASSWORD,
  };
}

export function connectTestRcon(server: TestServer = loadTestServer()): Promise<Rcon> {
  return connectRcon({ host: server.host, port: server.rconPort, password: server.rconPassword });
}
