// packages/bot-tools/get-inventory/GOAL.mdの合格条件を確かめる。
// 先に pnpm server start を実行しておく。
import assert from "node:assert/strict";
import { after, afterEach, before, type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { join as joinTool } from "@dwarfs-bot/bot-tools-join";
import { connectTestRcon, loadTestServer } from "@dwarfs-bot/test-server/connection";
import type { Rcon } from "@dwarfs-bot/test-server/rcon";
import { resetPlayer } from "@dwarfs-bot/test-server/reset";
import mineflayer, { type Bot } from "mineflayer";
import { type Enchantment, getInventory, type InventoryItem } from "../src/tool.ts";

const NAME = "InventoryTest";
const OTHER = "InventoryTest2";
/** 持ち物や選ぶスロットを変えてから、getInventoryの値がRCONの値と一致するまで待つ時間。 */
const MATCH_LIMIT_MS = 1_000;
/** 足元のアイテムが、RCONのInventoryに入るまで待つ時間。 */
const PICKUP_LIMIT_MS = 5_000;
/** RCONで行った準備が、サーバーに反映されるまで待つ時間。 */
const SETUP_LIMIT_MS = 10_000;
/** 参加や復活をした直後のkillでは、ボットが死亡しないことがある。 */
const BEFORE_KILL_MS = 1_000;
/** ホットバーの左端のindex。 */
const HOTBAR = 36;
/** GOAL.mdに書かれた最大の耐久値。ほかに使うアイテムにはない。 */
const MAX_DURABILITY: Record<string, number> = { iron_pickaxe: 250, diamond_pickaxe: 1561 };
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
  for (const bot of bots) {
    if (bot._client.ended) continue;
    // 死亡したまま切断すると、次に自動で復活しない設定で参加したとき、spawnが起きない。
    if (bot.health <= 0) {
      bot.respawn();
      await waitForRespawn(bot.username);
    }
    bot._client.socket.destroy();
  }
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

/** 前のテストで変わった持ち物や選ぶスロットを元に戻す。 */
async function reset(bot: Bot): Promise<void> {
  await sleep(BEFORE_KILL_MS);
  // 前のテストで死亡したときに落ちたアイテムを、拾わないようにする。
  await run("kill @e[type=minecraft:item]", /^(Killed|No entity was found)/);
  await resetPlayer(rcon, bot.username);
  await select(bot, 0);
}

async function joinFresh(username: string, extra: { respawn?: boolean } = {}): Promise<Bot> {
  const bot = await join(username, extra);
  await reset(bot);
  return bot;
}

async function waitFor(what: string, done: () => Promise<boolean>, limitMs = SETUP_LIMIT_MS): Promise<void> {
  const deadline = Date.now() + limitMs;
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
const clear = (name: string) => run(`clear ${name}`, /^(Removed|No items were found)/);
const equip = (name: string, slot: string, item: string, count = 1) =>
  run(`item replace entity ${name} ${slot} with minecraft:${item} ${count}`, /^Replaced/);
/** getInventoryのindexで場所を指定して、アイテムを置く。コマンドのcontainerの番号は、RCONのSlotと同じ。 */
const put = (name: string, index: number, item: string, count = 1) =>
  equip(name, `container.${index >= HOTBAR ? index - HOTBAR : index}`, item, count);

/** ホットバーの左からslot番目（0〜8）を選び、サーバーに届くまで待つ。 */
async function select(bot: Bot, slot: number): Promise<void> {
  bot.setQuickBarSlot(slot);
  await waitFor(`スロット${slot}が選ばれない`, async () => (await selectedSlot(bot.username)) === slot);
}

/** 持ち物が残る設定にする。テストが失敗しても、終わったら元に戻す。 */
async function keepInventory(t: TestContext): Promise<void> {
  t.after(() => run("gamerule keep_inventory false", /is now set to: false/));
  await run("gamerule keep_inventory true", /is now set to: true/);
}

async function kill(bot: Bot): Promise<void> {
  const died = new Promise<void>((resolve) => bot.once("death", () => resolve()));
  await run(`kill ${bot.username}`, /^Killed/);
  await died;
}

const health = async (name: string) => parseFloat(await data(name, "Health"));
const selectedSlot = async (name: string) => parseInt(await data(name, "SelectedItemSlot"), 10);
const waitForRespawn = (name: string) => waitFor("ボットが復活しない", async () => (await health(name)) === 20);

async function data(name: string, key: string): Promise<string> {
  const reply = await rcon.send(`data get entity ${name} ${key}`);
  const value = /entity data: (.*)$/s.exec(reply)?.[1];
  // 防具も左手も空のときは、equipmentという項目自体がない。
  if (value === undefined && key === "equipment" && /^Found no elements/.test(reply)) return "{}";
  assert.ok(value !== undefined, `RCONで${key}を読めなかった: ${reply}`);
  return value;
}

type RconItem = {
  Slot: number;
  id: string;
  count: number;
  components?: {
    "minecraft:damage"?: number;
    "minecraft:enchantments"?: Record<string, number>;
    "minecraft:stored_enchantments"?: Record<string, number>;
  };
};

/** RCONの表記をJSONに直して読む。違いは、項目名に引用符がないことと、数字に「0b」のような型の印が付くこと。 */
function parseItems(text: string): RconItem[] {
  const json = text.replace(/"(?:[^"\\]|\\.)*"|[\w.+-]+/g, (token) => {
    if (token.startsWith('"')) return token;
    return /^(-?\d+(?:\.\d+)?)[bslfd]?$/i.exec(token)?.[1] ?? JSON.stringify(token);
  });
  return JSON.parse(json);
}

