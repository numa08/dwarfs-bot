// packages/bot-tools/get-state/GOAL.mdの合格条件を確かめる。
// 先に pnpm server start を実行しておく。
import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { connectTestRcon, loadTestServer } from "@dwarfs-bot/test-server/connection";
import type { Rcon } from "@dwarfs-bot/test-server/rcon";
import { resetPlayer } from "@dwarfs-bot/test-server/reset";
import mineflayer, { type Bot } from "mineflayer";
import { type BotState, getState, type ItemCount } from "../src/get-state.ts";

const NAME = "StateTest";
const OTHER = "StateTest2";
/** 値を変えてから、getStateの値がRCONの値と一致するまで待つ時間。 */
const MATCH_LIMIT_MS = 1_000;
/** RCONで行った準備が、サーバーに反映されるまで待つ時間。 */
const SETUP_LIMIT_MS = 10_000;
/** 参加した直後のkillでは、ボットが死亡しないことがある。 */
const AFTER_JOIN_MS = 1_000;
const options = { timeout: 40_000 };

let rcon: Rcon;
let bots: Bot[] = [];

before(async () => {
  rcon = await connectTestRcon();
});
after(() => {
  rcon?.close();
});
afterEach(async () => {
  for (const bot of bots) if (!bot._client.ended) bot._client.socket.destroy();
  bots = [];
  await waitUntilGone(NAME);
  await waitUntilGone(OTHER);
});

async function join(username: string, extra: { respawn?: boolean } = {}): Promise<Bot> {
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

/** 参加し、前のテストで変わった体力や持ち物を元に戻す。 */
async function joinFresh(username: string, extra: { respawn?: boolean } = {}): Promise<Bot> {
  const bot = await join(username, extra);
  await sleep(AFTER_JOIN_MS);
  // 前のテストで死亡したときに落ちたアイテムを、拾わないようにする。
  await run("kill @e[type=minecraft:item]", /^(Killed|No entity was found)/);
  await resetPlayer(rcon, username);
  // 回復の効果が残っていると、このあと減らす体力がすぐに戻る。
  await rcon.send(`effect clear ${username}`);
  return bot;
}

async function waitFor(what: string, done: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + SETUP_LIMIT_MS;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`準備の失敗: ${what}`);
    await sleep(20);
  }
}

async function waitUntilGone(name: string): Promise<void> {
  await waitFor(`${name}がlistからいなくならない`, async () => {
    const reply = await rcon.send("list");
    const names = reply.slice(reply.indexOf(":") + 1).split(",");
    return !names.some((listed) => listed.trim() === name);
  });
}

/** RCONは失敗しても文章を返すだけなので、期待した返答かどうかを確かめる。 */
async function run(command: string, expected: RegExp): Promise<void> {
  const reply = await rcon.send(command);
  assert.match(reply, expected, `準備の失敗: ${command}`);
}

const teleport = (name: string, position: string) => run(`tp ${name} ${position}`, /^Teleported/);
const give = (name: string, item: string, count: number) => run(`give ${name} minecraft:${item} ${count}`, /^Gave/);
const equip = (name: string, slot: string, item: string, count = 1) =>
  run(`item replace entity ${name} ${slot} with minecraft:${item} ${count}`, /^Replaced/);
const damage = (name: string, amount: number) => run(`damage ${name} ${amount} minecraft:generic`, /^Applied/);

/** 空腹度を17以下に減らす。体力は、空腹度が18以上のときだけ自然に回復する。 */
async function makeHungry(name: string): Promise<void> {
  await run(`effect give ${name} minecraft:hunger 30 255`, /^Applied/);
  await waitFor("空腹度が減らない", async () => (await readRcon(name)).food <= 15);
  await run(`effect clear ${name}`, /^Removed/);
}

async function kill(bot: Bot): Promise<void> {
  const died = new Promise<void>((resolve) => bot.once("death", () => resolve()));
  await run(`kill ${bot.username}`, /^Killed/);
  await died;
}

