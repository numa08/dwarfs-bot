// packages/bot-tools/hold-item/GOAL.mdの合格条件を確かめる。先に pnpm server start を実行しておく。
// テスト名の「条件N」は、合格条件の番号を表す。
import assert from "node:assert/strict";
import type { EventEmitter } from "node:events";
import { after, afterEach, before, test } from "node:test";
import { setImmediate, setTimeout as sleep } from "node:timers/promises";
import { digTool } from "@dwarfs-bot/bot-tools-dig/tool";
import { connectTestRcon, loadTestServer, type TestServer } from "@dwarfs-bot/test-server/connection";
import type { Rcon } from "@dwarfs-bot/test-server/rcon";
import { resetPlayer, resetWorld, START } from "@dwarfs-bot/test-server/reset";
import mineflayer, { type Bot } from "mineflayer";
import { type HeldItem, holdItem } from "../src/tool.ts";

const NAME = "HoldItemTest";
/** 参加した直後のkillでは、ボットが死亡しないことがある。 */
const AFTER_JOIN_MS = 1_000;
/** テストの準備が終わるまで待つ時間。 */
const SETUP_LIMIT_MS = 10_000;
/** 戻ったあとに続いた操作があれば、サーバーに届くまで待つ時間。 */
const SETTLE_MS = 300;
/** holdItemが、確かめられないときにエラーにするまでの時間。 */
const CONFIRM_LIMIT_MS = 5_000;
const options = { timeout: 90_000 };
/** mineflayerの向き。 */
const EAST = -Math.PI / 2;

/** インデックスの範囲。 */
const MAIN = 9;
const HOTBAR = 36;
const OFFHAND = 45;
const ARMOR: [index: number, slot: string, item: string][] = [
  [5, "armor.head", "iron_helmet"],
  [6, "armor.chest", "iron_chestplate"],
  [7, "armor.legs", "iron_leggings"],
  [8, "armor.feet", "iron_boots"],
];
/** テストに使う、耐久値のあるアイテムの最大の耐久値。 */
const MAX_DURABILITY: Record<string, number> = { iron_pickaxe: 250, iron_sword: 250 };

/** `item replace`に渡す、アイテムと個数。例: "stone 20" */
type Items = Record<number, string>;
/** RCONで読んだアイテム。 */
type Item = { id: string; count: number; components?: Record<string, unknown> };
type Snapshot = {
  selected: Item | undefined;
  /** 選んでいるホットバーのスロット。0〜8 */
  selectedSlot: number;
  /** holdItemのインデックスごとの、メインとホットバーの中身。 */
  inventory: Record<number, Item>;
  equipment: object;
};

let rcon: Rcon;
let server: TestServer;
let bots: Bot[] = [];

before(async () => {
  server = loadTestServer();
  rcon = await connectTestRcon(server);
});
after(async () => {
  if (!rcon) return;
  await resetWorld(rcon);
  rcon.close();
});
afterEach(async () => {
  for (const bot of bots) if (!bot._client.ended) bot._client.socket.destroy();
  bots = [];
  await waitFor("ボットがlistからいなくならない", async () => !(await rcon.send("list")).includes(NAME));
});

async function waitFor(what: string, done: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + SETUP_LIMIT_MS;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`準備の失敗: ${what}`);
    await sleep(20);
  }
}

/** RCONは失敗しても文章を返すだけなので、期待した返答かどうかを確かめる。 */
async function run(command: string, expected: RegExp): Promise<void> {
  const reply = await rcon.send(command);
  assert.match(reply, expected, `RCONのコマンドが失敗した: ${command}`);
}

async function executeIf(condition: string): Promise<boolean> {
  const command = `execute if ${condition}`;
  const reply = await rcon.send(command);
  assert.match(reply, /^Test (passed|failed)/, `RCONのコマンドが失敗した: ${command}`);
  return reply.startsWith("Test passed");
}

/** RCONの返答のデータを、JSONに直して読む。数の型の接尾辞（200sのsなど）は捨てる。 */
function parseData(text: string): unknown {
  const json = text.replace(/"(?:[^"\\]|\\.)*"|[^\s{}[\],:"]+/g, (token) => {
    if (token.startsWith('"')) return token;
    const number = /^(-?\d+(?:\.\d+)?(?:E-?\d+)?)[bslfd]?$/i.exec(token)?.[1];
    return number ?? JSON.stringify(token);
  });
  return JSON.parse(json);
}

