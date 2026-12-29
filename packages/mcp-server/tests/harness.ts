// MCPサーバーを別のプロセスで起動し、公式SDKのクライアントから呼ぶための道具。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { join as joinWorld } from "@dwarfs-bot/bot-tools-join";
import { leave as leaveWorld } from "@dwarfs-bot/bot-tools-leave";
import type { TestServer } from "@dwarfs-bot/test-server/connection";
import type { Rcon } from "@dwarfs-bot/test-server/rcon";
import { type CallToolResult, Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

export const BOT_A = "McpTestA";
export const BOT_B = "McpTestB";
/** MCPサーバーを通さずに参加する、ほかのプレイヤー */
export const PLAYER = "McpPlayer";
const LOCALHOST = "127.0.0.1";
const START_LIMIT_MS = 10_000;
const LEAVE_LIMIT_MS = 10_000;
const MAIN = path.join(import.meta.dirname, "../src/main.ts");

export type McpProcess = {
  url: string;
  port: number;
  signal(signal: NodeJS.Signals): void;
  /** プロセスが終わるまで待つ。 */
  exited: Promise<void>;
};

export async function waitFor(what: string, done: () => boolean | Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`時間内に確かめられなかった: ${what}`);
    await sleep(50);
  }
}

export async function players(rcon: Rcon): Promise<string[]> {
  const reply = await rcon.send("list");
  assert.match(reply, /online:/, `listの返答を読めない: ${reply}`);
  return (reply.split("online:")[1] ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "")
    .sort();
}

export async function waitUntilGone(rcon: Rcon, name: string, since = Date.now()): Promise<void> {
  const limit = since + LEAVE_LIMIT_MS - Date.now();
  await waitFor(`${name}がlistからいなくなる`, async () => !(await players(rcon)).includes(name), limit);
}

export async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, LOCALHOST, resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/**
 * MCPサーバーのプロセスを作る。
 * 普段のサーバーに参加しないように、.envを読む`pnpm mcp`は使わず、すべての設定をここで上書きする。
 */
export function spawnServer(server: TestServer, mcpPort: number, env: Record<string, string>) {
  return spawn(process.execPath, [MAIN], {
    env: {
      ...process.env,
      MC_HOST: server.host,
      MC_PORT: String(server.gamePort),
      BOT_IDS: `${BOT_A},${BOT_B}`,
      MCP_PORT: String(mcpPort),
      LEASE_SECONDS: "",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** MCPサーバーを起動し、待ち受けを始めるまで待つ。テストが終わったら止め、ボットがいなくなるのを待つ。 */
export async function startServer(
  t: TestContext,
  server: TestServer,
  rcon: Rcon,
  env: Record<string, string> = {},
): Promise<McpProcess> {
  const port = await freePort();
  const url = `http://${LOCALHOST}:${port}/mcp`;
  const child = spawnServer(server, port, env);
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  t.after(async () => {
    child.kill("SIGKILL");
    await exited;
    await waitUntilGone(rcon, BOT_A);
    await waitUntilGone(rcon, BOT_B);
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => {
    stdout += text;
  });
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    stderr += text;
  });
  await waitFor(
    "MCPサーバーがURLを標準出力に書く",
    () => {
      assert.ok(child.exitCode === null && child.signalCode === null, `MCPサーバーが起動中に終わった: ${stderr}`);
      return stdout.includes(url);
    },
    START_LIMIT_MS,
  );
  return { url, port, signal: (signal) => child.kill(signal), exited };
}

export async function connect(t: TestContext, url: string, fetchLike?: typeof fetch): Promise<Client> {
  const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), fetchLike ? { fetch: fetchLike } : {}));
  t.after(() => client.close());
  return client;
}

function textOf(result: CallToolResult): string {
  assert.equal(result.content.length, 1, "戻り値のテキストが1つではない");
  const [content] = result.content;
  assert.ok(content?.type === "text", "戻り値がテキストではない");
  return content.text;
}

/** ツールを呼び、成功したときの戻り値をJSONとして読む。 */
export async function callOk(client: Client, name: string, args: Record<string, unknown>): Promise<unknown> {
  const result = await client.callTool({ name, arguments: args });
  const text = textOf(result);
  assert.ok(!result.isError, `${name}がエラーを返した: ${text}`);
  assert.equal(result.structuredContent, undefined);
  return JSON.parse(text);
}

/** ツールを呼び、エラーの文を返す。使えるbot_idの名前が文に含まれないことも確かめる。 */
export async function callError(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
  const result = await client.callTool({ name, arguments: args });
  const text = textOf(result);
  assert.ok(result.isError, `${name}がエラーにならなかった: ${text}`);
  for (const bot of [BOT_A, BOT_B]) assert.ok(!text.includes(bot), `エラーの文にBOT_IDSの名前がある: ${text}`);
  return text;
}

export type ApiResponse = { status: number; body: unknown };