const withoutNamespace = (id: string) => id.replace(/^minecraft:/, "");

/** RCONで読んだ値から、GOAL.mdの「合格条件」の決まりで一覧を作る。 */
async function readRcon(name: string): Promise<InventoryItem[]> {
  const selected = await selectedSlot(name);
  const items = parseItems(await data(name, "Inventory")).map(({ Slot, id, count, components = {} }) => {
    const itemName = withoutNamespace(id);
    const max = MAX_DURABILITY[itemName];
    const enchantments =
      components[itemName === "enchanted_book" ? "minecraft:stored_enchantments" : "minecraft:enchantments"] ?? {};
    return {
      index: Slot < 9 ? Slot + HOTBAR : Slot,
      name: itemName,
      count,
      held: Slot === selected,
      remainingDurability: max === undefined ? null : max - (components["minecraft:damage"] ?? 0),
      enchantments: Object.entries(enchantments).map(([key, level]) => ({ name: withoutNamespace(key), level })),
    };
  });
  return sortEnchantments(items.sort((a, b) => a.index - b.index));
}

/** エンチャントの順番は合格の条件にしないので、比べる前にそろえる。アイテムの順番は条件なので、変えない。 */
function sortEnchantments(items: InventoryItem[]): InventoryItem[] {
  const byName = (a: Enchantment, b: Enchantment) => (a.name < b.name ? -1 : 1);
  return items.map((item) => ({ ...item, enchantments: [...item.enchantments].sort(byName) }));
}

/** getInventoryの値がRCONの値と一致するまで待ち、一致した値を返す。 */
async function assertMatchesRcon(bot: Bot): Promise<InventoryItem[]> {
  const deadline = Date.now() + MATCH_LIMIT_MS;
  while (true) {
    const expected = await readRcon(bot.username);
    const actual = sortEnchantments(getInventory(bot));
    if (isDeepStrictEqual(actual, expected)) return actual;
    if (Date.now() > deadline) assert.deepEqual(actual, expected, "1秒待っても、RCONの値と一致しない");
    await sleep(20);
  }
}

/** 耐久値もエンチャントもないアイテムの、期待する値。 */
const plain = (index: number, name: string, count: number, held = false): InventoryItem => ({
  index,
  name,
  count,
  held,
  remainingDurability: null,
  enchantments: [],
});

const heldIndexes = (items: InventoryItem[]) => items.filter(({ held }) => held).map(({ index }) => index);