/** ボットのデータを読む。その項目がなければundefined。 */
async function data(bot: Bot, key: string): Promise<unknown> {
  const reply = await rcon.send(`data get entity ${bot.username} ${key}`);
  if (reply.startsWith("Found no elements")) return undefined;
  const value = /entity data: (.*)$/s.exec(reply)?.[1];
  assert.ok(value !== undefined, `RCONで${key}を読めなかった: ${reply}`);
  return parseData(value);
}

const selectedItem = async (bot: Bot) => (await data(bot, "SelectedItem")) as Item | undefined;

async function snapshot(bot: Bot): Promise<Snapshot> {
  const selected = await selectedItem(bot);
  const selectedSlot = (await data(bot, "SelectedItemSlot")) as number;
  const slots = (await data(bot, "Inventory")) as (Item & { Slot: number })[];
  const inventory = Object.fromEntries(
    slots.map(({ Slot, ...item }) => [Slot < MAIN ? Slot + HOTBAR : Slot, item] as const),
  );
  // 防具と左手が空のときは、項目がないことも、空のこともある。
  return { selected, selectedSlot, inventory, equipment: (await data(bot, "equipment")) ?? {} };
}

/** 参加し、体力と持ち物を決まった状態にして、原点に立たせる。 */
async function join(extra: { respawn?: boolean } = {}, username = NAME): Promise<Bot> {
  const bot = mineflayer.createBot({
    host: server.host,
    port: server.gamePort,
    username,
    auth: "offline",
    version: "26.1",
    ...extra,
  });
  bots.push(bot);
  // 前のテストで死亡したまま退出していると、死亡した状態で参加する。
  const respawn = () => bot.respawn();
  bot.once("death", respawn);
  await new Promise<void>((resolve, reject) => {
    bot.once("spawn", resolve);
    bot.once("error", reject);
    bot.once("end", (reason) => reject(new Error(`参加できずに切断された: ${reason}`)));
  });
  bot.removeListener("death", respawn);
  await sleep(AFTER_JOIN_MS);
  await resetWorld(rcon);
  await resetPlayer(rcon, username);
  return bot;
}

function slotName(index: number): string {
  if (index === OFFHAND) return "weapon.offhand";
  const armor = ARMOR.find(([at]) => at === index);
  if (armor) return armor[1];
  return index >= HOTBAR ? `hotbar.${index - HOTBAR}` : `inventory.${index - MAIN}`;
}

/** 持ち物がボットに届き、RCONで読んだ値と同じになるまで待つ。 */
async function waitUntilSynced(bot: Bot, selectedIndex: number): Promise<Snapshot> {
  await waitFor("持ち物がボットに届かない", async () => {
    const current = await snapshot(bot);
    if (current.selectedSlot !== selectedIndex - HOTBAR || bot.quickBarSlot !== current.selectedSlot) return false;
    for (let index = MAIN; index < OFFHAND; index++) {
      const [local, remote] = [bot.inventory.slots[index], current.inventory[index]];
      if (local?.name !== remote?.id.replace("minecraft:", "") || local?.count !== remote?.count) return false;
      if (local && (local.durabilityUsed ?? 0) !== damageOf(remote)) return false;
    }
    return true;
  });
  // 待っている間に読んだ値は、項目ごとに読む間に変わっていることがあるので、読み直す。
  return snapshot(bot);
}

/** 持ち物を指定したものだけにし、ホットバーのスロットを選ぶ。 */
async function give(bot: Bot, items: Items, selectedIndex: number): Promise<Snapshot> {
  await rcon.send(`clear ${bot.username}`);
  for (const [index, item] of Object.entries(items)) {
    await run(
      `item replace entity ${bot.username} ${slotName(Number(index))} with minecraft:${item}`,
      /^Replaced a slot/,
    );
  }
  bot.setQuickBarSlot(selectedIndex - HOTBAR);
  const current = await waitUntilSynced(bot, selectedIndex);
  const filled = Object.keys(items).filter((index) => Number(index) >= MAIN && Number(index) < OFFHAND);
  assert.deepEqual(Object.keys(current.inventory), filled, "準備の失敗: アイテムを置いたスロットが違う");
  return current;
}