/** 参加と退出のAPIを呼ぶ。fetchではHostを変えられないため、node:httpで送る。 */
export function callApi(
  mcpUrl: string,
  path: string,
  body: string,
  { method = "POST", headers = {} }: { method?: string; headers?: Record<string, string> } = {},
): Promise<ApiResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      new URL(path, mcpUrl),
      { method, headers: { "content-type": "application/json", ...headers } },
      (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (chunk: string) => {
          text += chunk;
        });
        res.on("end", () => {
          const isJson = res.headers["content-type"]?.startsWith("application/json");
          resolve({ status: res.statusCode ?? 0, body: isJson ? JSON.parse(text) : text });
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

export const requestJoin = (mcpUrl: string, bot: string) => callApi(mcpUrl, "/join", JSON.stringify({ bot_id: bot }));

/** APIが失敗したことを確かめ、エラーの文を返す。 */
export function errorOf({ status, body }: ApiResponse): string {
  assert.equal(status, 400, `エラーにならなかった: ${JSON.stringify(body)}`);
  const { error } = body as { error: string };
  assert.deepEqual(body, { error });
  assert.match(error, /[ぁ-ん]/, "エラーの文が日本語ではない");
  return error;
}

export async function join(mcpUrl: string, bot: string): Promise<string> {
  const { status, body } = await requestJoin(mcpUrl, bot);
  assert.equal(status, 200, `参加できなかった: ${JSON.stringify(body)}`);
  const { lease_id: lease } = body as { lease_id: string };
  assert.match(lease, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.deepEqual(body, { lease_id: lease });
  return lease;
}

export const requestLeave = (mcpUrl: string, lease: string) =>
  callApi(mcpUrl, "/leave", JSON.stringify({ lease_id: lease }));

export async function leave(mcpUrl: string, lease: string, bot: string): Promise<void> {
  assert.deepEqual(await requestLeave(mcpUrl, lease), { status: 200, body: { bot_id: bot } });
}

/** fetchではHostを変えられないため、クライアントが作ったリクエストを、ヘッダーを変えてnode:httpで送る。 */
export function fetchWithHeaders(headers: Record<string, string>, onStatus: (status: number) => void): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const body = Buffer.from(await request.arrayBuffer());
    if (!body.includes('"tools/call"')) return fetch(input, init);
    return new Promise<Response>((resolve, reject) => {
      const req = http.request(
        request.url,
        { method: request.method, headers: { ...Object.fromEntries(request.headers), ...headers } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            const status = res.statusCode ?? 0;
            onStatus(status);
            const type = res.headers["content-type"] ?? "";
            resolve(new Response(Buffer.concat(chunks), { status, headers: { "content-type": type } }));
          });
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  };
}

export type Player = { chat(text: string): void };

/** ほかのプレイヤーを参加させる。テストが終わったら退出させる。 */
export async function joinPlayer(t: TestContext, server: TestServer): Promise<Player> {
  const player = await joinWorld({ host: server.host, port: server.gamePort, username: PLAYER });
  t.after(() => leaveWorld(player));
  // 参加した直後の発言は、届かないことがある。
  await sleep(1_000);
  return player;
}

export type GameEvent = { type: string; data: Record<string, unknown> };

export type EventStream = {
  /** ここまでに届いた出来事 */
  events: GameEvent[];
  /** コメントの行を含む、届いた文字のすべて */
  raw(): string;
  /** 指定した種類の出来事が届くまで待つ。 */
  waitFor(type: string, timeoutMs?: number): Promise<GameEvent>;
  /** サーバーが応答を終えたか。接続を切られたときはfalseのまま */
  ended(): boolean;
  /** 受け取る側から切る。 */
  cut(): void;
};

/** GET /eventsにつなぐ。200が返り、最初のデータが届くまで待つ。 */
export async function openEvents(t: TestContext, mcpUrl: string, lease: string): Promise<EventStream> {
  const abort = new AbortController();
  t.after(() => abort.abort());
  const response = await fetch(new URL("/events", mcpUrl), { headers: { "lease-id": lease }, signal: abort.signal });
  assert.equal(response.status, 200, `GET /eventsにつなげない: ${response.status}`);
  assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
  assert.ok(response.body);
  const events: GameEvent[] = [];
  let raw = "";
  let ended = false;
  const read = async (body: ReadableStream<Uint8Array>) => {
    let rest = "";
    for await (const chunk of body.pipeThrough(new TextDecoderStream() as TransformStream<Uint8Array, string>)) {
      raw += chunk;
      const blocks = (rest + chunk).split("\n\n");
      rest = blocks.pop() ?? "";
      for (const block of blocks) {
        const type = /^event: ?(.+)$/m.exec(block)?.[1];
        if (type !== undefined) events.push({ type, data: JSON.parse(/^data: ?(.+)$/m.exec(block)?.[1] ?? "") });
      }
    }
    ended = true;
  };
  read(response.body).catch(() => {});
  await waitFor("GET /eventsの最初のデータが届く", () => raw !== "", 3_000);
  return {
    events,
    raw: () => raw,
    ended: () => ended,
    cut: () => abort.abort(),
    async waitFor(type, timeoutMs = 5_000) {
      const find = () => events.find((event) => event.type === type);
      await waitFor(`${type}が届く`, () => find() !== undefined, timeoutMs);
      return find() as GameEvent;
    },
  };
}

/** サーバーが記録した、最後に死亡した場所を読む。 */
export async function lastDeath(rcon: Rcon, bot: string): Promise<{ position: number[]; dimension: string }> {
  const reply = await rcon.send(`data get entity ${bot} LastDeathLocation`);
  const position = /\[I; (.+?)\]/.exec(reply)?.[1]?.split(", ").map(Number);
  const dimension = /dimension: "minecraft:(\w+)"/.exec(reply)?.[1];
  assert.ok(position && dimension, `死亡した場所を読めない: ${reply}`);
  return { position, dimension };
}

/** deathの座標とディメンションが、サーバーの記録と一致することを確かめる。座標は小数を切り捨てて比べる。 */
export async function assertDeathPlace(rcon: Rcon, bot: string, data: Record<string, unknown>): Promise<void> {
  const { x, y, z } = data.position as { x: number; y: number; z: number };
  const actual = { position: [x, y, z].map(Math.floor), dimension: data.dimension };
  assert.deepEqual(actual, await lastDeath(rcon, bot));
}
