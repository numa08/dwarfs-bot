// packages/bot-tools/craft/GOAL.mdの合格条件を確かめる。先に pnpm server start を実行しておく。
// テスト名の「条件N」は、合格条件の番号を表す。
import assert from "node:assert/strict";
import type { EventEmitter } from "node:events";
import { after, afterEach, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { connectTestRcon, loadTestServer, type TestServer } from "@dwarfs-bot/test-server/connection";
import type { Rcon } from "@dwarfs-bot/test-server/rcon";
import { resetPlayer, resetWorld, START } from "@dwarfs-bot/test-server/reset";
import mineflayer, { type Bot } from "mineflayer";
import { type CraftResult, craft } from "../src/tool.ts";

const NAME = "CraftTest";
/** 参加した直後のkillでは、ボットが死亡しないことがある。 */
const AFTER_JOIN_MS = 1_000;
/** テストの準備が終わるまで待つ時間。 */
const SETUP_LIMIT_MS = 10_000;
/** 作り始めずにエラーにするまでの時間。 */
const REFUSE_LIMIT_MS = 1_000;
/** 途中で失敗したときに、エラーになるまでの時間。 */
const FAIL_LIMIT_MS = 30_000;
/** 途中で死亡か切断したときに、エラーになるまでの時間。 */
const LOST_LIMIT_MS = 50_000;
/** 戻ったあとに、処理されないエラーが出ないことを確かめる時間。 */
const QUIET_MS = 3_000;
const options = { timeout: 180_000 };
/** しゃがんでいないときの、足元から目までの高さ。 */
const EYE_HEIGHT = 1.62;

/** インデックスの範囲。 */
const MAIN = 9;
const HOTBAR = 36;
const OFFHAND = 45;

type Block = [x: number, y: number, z: number];
/** 手が届く作業台。 */
const TABLE: Block = [2, -60, 0];

/** `item replace`に渡す、アイテムと個数。例: "stone 20" */
type Items = Record<number, string>;
/** アイテムの名前ごとの個数。 */
type Counts = Record<string, number>;
/** RCONで読んだアイテム。 */
type Item = { id: string; count: number; components?: Record<string, unknown> };
/** インデックスごとの、メインとホットバーの中身。 */
type Inventory = Record<number, Item>;
type Snapshot = { inventory: Inventory; equipment: object };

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
  await waitUntilGone();
});

async function waitFor(what: string, done: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + SETUP_LIMIT_MS;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`準備の失敗: ${what}`);
    await sleep(20);
  }
}

const waitUntilGone = () =>
  waitFor("ボットがlistからいなくならない", async () => !(await rcon.send("list")).includes(NAME));