const damageOf = (item: Item | undefined) => Number(item?.components?.["minecraft:damage"] ?? 0);

/** RCONで読んだアイテムを持ったときの、holdItemの戻り値。 */
function heldItem(item: Item): HeldItem {
  const name = item.id.replace("minecraft:", "");
  const max = MAX_DURABILITY[name];
  return { item: name, count: item.count, remainingDurability: max === undefined ? null : max - damageOf(item) };
}

/** 指定したスロットのアイテムを持てることを、戻った直後に1回だけ読んだ値で確かめる。戻ったあとの状態を返す。 */
async function assertHolds(bot: Bot, index: number, given: Snapshot): Promise<Snapshot> {
  const expected = given.inventory[index];
  assert.ok(expected, `準備の失敗: インデックス${index}が空`);
  const result = await holdItem(bot, index);
  const selected = await selectedItem(bot);
  assert.deepEqual(selected, expected, `インデックス${index}のアイテムを持っていない`);
  assert.deepEqual(result, heldItem(expected), `インデックス${index}の戻り値が違う`);
  await sleep(SETTLE_MS);
  const after = await snapshot(bot);
  assert.deepEqual(after.selected, expected, "戻ったあとに、持っているものが変わった");
  return after;
}

/** 防具と左手が変わらず、持ち物は、選んだスロットとの入れ替えのほかに変わっていないことを確かめる。 */
function assertArranged(given: Snapshot, after: Snapshot, index: number): void {
  assert.deepEqual(after.equipment, given.equipment, "防具か左手が変わった");
  const expected = { ...given.inventory };
  if (index >= HOTBAR) {
    assert.equal(after.selectedSlot, index - HOTBAR, "選んでいるスロットが違う");
  } else {
    const swapped = after.selectedSlot + HOTBAR;
    const [item, other] = [given.inventory[index], given.inventory[swapped]];
    delete expected[index];
    if (item) expected[swapped] = item;
    if (other) expected[index] = other;
  }
  assert.deepEqual(after.inventory, expected, "スロットの並びが違う");
}

async function assertNothingDropped(): Promise<void> {
  assert.ok(!(await executeIf("entity @e[type=minecraft:item]")), "アイテムが地面に落ちている");
}

type Outcome = { value: HeldItem; error?: never } | { value?: never; error: Error };

/** holdItemを呼ぶ。失敗しても拒否されないPromiseにして、あとから結果を調べられるようにする。 */
async function start(bot: Bot, index: number): Promise<Outcome> {
  try {
    return { value: await holdItem(bot, index) };
  } catch (error) {
    assert.ok(error instanceof Error, "Errorではないものが投げられた");
    // 仮の関数のエラーを、仕様のエラーとみなさない。
    if (error.message === "未実装") throw error;
    return { error };
  }
}

async function failed(outcome: Promise<Outcome>, message: RegExp): Promise<string> {
  const { value, error } = await outcome;
  assert.ok(error, `エラーにならなかった: ${JSON.stringify(value)}`);
  assert.match(error.message, message);
  return error.message;
}

const JAPANESE = /[ぁ-ん]/;

/** エラーの文に、ほかの数の一部としてではなく、その値が書かれていること。 */
function assertMentions(message: string, value: number): void {
  const pattern = new RegExp(`(?<![\\d.-])${String(value).replace(".", "\\.")}(?!\\d|\\.\\d)`);
  assert.match(message, pattern, `エラーの文に${value}がない`);
}

function assertDisconnected(message: string): void {
  assert.match(message, /切断/);
  assert.match(message, /join/);
  assert.ok(!message.includes(server.host), "エラーの文に、接続先のアドレスがある");
  assert.ok(!message.includes(String(server.gamePort)), "エラーの文に、接続先のポートがある");
}

const COLORS =
  "white orange magenta light_blue yellow lime pink gray light_gray cyan purple blue brown green red black".split(" ");
/** 36スロットを埋める、すべて違う名前のアイテム。 */
const FILLERS = [
  ...COLORS.flatMap((color) => [`${color}_wool`, `${color}_concrete`]),
  "oak_log",
  "birch_log",
  "spruce_log",
  "jungle_log",
];

