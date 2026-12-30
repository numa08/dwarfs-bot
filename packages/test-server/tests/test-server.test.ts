// テスト用サーバーが毎回同じ状態に戻ることを確かめる。先に pnpm server start を実行しておく。
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import mineflayer from "mineflayer";
import { connectTestRcon, loadTestServer } from "../src/connection.ts";
import type { Rcon } from "../src/rcon.ts";
import { resetPlayer, resetWorld } from "../src/reset.ts";

const NAME = "ResetTest";
let rcon: Rcon;
let bot: mineflayer.Bot;

before(async () => {
  const server = loadTestServer();
  rcon = await connectTestRcon(server);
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
  rcon?.close();
});
beforeEach(async () => {
  await resetWorld(rcon);
  await resetPlayer(rcon, NAME);
});

async function snapshot(): Promise<Record<string, string>> {
  const commands = [
    ...[
      "Pos",
      "Health",
      "foodLevel",
      "foodSaturationLevel",
      "Inventory",
      "XpLevel",
      "XpP",
      "playerGameType",
      "active_effects",
    ].map((key) => `data get entity ${NAME} ${key}`),
    "time query day",
    "execute if entity @e[type=!minecraft:player]",
    "execute if block 3 -60 3 minecraft:air",
    "execute if block 4 -60 4 minecraft:air",
    "execute if block 5 -61 5 minecraft:grass_block",
    "execute if block 5 -63 5 minecraft:dirt",
    "execute if block 47 -29 47 minecraft:air",
    "execute if block -48 -61 -48 minecraft:grass_block",
  ];
  const result: Record<string, string> = {};
  for (const command of commands) result[command] = await rcon.send(command);
  return result;
}

async function makeMess(): Promise<void> {
  for (const command of [
    'setblock 3 -60 3 minecraft:chest{Items:[{Slot:0b,id:"minecraft:dirt",count:5}]}',
    "setblock 4 -60 4 minecraft:water",
    "fill 5 -63 5 5 -61 5 minecraft:air",
    "setblock 47 -29 47 minecraft:oak_planks",
    "setblock -48 -61 -48 minecraft:oak_log",
    "summon minecraft:pig 6 -60 6",
    "time set 14000",
    "weather thunder",
    `give ${NAME} minecraft:diamond 3`,
    `item replace entity ${NAME} armor.head with minecraft:iron_helmet`,
    `xp add ${NAME} 5 levels`,
    `effect give ${NAME} minecraft:hunger 60 255`,
    `effect give ${NAME} minecraft:slowness 60 1`,
    `tp ${NAME} 20.5 -60 20.5`,
    `damage ${NAME} 7`,
  ]) {
    await rcon.send(command);
  }
  await sleep(4000); // 満腹度の余り（隠し満腹度）が尽きて、空腹が減り始めるまで待つ
}

test("草の広がりや作物の成長が止まっている", async () => {
  assert.match(await rcon.send("gamerule random_tick_speed"), /: 0$/);
});

test("散らかしたあとでも、毎回同じ状態に戻る", async () => {
  const clean = await snapshot();
  for (let i = 1; i <= 3; i++) {
    await makeMess();
    const messy = await snapshot();
    const unchanged = Object.keys(clean).filter((key) => messy[key] === clean[key]);
    assert.deepEqual(
      unchanged,
      [`data get entity ${NAME} XpP`, `data get entity ${NAME} playerGameType`],
      `${i}回目: 散らかせていない項目がある`,
    );

    assert.ok((await resetWorld(rcon)) > 0);
    await resetPlayer(rcon, NAME);
    assert.deepEqual(await snapshot(), clean, `${i}回目`);
    assert.equal(await resetWorld(rcon), 0, "戻したあとに変わったブロックが残っている");
  }
});

test("ボットが掘ったブロックが元に戻る", async () => {
  const block = bot.blockAt(bot.entity.position.offset(1, -1, 0));
  assert.equal(block?.name, "grass_block");
  await bot.dig(block);
  const { x, y, z } = block.position;
  await sleep(500); // bot.digが終わってからサーバーに反映されるまで、少し遅れる
  assert.match(await rcon.send(`execute if block ${x} ${y} ${z} minecraft:air`), /Test passed/);
  assert.equal(await resetWorld(rcon), 1);
  assert.match(await rcon.send(`execute if block ${x} ${y} ${z} minecraft:grass_block`), /Test passed/);
});

test("死亡したあとでも戻る", async () => {
  const died = new Promise<void>((resolve) => bot.once("death", resolve));
  await rcon.send(`kill ${NAME}`);
  await died;
  await resetPlayer(rcon, NAME);
});

test("燃えていても、火が消えて体力が戻るまで待つ", async () => {
  await rcon.send("setblock 0 -60 0 minecraft:lava");
  await sleep(1500);
  await resetWorld(rcon);
  assert.doesNotMatch(await rcon.send(`data get entity ${NAME} Fire`), /: (-\d+|0)s$/);
  await resetPlayer(rcon, NAME);
});
