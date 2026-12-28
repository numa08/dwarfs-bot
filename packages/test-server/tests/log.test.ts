// サーバーのログから、ボットの発言を読めることを確かめる。先に pnpm server start を実行しておく。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import mineflayer from "mineflayer";
import { loadTestServer } from "../src/connection.ts";
import { openServerLog, type ServerLog } from "../src/log.ts";

const NAME = "LogTest";
const TIMEOUT_MS = 5_000;
let bot: mineflayer.Bot;

before(async () => {
  const server = loadTestServer();
  bot = mineflayer.createBot({
    host: server.host,
    port: server.gamePort,
    username: NAME,
    auth: "offline",
    version: "26.1",
  });
  await new Promise<void>((resolve, reject) => {
    bot.once("spawn", resolve);
    bot.once("error", reject);
  });
});
after(() => {
  bot?.quit();
});

async function waitForLine(log: ServerLog, text: string): Promise<string[]> {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    const lines = await log.lines();
    if (lines.some((line) => line.includes(text))) return lines;
    await sleep(100);
  }
  throw new Error(`ログに出なかった: ${text}`);
}

test("ログを開いたあとの発言だけを、発言者の名前とともに読める", async () => {
  const old = `前の発言 ${crypto.randomUUID()}`;
  const first = await openServerLog();
  bot.chat(old);
  await waitForLine(first, old);

  const second = await openServerLog();
  const text = `こんにちは ${crypto.randomUUID()}`;
  bot.chat(text);
  const lines = await waitForLine(second, text);
  assert.equal(lines.filter((line) => line.endsWith(`<${NAME}> ${text}`)).length, 1);
  assert.ok(!lines.some((line) => line.includes(old)), "開く前の発言が混ざっている");
});