/** fromからtoまでのインデックスを、違う名前と個数のアイテムで埋める。 */
function fill(from: number, to: number): Items {
  const items: Items = {};
  for (let index = from; index <= to; index++) items[index] = `${FILLERS[index - MAIN]} ${index}`;
  return items;
}

const EQUIPMENT: Items = {
  ...Object.fromEntries(ARMOR.map(([index, , item]) => [index, item])),
  [OFFHAND]: "shield",
};

/** 条件1と条件8。メインとホットバーの両端を、手が空のときと、別のアイテムを持っているときに指定する。 */
async function assertHoldsEdges(bot: Bot): Promise<void> {
  const edges: Items = {
    9: "stone 5",
    35: "iron_sword[enchantments={sharpness:3},damage=7]",
    36: "bread 3",
    44: "iron_pickaxe[damage=12]",
  };
  for (const held of [undefined, "dirt 2"]) {
    for (const index of [9, 35, 36, 44]) {
      const given = await give(bot, held ? { ...edges, 40: held } : edges, 40);
      assert.equal(given.selected?.id, held && "minecraft:dirt", "準備の失敗: 持っているものが違う");
      await assertHolds(bot, index, given);
    }
  }
}

test("条件1: 9、35、36、44にあるアイテムを、何も持っていない状態からも持てる", options, async () => {
  await assertHoldsEdges(await join());
});

const FULL_STATES: [name: string, items: Items][] = [
  ["ホットバーが埋まっている", { ...fill(36, 44), 20: "iron_pickaxe[damage=30]" }],
  ["36スロットがすべて埋まっている", { ...fill(9, 44), 20: "iron_pickaxe[damage=30]" }],
];
for (const [name, items] of FULL_STATES) {
  test(`条件2: ${name}ときに、メインのアイテムを持て、防具と左手は変わらず、何も落ちない`, options, async () => {
    const bot = await join();
    const given = await give(bot, { ...items, ...EQUIPMENT }, 38);
    const after = await assertHolds(bot, 20, given);
    assert.equal(Object.keys(given.equipment).length, 5, "準備の失敗: 防具と左手が空");
    assertArranged(given, after, 20);
    await assertNothingDropped();
  });
}

test("条件3: ホットバーは選ぶだけで、メインはホットバーの1つのスロットと入れ替わるだけになる", options, async () => {
  const bot = await join();
  const arrangements: Items[] = [
    { ...fill(10, 12), 37: "bread 3", 41: "iron_sword" },
    { ...fill(10, 12), ...fill(36, 44) },
  ];
  for (const items of arrangements) {
    for (const index of [41, 11]) {
      // 空きがあるときは、選んでいるスロットが空の場合と、埋まっている場合の両方を確かめる。
      for (const selected of [37, 39]) {
        const given = await give(bot, items, selected);
        assertArranged(given, await assertHolds(bot, index, given), index);
      }
    }
  }
});

test("条件4: すでに持っているアイテムを指定すると成功し、何も変わらない", options, async () => {
  const bot = await join();
  const given = await give(bot, { 9: "stone 7", 36: "stone 5", 39: "stone 20", 44: "dirt" }, 39);
  assert.deepEqual(await assertHolds(bot, 39, given), given);
});

test("条件5: 同じ名前のツルハシのうち、指定したものを持ち、その残りの耐久値が返る", options, async () => {
  const bot = await join();
  for (const indexes of [
    [10, 20, 30],
    [37, 40, 43],
  ]) {
    const pickaxes = [200, 10, 100].map((damage, i) => [indexes[i], `iron_pickaxe[damage=${damage}]`] as const);
    for (const [i, remainingDurability] of [50, 240, 150].entries()) {
      const given = await give(bot, { ...Object.fromEntries(pickaxes), 36: "dirt" }, 36);
      const index = indexes[i] as number;
      const expected = { item: "iron_pickaxe", count: 1, remainingDurability };
      assert.deepEqual(heldItem(given.inventory[index] as Item), expected, "準備の失敗: 耐久値が違う");
      await assertHolds(bot, index, given);
    }
  }
});