async function data(name: string, key: string): Promise<string> {
  const reply = await rcon.send(`data get entity ${name} ${key}`);
  const value = /entity data: (.*)$/s.exec(reply)?.[1];
  // 防具も左手も空のときは、equipmentという項目自体がない。
  if (value === undefined && key === "equipment" && /^Found no elements/.test(reply)) return "{}";
  assert.ok(value !== undefined, `RCONで${key}を読めなかった: ${reply}`);
  return value;
}

function parseItem(text: string): ItemCount {
  const name = /\bid: "minecraft:(\w+)"/.exec(text)?.[1];
  const count = /\bcount: (\d+)/.exec(text)?.[1];
  assert.ok(name && count, `RCONのアイテムを読み取れなかった: ${text}`);
  return { name, count: Number(count) };
}

/** 小数第3位以下を、小さいほうへ切り捨てる。小数の計算誤差を避けるため、RCONの文字列のまま桁を落とす。 */
function floorText(text: string): number {
  const [, sign, whole = "", fraction = "", exponent = "0"] = /^(-?)(\d+)(?:\.(\d+))?(?:E(-?\d+))?$/.exec(text) ?? [];
  assert.ok(whole, `RCONの数値を読み取れなかった: ${text}`);
  const digits = whole + fraction;
  /** 小数第2位までの桁数。 */
  const length = Math.max(whole.length + Number(exponent) + 2, 0);
  const hundredths = Number(digits.slice(0, length).padEnd(length, "0"));
  if (!sign) return hundredths / 100;
  const hasRest = /[1-9]/.test(digits.slice(length));
  return -(hasRest ? hundredths + 1 : hundredths) / 100;
}

/** RCONで読んだ値を、GOAL.mdの「値の表し方」でBotStateにする。追加の情報が付いたアイテムは読めない。 */
async function readRcon(name: string): Promise<BotState> {
  const position = (await data(name, "Pos")).match(/-?\d+(\.\d+)?(E-?\d+)?/g) ?? [];
  const [x, y, z] = position.map(floorText);
  assert.ok(x !== undefined && y !== undefined && z !== undefined, "RCONの位置を読み取れなかった");
  const health = parseFloat(await data(name, "Health"));

  const totals = new Map<string, number>();
  for (const [text] of (await data(name, "Inventory")).matchAll(/\{[^{}]*\}/g)) {
    const item = parseItem(text);
    totals.set(item.name, (totals.get(item.name) ?? 0) + item.count);
  }
  const equipment = new Map<string, ItemCount>();
  for (const [, slot, text] of (await data(name, "equipment")).matchAll(/(\w+): (\{[^{}]*\})/g)) {
    if (slot && text) equipment.set(slot, parseItem(text));
  }
  const armor = (slot: string) => equipment.get(slot)?.name ?? null;

  return sortItems({
    dead: health <= 0,
    position: { x, y, z },
    health: Math.round(health * 10) / 10,
    food: parseInt(await data(name, "foodLevel"), 10),
    items: [...totals].map(([item, count]) => ({ name: item, count })),
    armor: { head: armor("head"), chest: armor("chest"), legs: armor("legs"), feet: armor("feet") },
    offHand: equipment.get("offhand") ?? null,
  });
}

/** itemsの順番は合格の条件にしないので、比べる前にそろえる。 */
function sortItems(state: BotState): BotState {
  return { ...state, items: [...state.items].sort((a, b) => (a.name < b.name ? -1 : 1)) };
}

/** getStateの値がRCONの値と一致するまで待ち、一致した値を返す。体力は自然に回復するので、毎回両方を読み直す。 */
async function assertMatchesRcon(bot: Bot): Promise<BotState> {
  const deadline = Date.now() + MATCH_LIMIT_MS;
  while (true) {
    const expected = await readRcon(bot.username);
    const actual = sortItems(getState(bot));
    if (isDeepStrictEqual(actual, expected)) return actual;
    if (Date.now() > deadline) assert.deepEqual(actual, expected, "1秒待っても、RCONの値と一致しない");
    await sleep(20);
  }
}

