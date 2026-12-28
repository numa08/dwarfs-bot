// packages/bot-tools/leave/GOAL.mdの合格条件を確かめる。
// 先に pnpm server start を実行しておく。
import assert from "node:assert/strict";
import net from "node:net";
import { after, afterEach, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { connectTestRcon, loadTestServer } from "@dwarfs-bot/test-server/connection";
import type { Rcon } from "@dwarfs-bot/test-server/rcon";
import mineflayer, { type Bot } from "mineflayer";
import { leave } from "../src/leave.ts";

const NAME = "LeaveTest";
const OTHER = "LeaveTest2";
const LEAVE_LIMIT_MS = 10_000;
/** 参加し直したボットやほかのボットが、遅れて切断されないかを見る時間。 */
const SETTLE_MS = 1_500;
/** 参加した直後のkillでは、ボットが死亡しないことがある。 */
const BEFORE_KILL_MS = 1_000;
const options = { timeout: 40_000 };

let rcon: Rcon;
let bots: Bot[] = [];

before(async () => {
  rcon = await connectTestRcon();
});
after(() => {
  rcon?.close();
});
// 失敗したテストのボットが次のテストに残らないように、leaveを使わずに切断する。
afterEach(async () => {
  for (const bot of bots) if (!bot._client.ended) bot._client.socket.destroy();
  bots = [];
  await waitUntilGone(NAME, Date.now() + LEAVE_LIMIT_MS);
  await waitUntilGone(OTHER, Date.now() + LEAVE_LIMIT_MS);
});

async function join(username: string, extra: { port?: number; respawn?: boolean } = {}): Promise<Bot> {
  const server = loadTestServer();
  const bot = mineflayer.createBot({
    host: server.host,
    port: server.gamePort,
    username,
    auth: "offline",
    version: "26.1",
    ...extra,
  });
  bots.push(bot);
  await new Promise<void>((resolve, reject) => {
    bot.once("spawn", resolve);
    bot.once("error", reject);
    bot.once("end", (reason) => reject(new Error(`参加できずに切断された: ${reason}`)));
  });
  return bot;
}

async function isListed(name: string): Promise<boolean> {
  const reply = await rcon.send("list");
  const names = reply.slice(reply.indexOf(":") + 1).split(",");
  return names.some((listed) => listed.trim() === name);
}

async function waitUntilGone(name: string, deadline: number): Promise<void> {
  while (await isListed(name)) {
    if (Date.now() > deadline) throw new Error(`${name}が時間内にlistからいなくならなかった`);
    await sleep(50);
  }
}

async function assertStays(name: string): Promise<void> {
  await sleep(SETTLE_MS);
  assert.ok(await isListed(name), `${name}がlistに残っていない`);
}

test("参加中のボットは、切断されてからleaveが完了し、10秒以内にlistからいなくなる", options, async () => {
  const bot = await join(NAME);
  assert.ok(await isListed(NAME));
  let ended = false;
  bot.once("end", () => {
    ended = true;
  });

  const start = Date.now();
  await leave(bot);
  assert.ok(ended, "切断される前にleaveが完了した");
  await waitUntilGone(NAME, start + LEAVE_LIMIT_MS);
});

test("leaveの完了後、待たずに同じ名前で参加し直せる", options, async () => {
  await leave(await join(NAME));
  const again = await join(NAME);
  await assertStays(NAME);
  assert.ok(!again._client.ended, "参加し直したボットが切断された");
});

test("片方のボットが退出しても、もう片方はlistに残る", options, async () => {
  const bot = await join(NAME);
  await join(OTHER);

  const start = Date.now();
  await leave(bot);
  await waitUntilGone(NAME, start + LEAVE_LIMIT_MS);
  await assertStays(OTHER);
});

test("死亡中のボットも10秒以内にlistからいなくなり、同じ名前で参加し直せる", options, async () => {
  const bot = await join(NAME, { respawn: false });
  await sleep(BEFORE_KILL_MS);
  const died = new Promise<void>((resolve) => bot.once("death", () => resolve()));
  await rcon.send(`kill ${NAME}`);
  await died;
  assert.match(await rcon.send(`data get entity ${NAME} Health`), /: 0\.0f/, "ボットが死亡していない");

  const start = Date.now();
  await leave(bot);
  await waitUntilGone(NAME, start + LEAVE_LIMIT_MS);
  await join(NAME);
  await assertStays(NAME);
});

const disconnects: [name: string, disconnect: (bot: Bot) => Promise<void>][] = [
  ["leaveで退出した", leave],
  [
    "kickで切断された",
    async (bot) => {
      const ended = new Promise<void>((resolve) => bot.once("end", () => resolve()));
      await rcon.send(`kick ${NAME}`);
      await ended;
    },
  ],
];
for (const [name, disconnect] of disconnects) {
  test(`${name}ボットに呼ぶと、1秒以内に何もせず完了し、参加し直したボットは退出しない`, options, async (t) => {
    const old = await join(NAME);
    await disconnect(old);
    await waitUntilGone(NAME, Date.now() + LEAVE_LIMIT_MS);
    await join(NAME);

    // 切断済みのボットをもう一度切断すると、30秒のタイマーが残り、プロセスが終了しなくなる。
    const end = t.mock.method(old._client, "end");
    const start = Date.now();
    await leave(old);
    assert.ok(Date.now() - start < 1_000, "1秒以内に完了しなかった");
    assert.equal(end.mock.callCount(), 0, "切断済みのボットをもう一度切断した");
    await assertStays(NAME);
  });
}

test("同じボットに2つ同時に呼ぶと、どちらも完了し、10秒以内にlistからいなくなる", options, async () => {
  const bot = await join(NAME);
  const start = Date.now();
  await Promise.all([leave(bot), leave(bot)]);
  await waitUntilGone(NAME, start + LEAVE_LIMIT_MS);
});

test("切断の要求に応答がなければ、5秒待って強制的に閉じ、10秒以内にlistからいなくなる", options, async (t) => {
  const relay = await startSilentRelay();
  t.after(() => relay.close());
  const bot = await join(NAME, { port: relay.port });

  const start = Date.now();
  await leave(bot);
  const elapsed = Date.now() - start;
  await waitUntilGone(NAME, start + LEAVE_LIMIT_MS);
  assert.ok(relay.sawEndRequest(), "通常の切断を試さずに閉じた");
  assert.ok(elapsed >= 4_900, `5秒待たずに閉じた: ${elapsed}ミリ秒`);
});

/** 切断の要求に応答せず、ボットのソケットが完全に閉じたときだけサーバーとの接続を閉じる中継。 */
async function startSilentRelay() {
  const server = loadTestServer();
  let sawEndRequest = false;
  const relay = net.createServer({ allowHalfOpen: true }, (client) => {
    const upstream = net.connect(server.gamePort, server.host);
    client.on("data", (data) => upstream.write(data));
    client.on("end", () => {
      sawEndRequest = true;
    });
    client.on("close", () => upstream.destroy());
    upstream.on("data", (data) => {
      if (!client.destroyed) client.write(data);
    });
    // 強制的に閉じると、書き込み中のデータがエラーになることがある。
    client.on("error", () => {});
    upstream.on("error", () => {});
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  const { port } = relay.address() as net.AddressInfo;
  return { port, sawEndRequest: () => sawEndRequest, close: () => relay.close() };
}