test("条件6: ホットバーが石40個で埋まっていても、メインの石20個を、混ぜずに持つ", options, async () => {
  const bot = await join();
  const hotbar = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [HOTBAR + i, "stone 40"]));
  const given = await give(bot, { ...hotbar, 9: "stone 20" }, 36);
  const result = await holdItem(bot, 9);
  const selected = await selectedItem(bot);
  assert.deepEqual(result, { item: "stone", count: 20, remainingDurability: null });
  assert.deepEqual(selected, { id: "minecraft:stone", count: 20 });
  await sleep(SETTLE_MS);
  assertArranged(given, await snapshot(bot), 9);
});

test("条件7: 空のスロットと、指定できない値はエラーになり、何も変わらない", options, async () => {
  const bot = await join();
  const given = await give(bot, { ...EQUIPMENT, 20: "iron_pickaxe", 36: "stone 5", 38: "dirt 2" }, 38);
  for (const index of [9, 35, 37, 44]) {
    assertMentions(await failed(start(bot, index), /空|アイテムが(ない|ありません)/), index);
    assert.deepEqual(await snapshot(bot), given, `${index}を指定したら、持ち物が変わった`);
  }
  for (const index of [5, 6, 7, 8, 45, 0, 46, -1, 9.5, Number.NaN]) {
    const message = await failed(start(bot, index), JAPANESE);
    for (const value of [index, 9, 44]) assertMentions(message, value);
    assert.deepEqual(await snapshot(bot), given, `${index}を指定したら、持ち物が変わった`);
  }
  await sleep(SETTLE_MS);
  assert.deepEqual(await snapshot(bot), given, "エラーになったあとに、持ち物が変わった");
});

test("条件8: サーバーが遅くても、条件1と同じように持てる", options, async () => {
  const bot = await join();
  try {
    await run("tick rate 5", /tick rate to 5/);
    await assertHoldsEdges(bot);
  } finally {
    await run("tick rate 20", /tick rate to 20/);
  }
});

/** アイテムを消すコマンドを送り、返答を待たずに、そのアイテムがあったインデックスを指定して呼ぶ。 */
async function startWhileClearing(bot: Bot, index: number, item: string): Promise<Outcome> {
  const cleared = run(`clear ${bot.username} minecraft:${item}`, /^Removed 1 item/);
  // rcon.sendは、呼んだ直後ではなく、次の処理でコマンドを書き込む。
  await setImmediate();
  const outcome = await start(bot, index);
  await cleared;
  return outcome;
}

test("条件9: サーバーですでに消えたアイテムを指定すると、エラーになる", options, async () => {
  const bot = await join();
  for (const index of [20, 40, 20, 40, 20, 40]) {
    await give(bot, { 36: "dirt", [index]: "iron_pickaxe" }, 36);
    await failed(startWhileClearing(bot, index, "iron_pickaxe"), JAPANESE);
  }
});

const STONE = { x: 3, y: -60, z: 0 };

/** 土を持たせ、メインに鉄のツルハシを置き、掘る石を置く。 */
async function prepareDigging(bot: Bot): Promise<void> {
  const { x, y, z } = STONE;
  await run(`setblock ${x} ${y} ${z} minecraft:stone`, /^Changed the block/);
  await give(bot, { 36: "dirt", 20: "iron_pickaxe" }, 36);
  await waitFor("石がボットに届かない", () => {
    const p = bot.entity.position;
    return bot.blockAt(p.offset(x - p.x, y - p.y, z - p.z))?.name === "stone";
  });
}

/** 石がなくなるまで待ち、起点からの時間を確かめる。 */
async function assertStoneGone(since: number, limitMs: number): Promise<void> {
  const { x, y, z } = STONE;
  while (!(await executeIf(`block ${x} ${y} ${z} minecraft:air`))) {
    assert.ok(performance.now() - since <= limitMs, `${limitMs}ミリ秒たっても石がなくならない`);
    await sleep(20);
  }
  const elapsed = performance.now() - since;
  assert.ok(elapsed <= limitMs, `石がなくなるまでに${elapsed}ミリ秒かかった`);
}

