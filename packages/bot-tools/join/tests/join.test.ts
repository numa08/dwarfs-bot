// GOAL.mdの合格条件を確かめる。先に pnpm server start を実行しておく。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import net from "node:net";
import path from "node:path";
import { after, before, type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { connectTestRcon, loadTestServer, type TestServer } from "@dwarfs-bot/test-server/connection";
import { openServerLog } from "@dwarfs-bot/test-server/log";
import type { Rcon } from "@dwarfs-bot/test-server/rcon";
import { resetPlayer, resetWorld, START } from "@dwarfs-bot/test-server/reset";
import type { Bot } from "mineflayer";
import { join } from "../src/join.ts";

const LOCALHOST = "127.0.0.1";
const WAIT_MS = 5_000;
let server: TestServer;
let rcon: Rcon;

before(async () => {
  server = loadTestServer();
  rcon = await connectTestRcon(server);
});
after(() => {
  rcon?.close();
});

/** テスト用サーバーに参加する。テストが終わったら退出させる。 */
async function joinServer(t: TestContext, username: string): Promise<Bot> {
  const bot = await join({ host: server.host, port: server.gamePort, username });
  let connected = true;
  bot.once("end", () => {
    connected = false;
  });
  t.after(async () => {
    // 切断されたあとにquitを呼ぶと、mineflayerのタイマーが残り、テストのプロセスが30秒終わらない。
    if (!connected) return;
    const ended = new Promise<void>((resolve) => bot.once("end", () => resolve()));
    bot.quit();
    await ended;
  });
  return bot;
}

async function players(): Promise<string[]> {
  const reply = await rcon.send("list");
  return (reply.split("online:")[1] ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
}

/** RCONは失敗しても文章を返すだけなので、期待した返答かどうかを確かめる。 */
async function run(command: string, expected: RegExp): Promise<void> {
  assert.match(await rcon.send(command), expected, `RCONのコマンドが失敗した: ${command}`);
}

async function waitFor(what: string, done: () => boolean | Promise<boolean>, timeoutMs = WAIT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`時間内に確かめられなかった: ${what}`);
    await sleep(50);
  }
}

/** joinが失敗することと、エラーの文が日本語で、接続先を含まないことを確かめ、文とかかった時間を返す。 */
async function joinError(options: Parameters<typeof join>[0]): Promise<{ message: string; elapsedMs: number }> {
  const start = performance.now();
  const err = await join(options).then(
    (bot) => {
      bot.quit();
      throw new assert.AssertionError({ message: "エラーにならずに参加した" });
    },
    (reason: unknown) => reason,
  );
  const elapsedMs = performance.now() - start;
  assert.ok(err instanceof Error);
  assert.match(err.message, /[ぁ-ん]/);
  assert.ok(!err.message.includes(options.host), `接続先のアドレスが含まれている: ${err.message}`);
  assert.ok(!err.message.includes(String(options.port)), `接続先のポートが含まれている: ${err.message}`);
  return { message: err.message, elapsedMs };
}

/** Minecraftサーバーの代わりに接続を受け付けるTCPサーバーを動かし、ポートを返す。 */
async function listen(t: TestContext, onConnection: (socket: net.Socket) => void): Promise<number> {
  const sockets = new Set<net.Socket>();
  // 相手が閉じても自分からは閉じないように、allowHalfOpenにする。
  const tcp = net.createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    onConnection(socket);
  });
  await new Promise<void>((resolve) => tcp.listen(0, LOCALHOST, resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    tcp.close();
  });
  return (tcp.address() as net.AddressInfo).port;
}

test("参加すると、Botが返った時点でlistに現れている", async (t) => {
  await joinServer(t, "JoinList");
  assert.deepEqual(await players(), ["JoinList"]);
});

test("banされた名前は理由を示すエラーになり、pardonするとすぐに参加できる", async (t) => {
  const username = "JoinBan";
  // 参加したことのない名前は、banしても参加を拒否できないことがある。
  await joinServer(t, username);
  t.after(() => rcon.send(`pardon ${username}`));
  await run(`ban ${username} 荒らしたため`, /Banned JoinBan/);
  await waitFor("banした名前がlistから消える", async () => !(await players()).includes(username));

  const { message, elapsedMs } = await joinError({ host: server.host, port: server.gamePort, username });
  assert.match(message, /ban/i);
  assert.match(message, /荒らしたため/);
  assert.ok(elapsedMs < 30_000, `${elapsedMs}ミリ秒かかった`);
  assert.deepEqual(await players(), []);

  await run(`pardon ${username}`, /Unbanned/);
  await joinServer(t, username);
  assert.deepEqual(await players(), [username]);
});