test("条件1: ホットバーとそれ以外の両端のアイテムが、indexの小さい順に返る", options, async () => {
  const bot = await joinFresh(NAME);
  // 置いた順のまま返す実装を見つけるため、indexの順とは違う順で置く。
  await put(NAME, 44, "torch", 4);
  await put(NAME, 36, "stick", 3);
  await put(NAME, 35, "dirt", 2);
  await put(NAME, 9, "stone", 1);

  assert.deepEqual(await assertMatchesRcon(bot), [
    plain(9, "stone", 1),
    plain(35, "dirt", 2),
    plain(36, "stick", 3, true),
    plain(44, "torch", 4),
  ]);
});

test("条件2: 36スロットすべてのアイテムが返り、消すと空の配列になる", options, async () => {
  const bot = await joinFresh(NAME);
  const expected = Array.from({ length: 36 }, (_, i) =>
    plain(9 + i, i % 2 === 0 ? "stone" : "dirt", i + 1, 9 + i === HOTBAR),
  );
  for (const { index, name, count } of expected) await put(NAME, index, name, count);
  assert.deepEqual(await assertMatchesRcon(bot), expected);

  await run(`clear ${NAME}`, /^Removed/);
  assert.deepEqual(await assertMatchesRcon(bot), []);
});

test("条件3: 分けて置いた同じアイテムが、合計されずに返る", options, async () => {
  const bot = await joinFresh(NAME);
  await put(NAME, 10, "stone", 64);
  await put(NAME, 25, "stone", 20);
  await put(NAME, 40, "stone", 5);

  assert.deepEqual(await assertMatchesRcon(bot), [
    plain(10, "stone", 64),
    plain(25, "stone", 20),
    plain(40, "stone", 5),
  ]);
});

test("条件4: 選んだスロットのアイテムだけheldがtrueになり、空のスロットではすべてfalseになる", options, async () => {
  const bot = await joinFresh(NAME);
  // 38と39は、名前も個数も同じにして、スロットでしか見分けられないようにする。
  await put(NAME, 38, "stone", 5);
  await put(NAME, 39, "stone", 5);
  await put(NAME, 42, "stick", 2);

  for (const index of [38, 39, 42]) {
    await select(bot, index - HOTBAR);
    const items = await assertMatchesRcon(bot);
    assert.equal(items.length, 3);
    assert.deepEqual(heldIndexes(items), [index]);
  }

  await select(bot, 8);
  const items = await assertMatchesRcon(bot);
  assert.equal(items.length, 3);
  assert.deepEqual(heldIndexes(items), []);
});

test("条件5: 残りの耐久値が返り、耐久値のないアイテムではnullになる", options, async () => {
  const bot = await joinFresh(NAME);
  await put(NAME, 9, "iron_pickaxe[minecraft:damage=200]");
  await put(NAME, 10, "iron_pickaxe[minecraft:damage=10]");
  await put(NAME, 11, "iron_pickaxe");
  await put(NAME, 12, "diamond_pickaxe");
  await put(NAME, 13, "stone");
  await put(NAME, 14, "stick");

  const items = await assertMatchesRcon(bot);
  assert.deepEqual(
    items.map(({ name, remainingDurability }) => [name, remainingDurability]),
    [
      ["iron_pickaxe", 50],
      ["iron_pickaxe", 240],
      ["iron_pickaxe", 250],
      ["diamond_pickaxe", 1561],
      ["stone", null],
      ["stick", null],
    ],
  );
});

test("条件6: エンチャントの名前とレベルが返り、エンチャントの本では中身が返る", options, async () => {
  const bot = await joinFresh(NAME);
  await put(NAME, 9, "iron_pickaxe[minecraft:enchantments={silk_touch:1,efficiency:3}]");
  await put(NAME, 10, "iron_pickaxe[minecraft:enchantments={fortune:3}]");
  await put(NAME, 11, "iron_pickaxe");
  await put(NAME, 12, "enchanted_book[minecraft:stored_enchantments={mending:1,fortune:3}]");

  const items = await assertMatchesRcon(bot);
  assert.deepEqual(
    items.map(({ name, enchantments }) => [name, enchantments]),
    [
      [
        "iron_pickaxe",
        [
          { name: "efficiency", level: 3 },
          { name: "silk_touch", level: 1 },
        ],
      ],
      ["iron_pickaxe", [{ name: "fortune", level: 3 }]],
      ["iron_pickaxe", []],
      [
        "enchanted_book",
        [
          { name: "fortune", level: 3 },
          { name: "mending", level: 1 },
        ],
      ],
    ],
  );
});