test("条件10: ツルハシを持った直後に石を掘ると、2秒以内に石がなくなり、丸石が落ちる", options, async () => {
  const bot = await join();
  await prepareDigging(bot);
  await holdItem(bot, 20);
  const since = performance.now();
  const digging = digTool.run(bot, STONE);
  await Promise.all([digging, assertStoneGone(since, 2_000)]);
  const { x, y, z } = STONE;
  const near = `x=${x + 0.5},y=${y + 0.5},z=${z + 0.5},distance=..3`;
  assert.ok(
    await executeIf(`entity @e[type=minecraft:item,${near},nbt={Item:{id:"minecraft:cobblestone"}}]`),
    "丸石が落ちていない",
  );
});

test("条件11: 土で石を掘っている途中にツルハシを持つと、掘り始めから3秒以内に石がなくなる", options, async () => {
  const bot = await join();
  await prepareDigging(bot);
  const since = performance.now();
  const digging = digTool.run(bot, STONE);
  await sleep(1_000);
  await Promise.all([digging, holdItem(bot, 20), assertStoneGone(since, 3_000)]);
});

test("条件12: 歩いている途中に呼ぶと、アイテムを持て、向きを変えずに歩き続ける", options, async () => {
  const bot = await join();
  await resetPlayer(rcon, bot.username, { ...START, x: -30.5 });
  const given = await give(bot, { 20: "iron_pickaxe", 36: "dirt", 40: "stone 5" }, 36);
  await bot.look(EAST, 0.3, true);
  await sleep(500);
  const eastward = async () => ((await data(bot, "Pos")) as number[])[0] as number;
  bot.setControlState("forward", true);
  await sleep(500);
  const rotation = await data(bot, "Rotation");
  for (const index of [40, 20]) {
    const from = await eastward();
    await assertHolds(bot, index, given);
    await sleep(700);
    assert.equal(bot.getControlState("forward"), true, "歩く操作が止められた");
    const walked = (await eastward()) - from;
    // 歩く速さは、1秒に約4.3ブロック。
    assert.ok(walked > 3, `歩き続けていない: 1秒以上で${walked}ブロック`);
    assert.deepEqual(await data(bot, "Rotation"), rotation, "向きが変わった");
  }
  bot.setControlState("forward", false);
});

function countByName(inventory: Record<number, Item>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { id, count } of Object.values(inventory)) counts[id] = (counts[id] ?? 0) + count;
  return counts;
}

test("条件13: 待たずに続けて呼ぶと、呼んだ順に持ち、最後に指定したアイテムを持っている", options, async () => {
  const bot = await join();
  const items: Items = { 10: "iron_pickaxe[damage=5]", 20: "stone 20", 30: "bread 3" };
  for (const hotbar of [{ 36: "dirt" }, fill(36, 44)]) {
    const given = await give(bot, { ...hotbar, ...items }, 36);
    const indexes = [30, 10, 20];
    const results = await Promise.all(indexes.map((index) => holdItem(bot, index)));
    const selected = await selectedItem(bot);
    assert.deepEqual(
      results,
      indexes.map((index) => heldItem(given.inventory[index] as Item)),
    );
    assert.deepEqual(selected, given.inventory[20]);
    await sleep(SETTLE_MS);
    const after = await snapshot(bot);
    assert.deepEqual(after.selected, given.inventory[20], "戻ったあとに、持っているものが変わった");
    assert.deepEqual(countByName(after.inventory), countByName(given.inventory), "合計の個数が変わった");
    await assertNothingDropped();
  }
});

async function kill(bot: Bot): Promise<void> {
  const died = new Promise<void>((resolve) => bot.once("death", () => resolve()));
  await run(`kill ${bot.username}`, /^Killed/);
  await died;
}

async function kick(bot: Bot): Promise<void> {
  const ended = new Promise<void>((resolve) => bot.once("end", () => resolve()));
  await run(`kick ${bot.username}`, /^Kicked/);
  await ended;
}

test("条件14: 死亡しているとエラーになり、持っているものは変わらない。復活すると持てる", options, async () => {
  const bot = await join({ respawn: false });
  try {
    await run("gamerule keep_inventory true", /is now set to: true/);
    const given = await give(bot, { 20: "iron_pickaxe", 36: "dirt", 40: "stone 5" }, 36);
    await kill(bot);
    for (const index of [20, 40]) await failed(start(bot, index), /死亡/);
    await sleep(SETTLE_MS);
    assert.deepEqual(await selectedItem(bot), given.selected);

    bot.respawn();
    await waitFor("復活しない", async () => bot.health > 0 && ((await data(bot, "Health")) as number) > 0);
    await assertHolds(bot, 20, await waitUntilSynced(bot, 36));
  } finally {
    await run("gamerule keep_inventory false", /is now set to: false/);
  }
});