test("ホワイトリストにない名前は、それを示すエラーになる", async (t) => {
  t.after(() => rcon.send("whitelist off"));
  await run("whitelist on", /now turned on/);

  const { message } = await joinError({ host: server.host, port: server.gamePort, username: "JoinWhite" });
  assert.match(message, /ホワイトリスト/);
  assert.deepEqual(await players(), []);
});

test("応答しない接続先は制限時間で打ち切り、接続を残さず、同じ名前ですぐに参加できる", async (t) => {
  let accepted = 0;
  let open = 0;
  const port = await listen(t, (socket) => {
    accepted++;
    open++;
    socket.resume();
    // 送信側だけが閉じられたのか、接続全体が閉じられたのかは、書き込まないと区別できない。
    // 接続全体が閉じられていれば、書き込みが失敗してcloseになる。
    let timer: NodeJS.Timeout | undefined;
    socket.on("end", () => {
      timer = setInterval(() => socket.write("\x80"), 100);
    });
    socket.on("close", () => {
      clearInterval(timer);
      open--;
    });
  });
  const username = "JoinSilent";

  const { message, elapsedMs } = await joinError({ host: LOCALHOST, port, username, timeoutMs: 1_000 });
  assert.match(message, /1秒/);
  assert.match(message, /join/);
  assert.ok(elapsedMs >= 990 && elapsedMs <= 3_000, `${elapsedMs}ミリ秒かかった`);
  assert.ok(accepted > 0, "接続していない");
  await waitFor("相手から見た接続が0になる", () => open === 0, 1_000);

  await joinServer(t, username);
  assert.deepEqual(await players(), [username]);
});

test("理由を示さず切断する接続先は、時間切れを待たずにエラーになる", async (t) => {
  const port = await listen(t, (socket) => {
    socket.resume();
    socket.end();
  });
  const { message, elapsedMs } = await joinError({ host: LOCALHOST, port, username: "JoinClosed" });
  assert.match(message, /理由.*示され/);
  assert.ok(elapsedMs < WAIT_MS, `${elapsedMs}ミリ秒かかった`);
});

test("誰も待ち受けていないポートは、時間切れを待たずにエラーになる", async () => {
  const unused = net.createServer();
  await new Promise<void>((resolve) => unused.listen(0, LOCALHOST, resolve));
  const { port } = unused.address() as net.AddressInfo;
  await new Promise<void>((resolve) => unused.close(() => resolve()));

  const { message, elapsedMs } = await joinError({ host: LOCALHOST, port, username: "JoinRefused" });
  assert.match(message, /ECONNREFUSED/);
  assert.ok(elapsedMs < WAIT_MS, `${elapsedMs}ミリ秒かかった`);
});

test("空の名前は、接続せずにエラーになる", async (t) => {
  let accepted = 0;
  const port = await listen(t, () => accepted++);
  const { message } = await joinError({ host: LOCALHOST, port, username: "", timeoutMs: 1_000 });
  assert.match(message, /名前.*空/);
  await sleep(200);
  assert.equal(accepted, 0);
});