test("条件1: 位置が、小数第3位以下を切り捨てたRCONの値と一致する", options, async () => {
  const bot = await joinFresh(NAME);
  await teleport(NAME, "10.129 -60 -3.987");
  assert.match(await data(NAME, "Pos"), /^\[10\.129d, -60\.0d, -3\.987d\]$/);

  const state = await assertMatchesRcon(bot);
  // 10.129は四捨五入すると10.13に、-3.987は0に近いほうへ切り捨てると-3.98になる。
  assert.deepEqual(state.position, { x: 10.12, y: -60, z: -3.99 });

  // 100を掛けて切り捨てると、計算誤差で4.35は4.34に、-1.1は-1.11になる。
  await teleport(NAME, "4.35 -60 -1.1");
  assert.match(await data(NAME, "Pos"), /^\[4\.35d, -60\.0d, -1\.1d\]$/);
  assert.deepEqual((await assertMatchesRcon(bot)).position, { x: 4.35, y: -60, z: -1.1 });

  // 0に近い値は、RCONから指数表記で返る。
  await teleport(NAME, "0.0001 -60 -0.0001");
  assert.match(await data(NAME, "Pos"), /^\[1\.0E-4d, -60\.0d, -1\.0E-4d\]$/);
  assert.deepEqual((await assertMatchesRcon(bot)).position, { x: 0, y: -60, z: -0.01 });
});

test("条件2: 小数を含む体力が、小数第1位までに丸めたRCONの値と一致する", options, async () => {
  const bot = await joinFresh(NAME);
  await makeHungry(NAME); // 自然に回復しないようにする
  await damage(NAME, 8.26);
  assert.match(await data(NAME, "Health"), /^11\.74/);

  const state = await assertMatchesRcon(bot);
  assert.equal(state.health, 11.7);
});

test("条件3: 減らした空腹度がRCONの値と一致する", options, async () => {
  const bot = await joinFresh(NAME);
  await makeHungry(NAME);

  const state = await assertMatchesRcon(bot);
  assert.ok(state.food < 20, `空腹度が減っていない: ${state.food}`);
});

test("条件4: 持ち物が、名前ごとに合計したRCONの値と一致し、消すと空になる", options, async () => {
  const bot = await joinFresh(NAME);
  await give(NAME, "stone", 100);
  await give(NAME, "oak_planks", 7);
  assert.equal(
    (await data(NAME, "Inventory")).match(/minecraft:stone/g)?.length,
    2,
    "石が2つのスロットに分かれていない",
  );

  const state = await assertMatchesRcon(bot);
  assert.deepEqual(state.items, [
    { name: "oak_planks", count: 7 },
    { name: "stone", count: 100 },
  ]);

  await run(`clear ${NAME}`, /^Removed/);
  assert.deepEqual((await assertMatchesRcon(bot)).items, []);
});

test("条件5: 防具と左手がRCONの値と一致し、itemsに含まれず、外すとnullになる", options, async () => {
  const bot = await joinFresh(NAME);
  // 場所を取り違えたら分かるように、材質を変える。
  await equip(NAME, "armor.head", "iron_helmet");
  await equip(NAME, "armor.chest", "diamond_chestplate");
  await equip(NAME, "armor.legs", "golden_leggings");
  await equip(NAME, "armor.feet", "leather_boots");
  await equip(NAME, "weapon.offhand", "torch", 5);
  await give(NAME, "dirt", 3);

  const worn = await assertMatchesRcon(bot);
  assert.deepEqual(worn.armor, {
    head: "iron_helmet",
    chest: "diamond_chestplate",
    legs: "golden_leggings",
    feet: "leather_boots",
  });
  assert.deepEqual(worn.offHand, { name: "torch", count: 5 });
  assert.deepEqual(worn.items, [{ name: "dirt", count: 3 }]);

  for (const slot of ["armor.head", "armor.chest", "armor.legs", "armor.feet", "weapon.offhand"]) {
    await run(`item replace entity ${NAME} ${slot} with minecraft:air`, /^Replaced/);
  }
  const bare = await assertMatchesRcon(bot);
  assert.deepEqual(bare.armor, { head: null, chest: null, legs: null, feet: null });
  assert.equal(bare.offHand, null);
});