test("条件15: 切断されたボットに呼ぶと、joinが必要だと伝えるエラーになる", options, async () => {
  const bot = await join();
  await give(bot, { 20: "iron_pickaxe", 36: "dirt", 40: "stone 5" }, 36);
  await kick(bot);
  for (const index of [20, 40, 36]) assertDisconnected(await failed(start(bot, index), JAPANESE));
});

test("条件15: 呼んだ直後に切断されても、5秒以内に終わり、処理されないエラーは出ない", options, async () => {
  for (const index of [20, 40]) {
    const bot = await join({}, `${NAME}_${index}`);
    await give(bot, { 20: "iron_pickaxe", 36: "dirt", 40: "stone 5" }, 36);
    const called = performance.now();
    const [{ error }, ms] = await Promise.all([start(bot, index), kick(bot)]).then(
      ([outcome]) => [outcome, performance.now() - called] as const,
    );
    assert.ok(ms <= CONFIRM_LIMIT_MS, `終わるまでに${ms}ミリ秒かかった`);
    if (error) assertDisconnected(error.message);
  }
  // 処理されないエラーは、テストランナーがこのテストの失敗にする。残ったタイマーが動く時刻を過ぎるまで待つ。
  await sleep(CONFIRM_LIMIT_MS + 500);
});

/** イベントの処理の数を数える直前に行う準備と、holdItemを呼んで終わらせる処理。 */
type Ending = { prepare?: (bot: Bot) => Promise<void>; finish: (bot: Bot) => Promise<unknown> };
const endings: Record<string, Ending> = {
  メインのアイテムでの成功: { finish: (bot) => holdItem(bot, 20) },
  ホットバーのアイテムでの成功: { finish: (bot) => holdItem(bot, 40) },
  持っているアイテムでの成功: { finish: (bot) => holdItem(bot, 36) },
  続けて呼んだときの成功: { finish: (bot) => Promise.all([20, 40, 36].map((index) => holdItem(bot, index))) },
  空のスロットのエラー: { finish: (bot) => failed(start(bot, 21), JAPANESE) },
  範囲外のエラー: { finish: (bot) => failed(start(bot, 46), JAPANESE) },
  アイテムが消えていたエラー: {
    finish: (bot) => failed(startWhileClearing(bot, 20, "iron_pickaxe"), JAPANESE),
  },
  死亡しているときのエラー: { prepare: kill, finish: (bot) => failed(start(bot, 20), /死亡/) },
  呼んだ直後の死亡: { finish: (bot) => Promise.all([start(bot, 20), kill(bot)]) },
  切断されているときのエラー: { prepare: kick, finish: (bot) => failed(start(bot, 20), /切断/) },
  呼んだ直後の切断: { finish: (bot) => Promise.all([start(bot, 20), kick(bot)]) },
};
for (const [name, { prepare, finish }] of Object.entries(endings)) {
  test(`条件16: ${name}で終わると、イベントの処理が残らない`, options, async () => {
    const bot = await join({ respawn: false });
    await give(bot, { 20: "iron_pickaxe", 36: "dirt", 40: "stone 5" }, 36);
    await prepare?.(bot);
    const emitters = [bot, bot._client, bot.inventory] as unknown as EventEmitter[];
    const listeners = () =>
      emitters.flatMap((emitter) =>
        emitter.eventNames().flatMap((event) => emitter.rawListeners(event).map((listener) => ({ event, listener }))),
      );
    const existing = listeners();
    await finish(bot);
    // 同じイベントを待つholdItemの処理が、テストの処理より後に呼ばれることがある。
    await sleep(SETTLE_MS);
    // 切断されると、mineflayerとテストの処理は減ることがあるので、増えたものだけを調べる。
    const left = listeners().filter(
      ({ event, listener }) => !existing.some((e) => e.event === event && e.listener === listener),
    );
    assert.deepEqual(
      left.map(({ event }) => String(event)),
      [],
      "holdItemが足したイベントの処理が残っている",
    );
  });
}