test("参加後に通信エラーが起きても、プロセスは動き続け、標準エラー出力に1行書く", async (t) => {
  const username = "JoinReset";
  let toBot: net.Socket | undefined;
  const port = await listen(t, (socket) => {
    toBot = socket;
    const toServer = net.connect(server.gamePort, server.host);
    toServer.on("error", () => {});
    socket.on("close", () => toServer.destroy());
    toServer.on("close", () => socket.destroy());
    socket.pipe(toServer).pipe(socket);
  });

  const script = path.join(import.meta.dirname, "join-process.ts");
  const child = spawn(process.execPath, [script, LOCALHOST, String(port), username]);
  t.after(() => child.kill("SIGKILL"));
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => (stdout += text));
  child.stderr.setEncoding("utf8").on("data", (text: string) => (stderr += text));
  const waitForOutput = (text: string) =>
    waitFor(`子プロセスが「${text}」と書く`, () => {
      assert.equal(child.exitCode, null, `プロセスが終わった: ${stderr}`);
      return stdout.includes(text);
    });

  await waitForOutput("参加");
  assert.deepEqual(await players(), [username]);
  toBot?.resetAndDestroy();
  await waitForOutput("切断");
  await sleep(1_000);

  assert.equal(child.exitCode, null, `プロセスが終わった: ${stderr}`);
  assert.equal(child.signalCode, null);
  const lines = stderr.split("\n").filter((line) => line.includes(username));
  assert.equal(lines.length, 1, `標準エラー出力: ${stderr}`);
  // リセットされた瞬間にボットが書き込んでいると、EPIPEになる。
  assert.match(lines[0] ?? "", /ECONNRESET|EPIPE/);
});

test("死亡しても自動で復活し、同じBotで発言できる", async (t) => {
  const username = "JoinKill";
  const bot = await joinServer(t, username);
  // 参加した直後のkillは、サーバーが成功と返してもボットが死亡しないことがある。
  await sleep(1_000);
  const log = await openServerLog();
  const logged = (text: string) => async () => (await log.lines()).some((line) => line.includes(text));

  await run(`kill ${username}`, /Killed JoinKill/);
  await waitFor("死亡がログに出る", logged(`${username} was killed`));
  await waitFor("体力が20に戻る", async () =>
    /entity data: 20\.0f/.test(await rcon.send(`data get entity ${username} Health`)),
  );

  const message = `復活した ${crypto.randomUUID()}`;
  bot.chat(message);
  await waitFor("発言がログに出る", logged(`<${username}> ${message}`));
});

type Item = { name: string; count: number };
/** 選択スロットと手に持っているもの。slotとselectedはRCON、heldは同じBotの記録から読む。 */
type Hand = { slot: number; selected: Item | undefined; held: Item | undefined };

const LEFT_ITEM: Item = { name: "stone", count: 5 };
const OTHER_ITEM: Item = { name: "dirt", count: 7 };
/** サーバーとボットの間の遅れを見込んで待つ時間。 */
const SYNC_MS = 1_000;

async function readHand(bot: Bot): Promise<Hand> {
  const slotReply = await rcon.send(`data get entity ${bot.username} SelectedItemSlot`);
  const slot = /entity data: (\d+)$/.exec(slotReply)?.[1];
  assert.ok(slot, `RCONで選択スロットを読めなかった: ${slotReply}`);
  const itemReply = await rcon.send(`data get entity ${bot.username} SelectedItem`);
  const name = /\bid: "minecraft:(\w+)"/.exec(itemReply)?.[1];
  const count = /\bcount: (\d+)/.exec(itemReply)?.[1];
  // 手が空のときは、SelectedItemという項目がない。
  if (!name || !count) assert.match(itemReply, /^Found no elements/, "RCONで持っているものを読めなかった");
  return {
    slot: Number(slot),
    selected: name && count ? { name, count: Number(count) } : undefined,
    held: bot.heldItem ? { name: bot.heldItem.name, count: bot.heldItem.count } : undefined,
  };
}

/** 指定したスロットを選び、そのアイテムを持っていることが、RCONとBotの両方で1秒以内に確かめられる。 */
async function assertHandBecomes(bot: Bot, slot: number, item: Item, when: string): Promise<void> {
  const expected: Hand = { slot, selected: item, held: item };
  const deadline = Date.now() + SYNC_MS;
  let hand = await readHand(bot);
  while (!isDeepStrictEqual(hand, expected) && Date.now() < deadline) {
    await sleep(50);
    hand = await readHand(bot);
  }
  assert.deepEqual(hand, expected, when);
}

/** 参加し、地形、体力、持ち物、復活する場所を決まった状態にする。 */
async function joinPrepared(t: TestContext, username: string): Promise<Bot> {
  const bot = await joinServer(t, username);
  // 参加した直後のkillは、サーバーが成功と返してもボットが死亡しないことがある。
  await sleep(1_000);
  await resetWorld(rcon);
  await resetPlayer(rcon, username);
  return bot;
}

async function putInHotbar(username: string, slot: number, { name, count }: Item): Promise<void> {
  await run(`item replace entity ${username} hotbar.${slot} with minecraft:${name} ${count}`, /^Replaced a slot/);
}