/** 防具4か所と左手に、アイテムを付ける。 */
async function wearAll(name: string): Promise<void> {
  await equip(name, "armor.head", "iron_helmet");
  await equip(name, "armor.chest", "diamond_chestplate");
  await equip(name, "armor.legs", "golden_leggings");
  await equip(name, "armor.feet", "leather_boots");
  await equip(name, "weapon.offhand", "torch", 5);
}

test("条件7: 防具と左手の持ち物は返らない", options, async () => {
  const bot = await joinFresh(NAME);
  await wearAll(NAME);
  await put(NAME, 37, "dirt", 3);
  assert.deepEqual(await assertMatchesRcon(bot), [plain(37, "dirt", 3)]);

  await put(NAME, 37, "air");
  assert.deepEqual(await assertMatchesRcon(bot), []);
  assert.match(await data(NAME, "equipment"), /iron_helmet/, "防具が外れている");
});

test("条件8: 拾ったアイテムが返る", options, async () => {
  const bot = await joinFresh(NAME);
  await run(
    `execute at ${NAME} run summon minecraft:item ~ ~ ~ {Item:{id:"minecraft:diamond",count:3}}`,
    /^Summoned new/,
  );
  await waitFor(
    "ダイヤモンドを拾わない",
    async () => (await data(NAME, "Inventory")).includes("minecraft:diamond"),
    PICKUP_LIMIT_MS,
  );

  const items = await assertMatchesRcon(bot);
  assert.deepEqual(
    items.map(({ name, count }) => [name, count]),
    [["diamond", 3]],
  );
});

test("条件9: 参加し直した直後の値が、RCONの値と一致する", options, async () => {
  const first = await joinFresh(NAME);
  await put(NAME, 20, "stone", 5);
  await put(NAME, 36, "dirt", 2);
  await put(NAME, 41, "iron_pickaxe[minecraft:damage=10,minecraft:enchantments={fortune:3}]");
  await select(first, 5);
  const ended = new Promise<void>((resolve) => first.once("end", () => resolve()));
  first.quit();
  await ended;
  await waitUntilGone(NAME);

  // 届くのを待たずに1回だけ呼ぶ。
  const items = sortEnchantments(getInventory(await join(NAME)));
  assert.deepEqual(items, await readRcon(NAME));
  assert.deepEqual(items, [
    plain(20, "stone", 5),
    plain(36, "dirt", 2),
    {
      index: 41,
      name: "iron_pickaxe",
      count: 1,
      held: true,
      remainingDurability: 240,
      enchantments: [{ name: "fortune", level: 3 }],
    },
  ]);
});

test("条件10: 死亡中は空の配列になり、復活してアイテムを置くと返る", options, async () => {
  const bot = await joinFresh(NAME, { respawn: false });
  // 復活する場所から離し、落としたアイテムを復活後に拾わないようにする。
  await teleport(NAME, "8.5 -60 5.5");
  await put(NAME, 36, "stone", 3);
  await put(NAME, 20, "dirt", 2);
  await kill(bot);
  assert.equal(await health(NAME), 0, "ボットが死亡していない");
  assert.deepEqual(await assertMatchesRcon(bot), []);

  bot.respawn();
  await waitForRespawn(NAME);
  await put(NAME, 36, "stick", 4);
  await put(NAME, 30, "torch", 6);
  assert.deepEqual(await assertMatchesRcon(bot), [plain(30, "torch", 6), plain(36, "stick", 4, true)]);
});

test("条件11: 持ち物が残る設定では、死亡中も復活後も、残った持ち物が返る", options, async (t) => {
  await keepInventory(t);
  const bot = await joinFresh(NAME, { respawn: false });
  const expected = [plain(20, "dirt", 2), plain(36, "stone", 3, true)];
  await put(NAME, 36, "stone", 3);
  await put(NAME, 20, "dirt", 2);
  await kill(bot);
  assert.equal(await health(NAME), 0, "ボットが死亡していない");
  assert.deepEqual(await assertMatchesRcon(bot), expected);

  bot.respawn();
  await waitForRespawn(NAME);
  assert.deepEqual(await assertMatchesRcon(bot), expected);
});