/** RCONは失敗しても文章を返すだけなので、期待した返答かどうかを確かめる。 */
async function run(command: string, expected: RegExp): Promise<void> {
  const reply = await rcon.send(command);
  assert.match(reply, expected, `RCONのコマンドが失敗した: ${command}`);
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
async function data(key: string): Promise<unknown> {
  const reply = await rcon.send(`data get entity ${NAME} ${key}`);
  if (reply.startsWith("Found no elements")) return undefined;
  const value = /entity data: (.*)$/s.exec(reply)?.[1];
  assert.ok(value !== undefined, `RCONで${key}を読めなかった: ${reply}`);
  return parseData(value);
}

async function readInventory(): Promise<Inventory> {
  const slots = (await data("Inventory")) as (Item & { Slot: number })[];
  return Object.fromEntries(slots.map(({ Slot, ...item }) => [Slot < MAIN ? Slot + HOTBAR : Slot, item] as const));
}

const readSnapshot = async (): Promise<Snapshot> => ({
  inventory: await readInventory(),
  equipment: (await data("equipment")) ?? {},
});

const shortName = (id: string) => id.replace("minecraft:", "");

function countItems(items: Item[]): Counts {
  const counts: Counts = {};
  for (const { id, count } of items) counts[shortName(id)] = (counts[shortName(id)] ?? 0) + count;
  return counts;
}

/** 地面に落ちているアイテムの、名前ごとの個数。 */
async function readDropped(): Promise<Counts> {
  const reply = await rcon.send("execute as @e[type=minecraft:item] run data get entity @s Item");
  const items = [...reply.matchAll(/entity data: (\{[^{}]*\})/g)].map(([, item]) => parseData(item as string) as Item);
  assert.equal(items.length, reply.split("entity data:").length - 1, `落ちているアイテムを読めなかった: ${reply}`);
  return countItems(items);
}

async function assertNothingDropped(): Promise<void> {
  assert.deepEqual(await readDropped(), {}, "アイテムが地面に落ちている");
}

/** チェストの材料にした分も含めた、板材の枚数。 */
const planksIn = (counts: Counts) => (counts.oak_planks ?? 0) + (counts.chest ?? 0) * 8;

/** 参加して、ワールドに出るまで待つ。持ち物は変えない。 */
async function enter(extra: { respawn?: boolean } = {}): Promise<Bot> {
  const bot = mineflayer.createBot({
    host: server.host,
    port: server.gamePort,
    username: NAME,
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
  return bot;
}

/** 地形、体力、持ち物を決まった状態にして、南を向いて立たせ、作業台を置く。 */
async function prepare(bot: Bot, tables: Block[], at: typeof START | { x: number; y: number; z: number } = START) {
  await resetWorld(rcon);
  await resetPlayer(rcon, NAME, at);
  for (const table of tables) await setBlock(bot, table, "crafting_table");
  await waitFor("位置がボットに届かない", () => {
    const { x, y, z } = bot.entity.position;
    return Math.hypot(x - at.x, y - at.y, z - at.z) < 0.01;
  });
}

async function join(tables: Block[] = [], extra: { respawn?: boolean } = {}): Promise<Bot> {
  const bot = await enter(extra);
  await prepare(bot, tables);
  return bot;
}

function blockName(bot: Bot, [x, y, z]: Block): string | undefined {
  const p = bot.entity.position;
  return bot.blockAt(p.offset(x + 0.5 - p.x, y + 0.5 - p.y, z + 0.5 - p.z))?.name;
}

async function setBlock(bot: Bot, at: Block, block: string): Promise<void> {
  await run(`setblock ${at.join(" ")} minecraft:${block}`, /^Changed the block/);
  await waitFor(`${block}がボットに届かない`, () => blockName(bot, at) === block);
}

function slotName(index: number): string {
  if (index === OFFHAND) return "weapon.offhand";
  return index >= HOTBAR ? `hotbar.${index - HOTBAR}` : `inventory.${index - MAIN}`;
}

/** スロットごとの名前と個数。 */
type Stacks = Record<number, string>;

/** ボットの側の、メインとホットバーの中身。 */
function localStacks(bot: Bot): Stacks {
  const stacks: Stacks = {};
  for (let index = MAIN; index < OFFHAND; index++) {
    const item = bot.inventory.slots[index];
    if (item) stacks[index] = `${item.name} ${item.count}`;
  }
  return stacks;
}

const remoteStacks = (inventory: Inventory): Stacks =>
  Object.fromEntries(Object.entries(inventory).map(([index, { id, count }]) => [index, `${shortName(id)} ${count}`]));

const sameStacks = (a: Stacks, b: Stacks) =>
  Object.keys(a).length === Object.keys(b).length &&
  Object.entries(a).every(([index, stack]) => b[Number(index)] === stack);

/** 持ち物を指定したものだけにし、ボットに届くまで待つ。 */
async function give(bot: Bot, items: Items): Promise<Snapshot> {
  await rcon.send(`clear ${NAME}`);
  for (const [index, item] of Object.entries(items)) {
    await run(`item replace entity ${NAME} ${slotName(Number(index))} with minecraft:${item}`, /^Replaced a slot/);
  }
  const expected: Stacks = {};
  for (const [index, item] of Object.entries(items)) {
    if (Number(index) !== OFFHAND) expected[Number(index)] = item.includes(" ") ? item : `${item} 1`;
  }
  await waitFor("持ち物がボットに届かない", () => {
    const offhand = bot.inventory.slots[OFFHAND];
    return sameStacks(localStacks(bot), expected) && Boolean(offhand) === OFFHAND in items;
  });
  const given = await readSnapshot();
  assert.deepEqual(remoteStacks(given.inventory), expected, "準備の失敗: 持ち物が違う");
  return given;
}

/** 戻った直後の、ボットの側の値。RCONを読む前に読む。 */
type Local = { stacks: Stacks; window: unknown };
const readLocal = (bot: Bot): Local => ({ stacks: localStacks(bot), window: bot.currentWindow });

/** 条件16。ボットの側の持ち物がサーバーと一致し、作業台の画面が開いていないこと。 */
function assertSynced({ stacks, window }: Local, inventory: Inventory): void {
  assert.deepEqual(stacks, remoteStacks(inventory), "ボットの側の持ち物が、サーバーの持ち物と違う");
  assert.ok(!window, "作業台の画面が開いたままになっている");
}

type Request = [item: string, count: number, ingredients: string[]];

/**
 * 「作れる」ことを、戻った直後に1回だけ読んだ持ち物で確かめる。
 * changesは、増減する個数。完成品が増えた個数を、戻り値の個数とも比べる。
 */
async function assertCrafts(bot: Bot, request: Request, changes: Counts): Promise<void> {
  const given = countItems(Object.values(await readInventory()));
  const result = await craft(bot, ...request);
  const local = readLocal(bot);
  const inventory = await readInventory();
  const expected = { ...given };
  for (const [name, change] of Object.entries(changes)) {
    expected[name] = (expected[name] ?? 0) + change;
    if (expected[name] === 0) delete expected[name];
  }
  assert.deepEqual(countItems(Object.values(inventory)), expected, "持ち物の個数が、レシピどおりに増減していない");
  await assertNothingDropped();
  const [item] = request;
  assert.deepEqual(result, { item, count: changes[item] }, "戻り値が、増えた完成品と違う");
  assertSynced(local, inventory);
}

type Outcome = { value: CraftResult; error?: never } | { value?: never; error: Error };

/** craftを呼ぶ。失敗しても拒否されないPromiseにして、あとから結果を調べられるようにする。 */
async function start(bot: Bot, ...request: Request): Promise<Outcome> {
  try {
    return { value: await craft(bot, ...request) };
  } catch (error) {
    assert.ok(error instanceof Error, "Errorではないものが投げられた");
    // 仮の関数のエラーを、仕様のエラーとみなさない。
    if (error.message === "未実装") throw error;
    return { error };
  }
}

function errorOf({ value, error }: Outcome): string {
  assert.ok(error, `エラーにならなかった: ${JSON.stringify(value)}`);
  assert.match(error.message, /[ぁ-ん]/, "エラーの文が日本語ではない");
  return error.message;
}

/** 作り始めずに、1秒以内にエラーになることを確かめ、文を返す。 */
async function refused(bot: Bot, ...request: Request): Promise<string> {
  const called = performance.now();
  const outcome = await start(bot, ...request);
  const ms = performance.now() - called;
  const message = errorOf(outcome);
  assert.ok(ms <= REFUSE_LIMIT_MS, `エラーになるまでに${ms}ミリ秒かかった: ${message}`);
  return message;
}

/** 1秒以内にエラーになり、何も変わらないことを確かめ、文を返す。 */
async function assertRefuses(bot: Bot, ...request: Request): Promise<string> {
  const given = await readSnapshot();
  const message = await refused(bot, ...request);
  const local = readLocal(bot);
  const now = await readSnapshot();
  assert.deepEqual(now, given, "エラーになったのに、持ち物が変わった");
  await assertNothingDropped();
  assertSynced(local, now.inventory);
  return message;
}

/** エラーの文に、ほかの数の一部としてではなく、その値が書かれていること。 */
function assertMentions(message: string, ...values: number[]): void {
  for (const value of values) {
    const pattern = new RegExp(`(?<![\\d.-])${String(value).replace(".", "\\.")}(?!\\d|\\.\\d)`);
    assert.match(message, pattern, `エラーの文に${value}がない`);
  }
}

const NO_SPACE = /空き/;
const NO_TABLE = /作業台/;

function assertDisconnected(message: string): void {
  assert.match(message, /切断/);
  assert.match(message, /join/);
  assert.ok(!message.includes(server.host), "エラーの文に、接続先のアドレスがある");
  assert.ok(!message.includes(String(server.gamePort)), "エラーの文に、接続先のポートがある");
}

/**
 * 条件16。イベントの処理の数を数え、あとで呼ぶと、3秒待ってから増えていないことを確かめる関数を返す。
 * 処理されないエラーは、待っている間に出れば、テストランナーがそのテストの失敗にする。
 */
function watchListeners(bot: Bot): () => Promise<void> {
  const emitters = {
    bot,
    client: bot._client,
    inventory: bot.inventory,
    world: bot.world,
  } as unknown as Record<string, EventEmitter>;
  const count = () =>
    new Map(
      Object.entries(emitters).flatMap(([owner, emitter]) =>
        emitter.eventNames().map((event) => [`${owner}の${String(event)}`, emitter.listenerCount(event)] as const),
      ),
    );
  const existing = count();
  return async () => {
    await sleep(QUIET_MS);
    // 切断すると、mineflayer自身の処理が減る。増えたものだけを、残っているとみなす。
    const left = [...count()].filter(([event, listeners]) => listeners > (existing.get(event) ?? 0));
    assert.deepEqual(left, [], "イベントの処理が残っている");
  };
}

test("条件1と16: 作業台がない所で、原木から板材を作り、続けて棒を6本頼むと8本できる", options, async () => {
  const bot = await join();
  await give(bot, { 36: "oak_log 2" });
  const assertQuiet = watchListeners(bot);
  await assertCrafts(bot, ["oak_planks", 4, ["oak_log"]], { oak_log: -1, oak_planks: 4 });
  await assertCrafts(bot, ["stick", 6, ["oak_planks"]], { oak_planks: -4, stick: 8 });
  await assertQuiet();
});

test("条件2: 同じ材料から、鉄のツルハシと斧を作り分け、材料の順番と重なりは結果を変えない", options, async () => {
  const bot = await join([TABLE]);
  const requests: Request[] = [
    ["iron_pickaxe", 1, ["iron_ingot", "stick"]],
    ["iron_axe", 1, ["iron_ingot", "stick"]],
    ["iron_pickaxe", 1, ["stick", "iron_ingot"]],
    ["iron_pickaxe", 1, ["iron_ingot", "stick", "iron_ingot"]],
  ];
  for (const request of requests) {
    await give(bot, { 20: "iron_ingot 3", 36: "stick 2" });
    await assertCrafts(bot, request, { iron_ingot: -3, stick: -2, [request[0]]: 1 });
  }
});

async function assertCraftsThreeChests(bot: Bot): Promise<void> {
  await give(bot, { 36: "oak_planks 24" });
  await assertCrafts(bot, ["chest", 3, ["oak_planks"]], { oak_planks: -24, chest: 3 });
}

test("条件3と16: チェスト3個を10回続けて頼んでも、10回とも3個できる", options, async () => {
  const bot = await join([TABLE]);
  const assertQuiet = watchListeners(bot);
  for (let i = 0; i < 10; i++) await assertCraftsThreeChests(bot);
  await assertQuiet();
});

test("条件3と16: サーバーが遅くても、チェストが3個できる", options, async () => {
  const bot = await join([TABLE]);
  try {
    await run("tick rate 5", /tick rate to 5/);
    await assertCraftsThreeChests(bot);
  } finally {
    await run("tick rate 20", /tick rate to 20/);
  }
});

test("条件4: ケーキを2個作ると、空のバケツが6個戻る", options, async () => {
  const bot = await join([TABLE]);
  const buckets = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [MAIN + i, "milk_bucket"]));
  await give(bot, { ...buckets, 20: "sugar 4", 21: "egg 2", 36: "wheat 6" });
  const changes = { milk_bucket: -6, sugar: -4, egg: -2, wheat: -6, bucket: 6, cake: 2 };
  await assertCrafts(bot, ["cake", 2, ["milk_bucket", "sugar", "egg", "wheat"]], changes);
});

const COLORS =
  "white orange magenta light_blue yellow lime pink gray light_gray cyan purple blue brown green red black".split(" ");
/** 完成品とも容器とも重ねられない、すべて違う名前の35個のアイテム。 */
const FILLERS = [
  ...COLORS.flatMap((color) => [`${color}_wool`, `${color}_concrete`]),
  "birch_log",
  "spruce_log",
  "jungle_log",
];

/** 渡したアイテムを20番のスロットから置き、残りのスロットをすべて埋める。 */
function full(...items: string[]): Items {
  const all: Items = Object.fromEntries(items.map((item, i) => [20 + i, item]));
  const empty = Array.from({ length: 36 }, (_, i) => MAIN + i).filter((index) => !(index in all));
  for (const [i, index] of empty.entries()) all[index] = `${FILLERS[i]} 64`;
  return all;
}

test("条件5: 36スロットが埋まっていても、落とさずに作れるときだけ作る", options, async () => {
  const bot = await join();
  assert.equal(Object.keys(await give(bot, full("oak_log 1")).then((g) => g.inventory)).length, 36);
  await assertCrafts(bot, ["oak_planks", 4, ["oak_log"]], { oak_log: -1, oak_planks: 4 });

  await give(bot, full("oak_log 2"));
  assert.match(await assertRefuses(bot, "oak_planks", 8, ["oak_log"]), NO_SPACE);

  await give(bot, full("oak_log 2", "oak_planks 60"));
  await assertCrafts(bot, ["oak_planks", 8, ["oak_log"]], { oak_log: -2, oak_planks: 8 });

  await give(bot, full("honey_bottle 1"));
  assert.match(await assertRefuses(bot, "sugar", 3, ["honey_bottle"]), NO_SPACE);
});

/** 持ち替えのたびに、材料の余りが別のスロットへ移る配置。 */
const SPLIT_LAYOUTS: { count: number; iron: number; empty: number[] }[] = [
  { count: 2, iron: 6, empty: [44] },
  { count: 3, iron: 9, empty: [43, 44] },
];
for (const { count, iron, empty } of SPLIT_LAYOUTS) {
  test(
    `条件5: 鉄が${iron}個と64個に分かれ、空きが${empty.length}つのとき、鉄のツルハシ${count}本を落とさない`,
    options,
    async () => {
      const bot = await join([TABLE]);
      const items: Items = { 9: `iron_ingot ${iron}`, 20: "iron_ingot 64", 30: "stick 64" };
      const rest = Array.from({ length: 36 }, (_, i) => MAIN + i).filter((i) => !(i in items) && !empty.includes(i));
      for (const [i, index] of rest.entries()) items[index] = `${FILLERS[i]} 64`;
      const given = await give(bot, items);

      const { value, error } = await start(bot, "iron_pickaxe", count, ["iron_ingot", "stick"]);
      const local = readLocal(bot);
      const now = await readSnapshot();
      await assertNothingDropped();
      assertSynced(local, now.inventory);
      // 全部作るか、1回も作らずにエラーにするかの、どちらかになる。
      if (error) {
        assert.match(error.message, NO_SPACE);
        assert.deepEqual(now, given, "エラーになったのに、持ち物が変わった");
        return;
      }
      assert.deepEqual(value, { item: "iron_pickaxe", count });
      const before = countItems(Object.values(given.inventory));
      assert.deepEqual(countItems(Object.values(now.inventory)), {
        ...before,
        iron_ingot: 64 + iron - 3 * count,
        stick: 64 - 2 * count,
        iron_pickaxe: count,
      });
    },
  );
}

const readOffhand = async () => ((await data("equipment")) as { offhand?: Item } | undefined)?.offhand;

test("条件5: 36スロットが埋まっていても、空き瓶が左手の瓶に重なるなら、砂糖を作れる", options, async () => {
  const bot = await join();
  await give(bot, { ...full("honey_bottle 1"), [OFFHAND]: "glass_bottle 1" });
  await assertCrafts(bot, ["sugar", 3, ["honey_bottle"]], { honey_bottle: -1, sugar: 3 });
  assert.deepEqual(await readOffhand(), { id: "minecraft:glass_bottle", count: 2 });
});

test("条件5: 左手の空き瓶が64個で重ねられないときは、空きのエラーになる", options, async () => {
  const bot = await join();
  await give(bot, { ...full("honey_bottle 1"), [OFFHAND]: "glass_bottle 64" });
  assert.match(await assertRefuses(bot, "sugar", 3, ["honey_bottle"]), NO_SPACE);
});

/** サーバーから見た、水平の向き。南が0、東が-90。 */
async function readYaw(): Promise<number> {
  const [yaw] = (await data("Rotation")) as [number, number];
  return ((((yaw + 180) % 360) + 360) % 360) - 180;
}

async function faceSouth(bot: Bot): Promise<void> {
  await bot.look(Math.PI, 0, true);
  await waitFor("南を向かない", async () => Math.abs(await readYaw()) < 1);
}

test("条件6: 近いほうの作業台を使い、そちらを向く。2×2で作れるものでは、向きが変わらない", options, async () => {
  const bot = await join([TABLE, [-4, -60, 0]]);
  await give(bot, { 20: "oak_log 1", 36: "oak_planks 8" });
  await faceSouth(bot);
  await assertCrafts(bot, ["chest", 1, ["oak_planks"]], { oak_planks: -8, chest: 1 });
  const yaw = await readYaw();
  assert.ok(Math.abs(yaw + 90) < 10, `東を向いていない: ${yaw}`);

  await faceSouth(bot);
  const rotation = await data("Rotation");
  await assertCrafts(bot, ["oak_planks", 4, ["oak_log"]], { oak_log: -1, oak_planks: 4 });
  assert.deepEqual(await data("Rotation"), rotation, "2×2で作れるもので、向きが変わった");
});

/** 目から、東にある作業台の一番近い所までが、指定した距離になるように立たせる。 */
async function standAway(bot: Bot, table: Block, distance: number): Promise<void> {
  const [x, y, z] = table;
  // 目は作業台の上面より高いので、一番近い所は、西の面の上の辺にある。
  const above = EYE_HEIGHT - 1;
  await prepare(bot, [table], { x: x - Math.sqrt(distance ** 2 - above ** 2), y, z: z + 0.5 });
}

test("条件7: 目から4.4ブロックの作業台は、壁の向こうでも使え、4.6ブロックの作業台は使えない", options, async () => {
  const bot = await enter();
  const table: Block = [6, -60, 0];
  const request: Request = ["chest", 1, ["oak_planks"]];
  const changes = { oak_planks: -8, chest: 1 };

  await standAway(bot, table, 4.4);
  await give(bot, { 36: "oak_planks 8" });
  await assertCrafts(bot, request, changes);

  await standAway(bot, table, 4.6);
  await give(bot, { 36: "oak_planks 8" });
  assert.match(await assertRefuses(bot, ...request), NO_TABLE);

  await standAway(bot, table, 4.4);
  await run("fill 4 -60 -4 4 -56 4 minecraft:stone", /filled 45 block/);
  await waitFor("壁がボットに届かない", () => blockName(bot, [4, -56, 4]) === "stone");
  await give(bot, { 36: "oak_planks 8" });
  await assertCrafts(bot, request, changes);
});

/** サーバーから見て、しゃがんでいるか。条件に合わないとき、RCONの返答は空になる。 */
async function isSneaking(): Promise<boolean> {
  const predicate = '{condition:"minecraft:entity_properties",entity:"this",predicate:{flags:{is_sneaking:true}}}';
  const reply = await rcon.send(`execute as ${NAME} run execute if predicate ${predicate}`);
  assert.match(reply, /^(Test passed.*)?$/, "RCONでしゃがんでいるかを読めなかった");
  return reply !== "";
}

test("条件8: しゃがんでいると、3×3はブロックを置かずにエラーになり、2×2は作れる", options, async () => {
  const bot = await join([TABLE]);
  await give(bot, { 20: "oak_log 1", 36: "oak_planks 8" });
  bot.setQuickBarSlot(0);
  bot.setControlState("sneak", true);
  await waitFor("しゃがまない", isSneaking);
  await waitFor(
    "板材を手に持たない",
    async () => ((await data("SelectedItem")) as Item)?.id === "minecraft:oak_planks",
  );

  assert.match(await assertRefuses(bot, "chest", 1, ["oak_planks"]), /しゃが/);
  await run("fill -8 -60 -8 8 -54 8 minecraft:air replace minecraft:oak_planks", /^No blocks were filled/);

  await assertCrafts(bot, ["oak_planks", 4, ["oak_log"]], { oak_log: -1, oak_planks: 4 });
  assert.ok(await isSneaking(), "しゃがむのをやめている");
});

test("条件9: ない名前と、レシピのないアイテムは、区別できるエラーになる", options, async () => {
  const bot = await join();
  await give(bot, { 36: "oak_log 2" });
  const messages: string[] = [];
  for (const item of ["no_such_item", "dirt"]) {
    const message = await assertRefuses(bot, item, 1, ["oak_log"]);
    assert.ok(message.includes(item), `エラーの文に、渡された名前がない: ${message}`);
    messages.push(message.replaceAll(item, ""));
  }
  assert.notEqual(messages[0], messages[1], "2つのエラーの文が、名前のほかは同じ");
});

test("条件9: 1以上の整数ではないcountは、エラーになる", options, async () => {
  const bot = await join();
  await give(bot, { 36: "oak_log 2" });
  for (const count of [0, -1, 1.5, Number.NaN]) {
    const message = await assertRefuses(bot, "oak_planks", count, ["oak_log"]);
    assertMentions(message, count);
    assert.match(message, /1以上の整数/);
  }
});

test("条件9: 64回を超えるときと、材料が足りないときは、判断に使う個数をエラーで伝える", options, async () => {
  const bot = await join([TABLE]);
  await give(bot, { 20: "oak_log 64", 36: "oak_log 64" });
  assertMentions(await assertRefuses(bot, "oak_planks", 257, ["oak_log"]), 64, 256);

  await give(bot, { [OFFHAND]: "oak_log 1" });
  const offhand = await assertRefuses(bot, "oak_planks", 4, ["oak_log"]);
  assert.match(offhand, /oak_log/);
  assertMentions(offhand, 1, 0);

  await give(bot, { 36: "oak_planks 7" });
  const planks = await assertRefuses(bot, "chest", 1, ["oak_planks"]);
  assert.match(planks, /oak_planks/);
  assertMentions(planks, 8, 7);
});

/** エラーの文に、その個数の材料が書かれている所。GOAL.mdの例の「oak_planks×8」の形を読む。 */
const materials = (message: string) =>
  [...message.matchAll(/([a-z_]+)\s*×\s*(\d+)/g)].map(([, name, count]) => `${name} ${count}`);

test("条件10: 材料の名前が一致しないと、作れるものを先頭に、レシピを5通りまでエラーで伝える", options, async () => {
  const bot = await join([TABLE]);
  await give(bot, { 36: "oak_planks 8" });
  for (const ingredients of [["oak_log"], ["oak_planks", "stick"], []]) {
    const message = await assertRefuses(bot, "chest", 1, ingredients);
    for (const name of ["chest", ...ingredients]) assert.ok(message.includes(name), `文に${name}がない: ${message}`);
    const listed = materials(message);
    const planks = listed.filter((material) => /^[a-z_]+_planks 8$/.test(material));
    assert.equal(planks.length, 5, `レシピが5通りではない: ${message}`);
    assert.equal(new Set(planks).size, 5, `同じレシピが重なっている: ${message}`);
    assert.deepEqual(
      listed.slice(0, 2),
      ["oak_planks 8", "chest 1"],
      `今の持ち物で作れるレシピが最初にない: ${message}`,
    );
    assert.match(message, /(?<!\d)12通り/);
    assert.match(message, /過不足なく/);
  }
  const message = await assertRefuses(bot, "iron_pickaxe", 1, ["stick"]);
  assert.deepEqual(new Set(materials(message)), new Set(["iron_ingot 3", "stick 2", "iron_pickaxe 1"]), message);
  assert.match(message, /過不足なく/);
});

type Interrupted = { message: string; local: Local };

/** 板材32枚でチェストを4個頼み、1個以上できてからinterruptを行い、制限時間内のエラーの文を返す。 */
async function craftInterrupted(
  bot: Bot,
  interrupt: () => Promise<void>,
  limitMs: number,
  onCalled: () => void = () => {},
): Promise<Interrupted> {
  let settled = false;
  const calling = start(bot, "chest", 4, ["oak_planks"]);
  const settling = calling.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  onCalled();
  const made = async () => (countItems(Object.values(await readInventory())).chest ?? 0) >= 1;
  const deadline = Date.now() + SETUP_LIMIT_MS;
  while (!settled && !(await made())) {
    assert.ok(Date.now() < deadline, "準備の失敗: チェストが1個もできない");
  }
  // 1個もできないうちに終わっていれば、ここで仮の関数のエラーを伝える。
  if (settled) assert.fail(`準備の失敗: 途中で止める前に終わった: ${JSON.stringify(await calling)}`);
  const since = performance.now();
  await interrupt();
  await settling;
  const local = readLocal(bot);
  const ms = performance.now() - since;
  const message = errorOf(await calling);
  assert.ok(ms <= limitMs, `エラーになるまでに${ms}ミリ秒かかった: ${message}`);
  return { message, local };
}

const removeTable = () => run(`setblock ${TABLE.join(" ")} minecraft:air`, /^Changed the block/);

const INTERRUPTS: { name: string; interrupt: () => Promise<void>; next: Block }[] = [
  { name: "作業台を消す", interrupt: removeTable, next: TABLE },
  {
    name: "作業台から離す",
    interrupt: () => run(`tp ${NAME} 20.5 -60 0.5`, /^Teleported/),
    next: [22, -60, 0],
  },
];
for (const { name, interrupt, next } of INTERRUPTS) {
  test(`条件11と16: 途中で${name}と、何も失わずにエラーになり、残りの板材でまた作れる`, options, async () => {
    const bot = await join([TABLE]);
    await give(bot, { 36: "oak_planks 32" });
    const assertQuiet = watchListeners(bot);
    const { message, local } = await craftInterrupted(bot, interrupt, FAIL_LIMIT_MS);
    const inventory = await readInventory();
    await assertNothingDropped();
    const counts = countItems(Object.values(inventory));
    assert.equal(planksIn(counts), 32, `材料か完成品がなくなった: ${JSON.stringify(counts)}`);
    assertMentions(message, counts.chest ?? 0);
    assertSynced(local, inventory);
    await assertQuiet();

    await setBlock(bot, next, "crafting_table");
    await assertCrafts(bot, ["chest", 1, ["oak_planks"]], { oak_planks: -8, chest: 1 });
  });
}

const kill = () => run(`kill ${NAME}`, /^Killed/);
const kick = () => run(`kick ${NAME}`, /^Kicked/);

test("条件12と16: 途中で死亡すると、何も失わずにエラーになり、復活したあとに作れる", options, async () => {
  const bot = await join([TABLE]);
  // 復活したボットが、落ちているアイテムを拾わないように、離れた所で復活させる。
  await run(`spawnpoint ${NAME} -30 -60 0`, /spawn point/i);
  await give(bot, { 36: "oak_planks 32" });
  const assertQuiet = watchListeners(bot);
  const { message, local } = await craftInterrupted(bot, kill, LOST_LIMIT_MS);
  assert.match(message, /死亡/);
  assert.ok(!local.window, "作業台の画面が開いたままになっている");
  const [held, dropped] = [countItems(Object.values(await readInventory())), await readDropped()];
  assert.equal(
    planksIn(held) + planksIn(dropped),
    32,
    `材料か完成品がなくなった: ${JSON.stringify({ held, dropped })}`,
  );
  await assertQuiet();

  await waitFor("復活しない", async () => bot.health > 0 && ((await data("Health")) as number) > 0);
  await prepare(bot, [TABLE]);
  await give(bot, { 36: "oak_planks 8" });
  await assertCrafts(bot, ["chest", 1, ["oak_planks"]], { oak_planks: -8, chest: 1 });
});

test("条件12と16: 死亡しているボットで呼ぶと、死亡を伝えるエラーになる", options, async () => {
  const bot = await join([TABLE], { respawn: false });
  await give(bot, { 20: "oak_log 1", 36: "oak_planks 8" });
  const died = new Promise<void>((resolve) => bot.once("death", () => resolve()));
  await kill();
  await died;
  const assertQuiet = watchListeners(bot);
  assert.match(await refused(bot, "chest", 1, ["oak_planks"]), /死亡/);
  assert.match(await refused(bot, "oak_planks", 4, ["oak_log"]), /死亡/);
  await assertQuiet();
});

test(
  "条件13と16: 途中で切断されると、何も失わずにエラーになり、そのあとの呼び出しもエラーになる",
  options,
  async () => {
    const bot = await join([TABLE]);
    await give(bot, { 36: "oak_planks 32" });
    const assertQuiet = watchListeners(bot);
    const { message, local } = await craftInterrupted(bot, kick, LOST_LIMIT_MS);
    assertDisconnected(message);
    assert.ok(!local.window, "作業台の画面が開いたままになっている");
    assertDisconnected(await refused(bot, "chest", 1, ["oak_planks"]));
    await assertQuiet();

    await waitUntilGone();
    await enter();
    const counts = countItems(Object.values(await readInventory()));
    assert.equal(planksIn(counts), 32, `材料か完成品がなくなった: ${JSON.stringify(counts)}`);
  },
);

test("条件14: 待たずに続けて頼むと、先にできた板材から、棒も作れる", options, async () => {
  const bot = await join();
  await give(bot, { 36: "oak_log 1" });
  const results = await Promise.all([craft(bot, "oak_planks", 4, ["oak_log"]), craft(bot, "stick", 4, ["oak_planks"])]);
  const local = readLocal(bot);
  const inventory = await readInventory();
  assert.deepEqual(countItems(Object.values(inventory)), { oak_planks: 2, stick: 4 });
  await assertNothingDropped();
  assert.deepEqual(results, [
    { item: "oak_planks", count: 4 },
    { item: "stick", count: 4 },
  ]);
  assertSynced(local, inventory);
});

test("条件14: 先の呼び出しが途中で失敗しても、待っていた呼び出しは作れる", options, async () => {
  const bot = await join([TABLE]);
  await give(bot, { 20: "oak_log 1", 36: "oak_planks 32" });
  let next: Promise<Outcome> | undefined;
  await craftInterrupted(bot, removeTable, FAIL_LIMIT_MS, () => {
    next = start(bot, "oak_planks", 4, ["oak_log"]);
    // 先の呼び出しの確認で失敗したときに、処理されないエラーにしない。
    next.catch(() => {});
  });
  const outcome = await next;
  const inventory = await readInventory();
  assert.deepEqual(outcome, { value: { item: "oak_planks", count: 4 } });
  const counts = countItems(Object.values(inventory));
  assert.equal(counts.oak_log, undefined, "原木が残っている");
  assert.equal(planksIn(counts), 32 + 4, `板材の枚数が違う: ${JSON.stringify(counts)}`);
  await assertNothingDropped();
});

test("条件15: 原木64個から、板材を256枚作れる", options, async () => {
  const bot = await join();
  await give(bot, { 36: "oak_log 64" });
  await assertCrafts(bot, ["oak_planks", 256, ["oak_log"]], { oak_log: -64, oak_planks: 256 });
});

test("条件15: 板材512枚から、チェストを64個、90秒以内に作れる", options, async () => {
  const bot = await join([TABLE]);
  await give(bot, Object.fromEntries(Array.from({ length: 8 }, (_, i) => [MAIN + i, "oak_planks 64"])));
  const called = performance.now();
  await assertCrafts(bot, ["chest", 64, ["oak_planks"]], { oak_planks: -512, chest: 64 });
  const ms = performance.now() - called;
  assert.ok(ms <= 90_000, `${ms}ミリ秒かかった`);
});

test("条件16: 作り始めずにエラーになっても、イベントの処理が残らない", options, async () => {
  const bot = await join();
  await give(bot, { 36: "oak_planks 8" });
  const assertQuiet = watchListeners(bot);
  assert.match(await assertRefuses(bot, "chest", 1, ["oak_planks"]), NO_TABLE);
  await assertRefuses(bot, "stick", 4, ["oak_log"]);
  await assertQuiet();
});