async function selectSlot(bot: Bot, slot: number): Promise<void> {
  bot.setQuickBarSlot(slot);
  await waitFor(`選択スロットが${slot}になる`, async () => (await readHand(bot)).slot === slot);
}

async function killAndWaitForRespawn(username: string): Promise<void> {
  const log = await openServerLog();
  await run(`kill ${username}`, /^Killed /);
  await waitFor("死亡がログに出る", async () =>
    (await log.lines()).some((line) => line.includes(`${username} was killed`)),
  );
  await waitFor("体力が20に戻る", async () =>
    /entity data: 20\.0f/.test(await rcon.send(`data get entity ${username} Health`)),
  );
}

/** 左端以外を選んで死亡、復活することを、同じBotのまま2回行う。 */
async function assertLeftSlotAfterRespawns(bot: Bot, { keepInventory }: { keepInventory: boolean }): Promise<void> {
  const { username } = bot;
  for (const [index, slot] of [3, 8].entries()) {
    const round = `${index + 1}回目の復活のあと`;
    const putItems = async () => {
      await putInHotbar(username, 0, LEFT_ITEM);
      await putInHotbar(username, slot, OTHER_ITEM);
    };
    // 死亡で落としたアイテムを復活後に拾うと個数が変わるので、持ち物を空にしておく。
    await rcon.send(`clear ${username}`);
    if (keepInventory) await putItems();
    await selectSlot(bot, slot);
    await killAndWaitForRespawn(username);
    if (!keepInventory) await putItems();

    await assertHandBecomes(bot, 0, LEFT_ITEM, `${round}、左端を選んだ状態でそろっていない`);
    bot.setQuickBarSlot(slot);
    await assertHandBecomes(bot, slot, OTHER_ITEM, `${round}、死亡前と同じ欄を選び直せない`);
  }
}

test("死亡から復活するたびに、選択スロットが左端に戻り、Botの記録とサーバーが一致する", async (t) => {
  await assertLeftSlotAfterRespawns(await joinPrepared(t, "JoinSlot"), { keepInventory: false });
});

test("持ち物が残る設定でも、復活するたびに選択スロットが左端に戻る", async (t) => {
  const bot = await joinPrepared(t, "JoinKeep");
  t.after(() => run("gamerule keep_inventory false", /is now set to: false/));
  await run("gamerule keep_inventory true", /is now set to: true/);
  await assertLeftSlotAfterRespawns(bot, { keepInventory: true });
});

test("ネザーと往復しても、選択スロットと手に持つものは変わらない", async (t) => {
  const username = "JoinNether";
  const bot = await joinPrepared(t, username);
  const slot = 4;
  await putInHotbar(username, 0, LEFT_ITEM);
  await putInHotbar(username, slot, OTHER_ITEM);
  await selectSlot(bot, slot);
  await assertHandBecomes(bot, slot, OTHER_ITEM, "準備の失敗: 移動する前の状態が違う");
  const expected: Hand = { slot, selected: OTHER_ITEM, held: OTHER_ITEM };

  // ネザーは自然に生成された地形なので、埋まったり落ちたりしないように、天井の岩盤の上に立たせる。
  const moves = [
    { dimension: "the_nether", y: 128 },
    { dimension: "overworld", y: START.y },
  ];
  for (const { dimension, y } of moves) {
    let spawned = false;
    bot.once("spawn", () => {
      spawned = true;
    });
    await run(`execute in minecraft:${dimension} run tp ${username} ${START.x} ${y} ${START.z}`, /^Teleported /);
    await sleep(1_000);
    assert.match(await rcon.send(`data get entity ${username} Dimension`), new RegExp(`"minecraft:${dimension}"`));
    assert.deepEqual(await readHand(bot), expected, `${dimension}に移動して1秒後に、手に持つものが変わっている`);
    // mineflayerのspawnイベントは、移動から1秒より遅れて起きることがある。そのあとも変わらないことを確かめる。
    await waitFor(`${dimension}でspawnイベントが起きる`, () => spawned);
    await sleep(SYNC_MS);
    assert.deepEqual(await readHand(bot), expected, `${dimension}に移動したあとに、手に持つものが変わった`);
  }
});