test("条件12: kickで切断されたボットではエラーになる", options, async () => {
  const bot = await joinFresh(NAME);
  await put(NAME, 36, "stone", 3);
  const ended = new Promise<void>((resolve) => bot.once("end", () => resolve()));
  await run(`kick ${NAME}`, /^Kicked/);
  await ended;

  let error: unknown;
  try {
    getInventory(bot);
  } catch (err) {
    error = err;
  }
  assert.ok(error instanceof Error, "切断されたボットで、エラーにならなかった");
  const { message } = error;
  assert.match(message, /切断/, `切断されていることが書かれていない: ${message}`);
  assert.match(message, /持ち物/, `持ち物を読めないことが書かれていない: ${message}`);
  assert.match(message, /join/, `joinし直すことが書かれていない: ${message}`);
  const { host, gamePort } = loadTestServer();
  assert.ok(!message.includes(host) && !message.includes(String(gamePort)), `接続先が書かれている: ${message}`);
});

test("条件13: 2体のそれぞれの値が、それぞれのRCONの値と一致する", options, async () => {
  const one = await joinFresh(NAME);
  const two = await joinFresh(OTHER);
  await put(NAME, 36, "stone", 4);
  await put(OTHER, 38, "dirt", 9);
  await select(two, 2);

  const first = await assertMatchesRcon(one);
  const second = await assertMatchesRcon(two);
  assert.deepEqual(first, [plain(36, "stone", 4, true)]);
  assert.deepEqual(second, [plain(38, "dirt", 9, true)]);
});

test("条件14: 呼んでも、持ち物、選んでいるスロット、防具と左手が変わらない", options, async () => {
  const bot = await joinFresh(NAME);
  await wearAll(NAME);
  await put(NAME, 9, "stone", 5);
  await put(NAME, 36, "dirt", 2);
  await put(NAME, 40, "iron_pickaxe[minecraft:damage=10]");
  await select(bot, 4);
  await assertMatchesRcon(bot);

  const read = () => Promise.all(["Inventory", "SelectedItemSlot", "equipment"].map((key) => data(NAME, key)));
  const previous = await read();
  getInventory(bot);
  // 遅れてサーバーに届く変更も見つける。
  await sleep(500);
  assert.deepEqual(await read(), previous);
});

test("条件15: joinで参加したボットでは、復活後に左端のアイテムだけheldがtrueになる", options, async (t) => {
  const { host, gamePort } = loadTestServer();
  const bot = await joinTool({ host, port: gamePort, username: NAME });
  bots.push(bot);
  await reset(bot);

  /** 左端以外を選んで死亡、復活させてから、左端と、選んでいたスロットのheldを確かめる。 */
  const dieAndCheck = async (slot: number) => {
    await clear(NAME);
    await teleport(NAME, "8.5 -60 5.5");
    await put(NAME, HOTBAR + slot, "stone", 3);
    await select(bot, slot);
    await sleep(BEFORE_KILL_MS);
    await kill(bot);
    await waitForRespawn(NAME);
    // 持ち物が残る設定では、joinの処理がサーバーに届くまで、サーバーも前のスロットを選んだままになる。
    await waitFor("復活後に、サーバーで左端が選ばれない", async () => (await selectedSlot(NAME)) === 0);

    await put(NAME, HOTBAR, "stick", 4);
    await put(NAME, HOTBAR + slot, "torch", 6);
    assert.deepEqual(await assertMatchesRcon(bot), [plain(36, "stick", 4, true), plain(HOTBAR + slot, "torch", 6)]);
  };

  // 1回目は、死亡する前にgetInventoryを一度も呼ばない。
  await dieAndCheck(5);
  // 同じBotのまま、もう一度死亡させる。
  await dieAndCheck(3);
  await keepInventory(t);
  await dieAndCheck(7);
});
