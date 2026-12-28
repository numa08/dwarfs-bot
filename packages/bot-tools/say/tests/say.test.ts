// packages/mcp-server/GOAL.mdの合格条件12、13、15のうち、MCPを通さない部分を確かめる。
// 先に pnpm server start を実行しておく。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { connectTestRcon, loadTestServer } from "@dwarfs-bot/test-server/connection";
import { openServerLog, type ServerLog } from "@dwarfs-bot/test-server/log";
import type { Rcon } from "@dwarfs-bot/test-server/rcon";
import mineflayer from "mineflayer";
import { say } from "../src/say.ts";

const NAME = "SayTest";
const TIMEOUT_MS = 5_000;
/** 9個の発言のあと、目印を送っても連投とみなされなくなるまで待つ時間。 */
const COOLDOWN_MS = 3_000;
let rcon: Rcon;
let bot: mineflayer.Bot;
let log: ServerLog;
let ended: Promise<void>;

before(async () => {
  rcon = await connectTestRcon();
});
after(() => {
  rcon?.close();
});

// 前のテストの発言が連投の判定に影響しないように、テストごとに参加し直す。
beforeEach(async () => {
  const server = loadTestServer();
  bot = mineflayer.createBot({
    host: server.host,
    port: server.gamePort,
    username: NAME,
    auth: "offline",
    version: "26.1",
  });
  // テスト中にサーバーから切断されることもあるので、先に待ち始めておく。
  ended = new Promise<void>((resolve) => bot.once("end", () => resolve()));
  await new Promise<void>((resolve, reject) => {
    bot.once("spawn", resolve);
    bot.once("error", reject);
  });
  log = await openServerLog();
});
afterEach(async () => {
  bot.quit();
  await ended;
});

/**
 * ここまでにログに出たボットの発言を返す。
 * 目印を発言し、それがログに出るまで待つので、先に送った発言はすべて含まれる。目印は返さない。
 */
async function spoken(): Promise<string[]> {
  const marker = `目印 ${crypto.randomUUID()}`;
  bot.chat(marker);
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    const messages = (await log.lines()).flatMap((line) => line.split(`<${NAME}> `).slice(1, 2));
    const end = messages.indexOf(marker);
    if (end !== -1) return messages.slice(0, end);
    await sleep(100);
  }
  throw new Error("目印がログに出なかった");
}

const numbered = (count: number) => Array.from({ length: count }, (_, i) => `${i + 1}個目`);
const digits = (length: number) => Array.from({ length }, (_, i) => i % 10).join("");

const accepted: [name: string, text: string, parts: string[]][] = [
  ["英語の文章", "Hello, world!", ["Hello, world!"]],
  ["日本語の文章", "こんにちは、世界！", ["こんにちは、世界！"]],
  ["途中に/がある文章", "1/2 くらい /time", ["1/2 くらい /time"]],
  ["ちょうど256文字の文章", "あ".repeat(256), ["あ".repeat(256)]],
  ["改行のある文章", "1行目\n2行目\n\n4行目", ["1行目", "2行目", "4行目"]],
  [
    "256文字を超える文章",
    digits(600),
    [digits(600).slice(0, 256), digits(600).slice(256, 512), digits(600).slice(512)],
  ],
  ["改行があり、256文字を超える行もある文章", `1行目\n${"い".repeat(257)}`, ["1行目", "い".repeat(256), "い"]],
  ["改行が\\r\\nや\\rの文章", "1行目\r\n2行目\r3行目", ["1行目", "2行目", "3行目"]],
];
for (const [name, text, parts] of accepted) {
  test(`${name}は、分かれた各部分が順に1回ずつログに出る`, async () => {
    await say(bot, text);
    assert.deepEqual(await spoken(), parts);
  });
}

for (const text of ["", "\n", "\n\n"]) {
  test(`中身のない文章 ${JSON.stringify(text)} は、エラーになり、何も発言しない`, async () => {
    await assert.rejects(say(bot, text), /空/);
    assert.deepEqual(await spoken(), []);
  });
}

test("9個に分かれる文章は、すべての部分が順に1回ずつログに出る", async () => {
  await say(bot, numbered(9).join("\n"));
  await sleep(COOLDOWN_MS);
  assert.deepEqual(await spoken(), numbered(9));
});

const tooMany: [name: string, text: string][] = [
  ["改行で10個に分かれる文章", numbered(10).join("\n")],
  ["長さで10個に分かれる文章", digits(256 * 9 + 1)],
];
for (const [name, text] of tooMany) {
  test(`${name}は、エラーになり、何も発言しない`, async () => {
    await assert.rejects(say(bot, text), /9個/);
    assert.deepEqual(await spoken(), []);
  });
}

const forbidden: [char: string, shown: string][] = [
  ["§", "§"],
  ["\t", "U+0009"],
  ["\0", "U+0000"],
  ["\x1f", "U+001F"],
  ["\x7f", "U+007F"],
];
for (const [char, shown] of forbidden) {
  test(`${shown}を含む文章は、その文字を示すエラーになり、何も発言しない`, async () => {
    await assert.rejects(say(bot, `普通の文章\n前${char}後`), (err: Error) => {
      assert.match(err.message, /その文字は使えません/);
      assert.ok(err.message.includes(shown), `対象の文字が示されていない: ${err.message}`);
      return true;
    });
    assert.deepEqual(await spoken(), []);
  });
}

const COMMAND = "/time set 14000";
const commands: [name: string, text: string][] = [
  ["コマンド", COMMAND],
  ["2行目がコマンドの文章", `普通の文章\n${COMMAND}`],
  ["256文字の直後がコマンドの文章", "あ".repeat(256) + COMMAND],
];
for (const [name, text] of commands) {
  test(`管理者権限があっても、${name}はエラーになり、発言も実行もしない`, async (t) => {
    t.after(() => rcon.send(`deop ${NAME}`));
    await rcon.send(`op ${NAME}`);

    // コマンドを直接送れば時刻が変わることを、先に確かめる。変わらない環境では、このテストに意味がない。
    await rcon.send("time set 1000");
    const time = await rcon.send("time query day");
    bot.chat(COMMAND);
    await spoken();
    assert.notEqual(await rcon.send("time query day"), time, "管理者権限でコマンドを実行できていない");
    await rcon.send("time set 1000");
    log = await openServerLog();

    await assert.rejects(say(bot, text), /コマンド/);
    assert.deepEqual(await spoken(), []);
    assert.equal(await rcon.send("time query day"), time);
  });
}