test("条件6: 参加し直した直後の値が、RCONの値と一致する", options, async () => {
  const first = await joinFresh(NAME);
  await teleport(NAME, "6.5 -60 7.5");
  await give(NAME, "stone", 5);
  await equip(NAME, "armor.head", "iron_helmet");
  await equip(NAME, "weapon.offhand", "torch", 2);
  await makeHungry(NAME);
  await damage(NAME, 5);
  const ended = new Promise<void>((resolve) => first.once("end", () => resolve()));
  first.quit();
  await ended;
  await waitUntilGone(NAME);

  // 届くのを待たずに1回だけ呼ぶ。
  const state = sortItems(getState(await join(NAME)));
  assert.deepEqual(state, await readRcon(NAME));
  assert.equal(state.health, 15);
  assert.ok(state.food < 20, `空腹度が減っていない: ${state.food}`);
  assert.deepEqual(state.items, [{ name: "stone", count: 5 }]);
});

test("条件7: 死亡中はdeadがtrueになり、復活するとfalseになる。どちらもRCONの値と一致する", options, async () => {
  const bot = await joinFresh(NAME, { respawn: false });
  await teleport(NAME, "8.5 -60 5.5");
  await give(NAME, "stone", 3);
  await kill(bot);
  assert.match(await data(NAME, "Health"), /^0\.0f/, "ボットが死亡していない");

  const dead = await assertMatchesRcon(bot);
  assert.equal(dead.dead, true);
  assert.equal(dead.health, 0);
  assert.deepEqual(dead.position, { x: 8.5, y: -60, z: 5.5 });
  assert.deepEqual(dead.items, []);

  bot.respawn();
  await waitFor("ボットが復活しない", async () => (await readRcon(NAME)).health === 20);
  const alive = await assertMatchesRcon(bot);
  assert.equal(alive.dead, false);
  assert.notDeepEqual(alive.position, dead.position);
});

test("条件8: 自動で復活したあとも同じBotで使え、RCONの値と一致する", options, async () => {
  const bot = await joinFresh(NAME);
  await teleport(NAME, "8.5 -60 5.5");
  await give(NAME, "stone", 3);
  await kill(bot);
  await waitFor("ボットが復活しない", async () => (await readRcon(NAME)).health === 20);

  const state = await assertMatchesRcon(bot);
  assert.equal(state.dead, false);
  assert.notDeepEqual(state.position, { x: 8.5, y: -60, z: 5.5 });
});

test("条件9: kickで切断されたボットではエラーになり、参加し直した別のボットでは使える", options, async () => {
  const old = await joinFresh(NAME);
  const ended = new Promise<void>((resolve) => old.once("end", () => resolve()));
  await run(`kick ${NAME}`, /^Kicked/);
  await ended;

  assertDisconnectedError(old);
  await waitUntilGone(NAME);
  const again = await join(NAME);
  await assertMatchesRcon(again);
  assertDisconnectedError(old);
});

function assertDisconnectedError(bot: Bot): void {
  let error: unknown;
  try {
    getState(bot);
  } catch (err) {
    error = err;
  }
  assert.ok(error instanceof Error, "切断されたボットで、エラーにならなかった");
  const { message } = error;
  assert.match(message, /切断/, `切断されていることが書かれていない: ${message}`);
  assert.match(message, /状態/, `状態を読めないことが書かれていない: ${message}`);
  assert.match(message, /join/, `joinし直すことが書かれていない: ${message}`);
  const { host, gamePort } = loadTestServer();
  assert.ok(!message.includes(host) && !message.includes(String(gamePort)), `接続先が書かれている: ${message}`);
}

test("条件10: 2体のそれぞれの値が、それぞれのRCONの値と一致する", options, async () => {
  const one = await joinFresh(NAME);
  const two = await joinFresh(OTHER);
  await teleport(NAME, "12.5 -60 1.5");
  await teleport(OTHER, "-12.5 -60 -1.5");
  await give(NAME, "stone", 4);
  await give(OTHER, "dirt", 9);

  const first = await assertMatchesRcon(one);
  const second = await assertMatchesRcon(two);
  assert.equal(first.position.x, 12.5);
  assert.deepEqual(first.items, [{ name: "stone", count: 4 }]);
  assert.equal(second.position.x, -12.5);
  assert.deepEqual(second.items, [{ name: "dirt", count: 9 }]);
});
