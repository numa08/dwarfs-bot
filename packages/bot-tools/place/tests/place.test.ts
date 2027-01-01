// packages/bot-tools/place/GOAL.mdの合格条件を確かめる。先に pnpm server start を実行しておく。
// テスト名の「条件N」は、合格条件の番号を表す。
import assert from "node:assert/strict";
import type { EventEmitter } from "node:events";
import { after, afterEach, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { connectTestRcon, loadTestServer } from "@dwarfs-bot/test-server/connection";
import type { Rcon } from "@dwarfs-bot/test-server/rcon";
import { resetPlayer, resetWorld, START } from "@dwarfs-bot/test-server/reset";
import mineflayer, { type Bot } from "mineflayer";
import { type PlaceResult, place } from "../src/tool.ts";

const NAME = "PlaceTest";
/** 参加した直後のkillでは、ボットが死亡しないことがある。 */
const AFTER_JOIN_MS = 1_000;
/** RCONで変えた地形や持ち物が、ボットに届くまで待つ時間。 */
const TERRAIN_MS = 500;
/** 操作をやめてから、滑って止まるまで待つ時間。 */
const SLIDE_MS = 500;
/** 目の高さ。 */
const EYE = 1.62;
const options = { timeout: 90_000 };
/** mineflayerの向き。 */
const YAW_EAST = -Math.PI / 2;

type Position = { x: number; y: number; z: number };
/** ブロックの座標。 */
type Block = [x: number, y: number, z: number];
/** ブロックの座標と、そこにあるブロック。`oak_slab[type=bottom]`のように、状態も書ける。 */
type Placement = [at: Block, block: string];

let rcon: Rcon;
let bots: Bot[] = [];

before(async () => {
  rcon = await connectTestRcon();
});
after(async () => {
  if (!rcon) return;
  await resetWorld(rcon);
  rcon.close();
});
afterEach(async () => {
  for (const bot of bots) if (!bot._client.ended) bot._client.socket.destroy();
  const names = bots.map((bot) => bot.username);
  bots = [];
  const deadline = Date.now() + 10_000;
  for (;;) {
    const reply = await rcon.send("list");
    const listed = reply
      .slice(reply.indexOf(":") + 1)
      .split(",")
      .map((name) => name.trim());
    if (!names.some((name) => listed.includes(name))) return;
    if (Date.now() > deadline) throw new Error("ボットがlistからいなくならない");
    await sleep(50);
  }
});

/** RCONは失敗しても文章を返すだけなので、期待した返答かどうかを確かめる。 */
async function run(command: string, expected: RegExp): Promise<void> {
  const reply = await rcon.send(command);
  assert.match(reply, expected, `RCONのコマンドが失敗した: ${command}`);
}

const setBlock = (at: Block, block: string) => run(`setblock ${at.join(" ")} minecraft:${block}`, /^Changed the block/);

async function executeIf(condition: string): Promise<boolean> {
  const command = `execute if ${condition}`;
  const reply = await rcon.send(command);
  assert.match(reply, /^Test (passed|failed)/, `RCONのコマンドが失敗した: ${command}`);
  return reply.startsWith("Test passed");
}

const isBlock = (at: Block, block: string) => executeIf(`block ${at.join(" ")} minecraft:${block}`);

async function assertBlock(at: Block, block: string): Promise<void> {
  assert.ok(await isBlock(at, block), `${at.join(" ")}が${block}ではない`);
}

async function numbers(name: string, key: string): Promise<number[]> {
  const reply = await rcon.send(`data get entity ${name} ${key}`);
  const value = /entity data: (.*)$/s.exec(reply)?.[1];
  assert.ok(value !== undefined, `RCONで${key}を読めなかった: ${reply}`);
  return (value.match(/-?\d+(\.\d+)?(E-?\d+)?/g) ?? []).map(Number);
}

async function position(bot: Bot): Promise<Position> {
  const [x, y, z] = await numbers(bot.username, "Pos");
  assert.ok(x !== undefined && y !== undefined && z !== undefined, "RCONの位置を読み取れなかった");
  return { x, y, z };
}

/** RCONで読んだ向き。度で、yawは0が南(+z)、-90が東(+x)。pitchは正が下。 */
async function rotation(bot: Bot): Promise<{ yaw: number; pitch: number }> {
  const [yaw, pitch] = await numbers(bot.username, "Rotation");
  assert.ok(yaw !== undefined && pitch !== undefined, "RCONの向きを読み取れなかった");
  return { yaw, pitch };
}

/** 2つの角度（度）の差。 */
const angle = (a: number, b: number) => Math.abs(((((a - b) % 360) + 540) % 360) - 180);

/** 視線が、ブロックの上の面を通るか。 */
function looksAtTop(from: Position, { yaw, pitch }: { yaw: number; pitch: number }, [x, y, z]: Block): boolean {
  const [ry, rp] = [(yaw * Math.PI) / 180, (pitch * Math.PI) / 180];
  const distance = (from.y + EYE - (y + 1)) / Math.sin(rp);
  const hitX = from.x - Math.sin(ry) * Math.cos(rp) * distance;
  const hitZ = from.z + Math.cos(ry) * Math.cos(rp) * distance;
  const margin = 0.02;
  const inside = (value: number, low: number) => value >= low - margin && value <= low + 1 + margin;
  return distance > 0 && inside(hitX, x) && inside(hitZ, z);
}

/** ボットが持つ地形の、その座標のブロックの名前。 */
function localBlock(bot: Bot, [x, y, z]: Block): string | undefined {
  const p = bot.entity.position;
  return bot.blockAt(p.offset(x + 0.5 - p.x, y + 0.5 - p.y, z + 0.5 - p.z))?.name;
}

/** 参加し、体力、持ち物、復活する場所を決まった状態にして、原点に立たせる。選んでいる欄は0にする。 */
async function join(username = NAME, extra: { respawn?: boolean } = {}): Promise<Bot> {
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
  await sleep(AFTER_JOIN_MS);
  await resetPlayer(rcon, username);
  // 選んでいる欄は、前に参加したときのまま残る。
  await select(bot, 0);
  return bot;
}

/** 別々の名前で、指定した数のボットを参加させる。 */
function joinMany(count: number): Promise<Bot[]> {
  return Promise.all(Array.from({ length: count }, (_, i) => join(`${NAME}_${i}`)));
}

/** 地形を平らに戻してからブロックを置き、ボットを立たせる。 */
async function build(blocks: Placement[], stands: [bot: Bot, at?: Position][]): Promise<void> {
  await resetWorld(rcon);
  for (const [at, block] of blocks) await setBlock(at, block);
  await sleep(TERRAIN_MS);
  for (const [bot, at = START] of stands) await resetPlayer(rcon, bot.username, at);
  await sleep(TERRAIN_MS);
}

type Stack = { slot: number; id: string; count: number };

/** RCONで読んだ持ち物。欄の番号は、0〜8が手に持つ欄、9〜35がそのほかの欄。防具と左手は含まない。 */
async function inventory(bot: Bot): Promise<Stack[]> {
  const reply = await rcon.send(`data get entity ${bot.username} Inventory`);
  const list = /entity data: \[(.*)\]$/s.exec(reply)?.[1];
  assert.ok(list !== undefined, `RCONで持ち物を読めなかった: ${reply}`);
  return (list.match(/\{[^{}]*\}/g) ?? [])
    .map((stack) => ({
      slot: Number(/Slot: (\d+)b/.exec(stack)?.[1]),
      id: /id: "minecraft:(\w+)"/.exec(stack)?.[1] ?? stack,
      count: Number(/count: (\d+)/.exec(stack)?.[1]),
    }))
    .sort((a, b) => a.slot - b.slot);
}

async function selectedSlot(bot: Bot): Promise<number> {
  const [slot] = await numbers(bot.username, "SelectedItemSlot");
  assert.ok(slot !== undefined, "RCONの選んでいる欄を読み取れなかった");
  return slot;
}

/** 手に持つ欄を選び、サーバーに届くまで待つ。 */
async function select(bot: Bot, slot: number): Promise<void> {
  bot.setQuickBarSlot(slot);
  await sleep(TERRAIN_MS);
  assert.equal(await selectedSlot(bot), slot, "準備の失敗: 選んでいる欄が変わらない");
}

/** 持ち物と左手と、選んでいる欄。 */
const belongings = async (bot: Bot) => ({
  stacks: await inventory(bot),
  offhand: await rcon.send(`data get entity ${bot.username} equipment`),
  selected: await selectedSlot(bot),
});

/** 欄にアイテムを入れる。欄は、手なら`weapon.mainhand`、左手なら`weapon.offhand`、ほかは`inventory.0`（欄9）など。 */
const give = (bot: Bot, slot: string, item: string, count = 1) =>
  run(`item replace entity ${bot.username} ${slot} with minecraft:${item} ${count}`, /^Replaced a slot/);

async function hold(bot: Bot, item: string, count = 1): Promise<void> {
  await give(bot, "weapon.mainhand", item, count);
  await sleep(TERRAIN_MS);
}

/** 1つのテストの中の、場合ごとの確認。失敗したときに、どの場合かを示す。testを入れ子にすると、afterEachがボットを切断する。 */
async function step(name: string, check: () => Promise<void>): Promise<void> {
  try {
    await check();
  } catch (error) {
    throw new Error(`「${name}」で失敗した: ${error instanceof Error ? error.message : error}`, { cause: error });
  }
}

async function assertBlocks(blocks: Placement[]): Promise<void> {
  for (const [at, block] of blocks) await assertBlock(at, block);
}

/** 行動の前後で、指定した場所のブロック、持ち物、選んでいる欄が変わらないことを確かめる。 */
async function assertUnchanged<T>(bot: Bot, blocks: Placement[], action: () => Promise<T>): Promise<T> {
  await assertBlocks(blocks);
  const held = await belongings(bot);
  const result = await action();
  // 遅れて変わることがないかも確かめる。
  await sleep(300);
  await assertBlocks(blocks);
  assert.deepEqual(await belongings(bot), held, "持ち物か、選んでいる欄が変わった");
  return result;
}

type Outcome = ({ value: PlaceResult; error?: never } | { value?: never; error: Error }) & {
  /** 呼んでから終わるまでのミリ秒。 */
  ms: number;
};
type Placing = { outcome: Promise<Outcome>; current(): Outcome | undefined };

/** placeを呼ぶ。失敗しても拒否されないPromiseにして、テストがあとから結果を調べられるようにする。 */
function start(bot: Bot, at: Block): Placing {
  const called = performance.now();
  let current: Outcome | undefined;
  const finish = (result: { value: PlaceResult } | { error: Error }) => {
    current = { ...result, ms: performance.now() - called };
    return current;
  };
  const outcome = place(bot, ...at).then(
    (value) => finish({ value }),
    (error: Error) => finish({ error }),
  );
  return { outcome, current: () => current };
}

/** 置けて、結果が期待どおりであることを確かめる。 */
async function assertPlaced(placing: Placing, [x, y, z]: Block, block: string, remaining: number): Promise<void> {
  const { value, error, ms } = await placing.outcome;
  if (error) throw error;
  assert.deepEqual(value, { block, x, y, z, remaining });
  assert.ok(ms < 5_000, `戻るまでに${ms}ミリ秒かかった`);
}

async function failed(placing: Placing, message: RegExp): Promise<{ message: string; ms: number }> {
  const { value, error, ms } = await placing.outcome;
  assert.ok(error, `エラーにならなかった: ${JSON.stringify(value)}`);
  assert.match(error.message, message);
  return { message: error.message, ms };
}

const between = (value: number, min: number, max: number, what: string) =>
  assert.ok(value >= min && value <= max, `${what}が${min}〜${max}ではない: ${value}`);

const sleepUntil = (time: number) => sleep(Math.max(0, time - Date.now()));

const EMPTY_HAND = /何も持って/;
const OCCUPIED = /埋まって/;
const NO_NEIGHBOR = /隣/;
const TOO_FAR = /届/;
const HIDDEN = /隠/;
const REJECTED = /認め/;

/** 立っている場所の2マス東の、地面の上。 */
const SPOT: Block = [2, -60, 0];
const FLOOR: Placement = [[2, -61, 0], "grass_block"];

/** z座標を離して、1人ずつ別の場所に立たせるときの、立つ位置。 */
const lane = (z: number): Position => ({ ...START, z: z + 0.5 });

test("条件1: 地面の上に土を置くと、土が1個減り、付けた面のほうを向いている", options, async () => {
  const bot = await join();
  await build([], [[bot]]);
  await select(bot, 2);
  await hold(bot, "dirt", 5);
  assert.deepEqual(await inventory(bot), [{ slot: 2, id: "dirt", count: 5 }]);
  assert.ok(!looksAtTop(await position(bot), await rotation(bot), FLOOR[0]), "置く前から、付ける面を向いている");

  await assertPlaced(start(bot, SPOT), SPOT, "dirt", 4);
  await assertBlock(SPOT, "dirt");
  assert.deepEqual(await inventory(bot), [{ slot: 2, id: "dirt", count: 4 }]);
  assert.equal(await selectedSlot(bot), 2);
  await sleep(200);
  const facing = await rotation(bot);
  assert.ok(looksAtTop(await position(bot), facing, FLOOR[0]), `付けた面を向いていない: ${JSON.stringify(facing)}`);
});

test("条件2: 壁の東西南北の側面、天井の下、床の上に、それぞれ土を置ける", options, async () => {
  const cases: { name: string; at: Block; support: Block }[] = [
    { name: "壁の西の面", at: [2, -59, 0], support: [3, -59, 0] },
    { name: "壁の東の面", at: [-2, -59, 0], support: [-3, -59, 0] },
    { name: "壁の北の面", at: [0, -59, 2], support: [0, -59, 3] },
    { name: "壁の南の面", at: [0, -59, -2], support: [0, -59, -3] },
    { name: "天井の下", at: [2, -58, 0], support: [2, -57, 0] },
    { name: "床の上", at: [2, -59, 0], support: [2, -60, 0] },
  ];
  const all = await joinMany(cases.length);
  const targets = cases.map(({ name, at, support }, i) => {
    const z = i * 12 - 30;
    const shift = ([x, y, dz]: Block): Block => [x, y, z + dz];
    return { name, z, bot: all[i] as Bot, at: shift(at), support: shift(support) };
  });
  await build(
    targets.map(({ support }) => [support, "stone"]),
    targets.map(({ bot, z }) => [bot, lane(z)]),
  );
  for (const { bot } of targets) await hold(bot, "dirt", 5);
  for (const { name, bot, at, support } of targets) {
    await step(name, async () => {
      await assertPlaced(start(bot, at), at, "dirt", 4);
      await assertBlock(at, "dirt");
      await assertBlock(support, "stone");
      assert.deepEqual(await inventory(bot), [{ slot: 0, id: "dirt", count: 4 }]);
    });
  }
});

test("条件3: 手に石、ほかの欄に土を持って置くと、石だけが減る", options, async () => {
  const bot = await join();
  await build([], [[bot]]);
  await select(bot, 3);
  await give(bot, "hotbar.0", "dirt", 6);
  await give(bot, "inventory.5", "dirt", 7);
  await hold(bot, "stone", 3);
  const others = [
    { slot: 0, id: "dirt", count: 6 },
    { slot: 14, id: "dirt", count: 7 },
  ];
  await assertPlaced(start(bot, SPOT), SPOT, "stone", 2);
  await assertBlock(SPOT, "stone");
  assert.deepEqual(
    (await inventory(bot)).filter(({ id }) => id === "dirt"),
    others,
  );
  assert.deepEqual(
    (await inventory(bot)).filter(({ id }) => id !== "dirt"),
    [{ slot: 3, id: "stone", count: 2 }],
  );
  assert.equal(await selectedSlot(bot), 3);
});

test("条件4: remainingはほかの欄の分も含み、手の分を使い切っても補充しない", options, async () => {
  const bot = await join();
  await build([], [[bot]]);
  const second: Block = [-2, -60, 0];
  const third: Block = [0, -60, 2];
  await give(bot, "inventory.5", "dirt", 3);
  await hold(bot, "dirt", 2);
  await assertPlaced(start(bot, SPOT), SPOT, "dirt", 4);
  await assertPlaced(start(bot, second), second, "dirt", 3);
  assert.deepEqual(await inventory(bot), [{ slot: 14, id: "dirt", count: 3 }]);
  await assertBlock(SPOT, "dirt");
  await assertBlock(second, "dirt");
  await assertUnchanged(bot, [[third, "air"]], () => failed(start(bot, third), EMPTY_HAND));
});

test("条件4: ほかの欄に土がなければ、最後の1個を置いたときのremainingは0になる", options, async () => {
  const bot = await join();
  await build([], [[bot]]);
  // 左手の分は数えない。
  await give(bot, "weapon.offhand", "dirt", 7);
  await hold(bot, "dirt", 1);
  await assertPlaced(start(bot, SPOT), SPOT, "dirt", 0);
  await assertBlock(SPOT, "dirt");
  assert.deepEqual(await inventory(bot), []);
});

test("条件5: 背の低い草、1層の雪、水、溶岩のある場所に土を置くと、土に置き換わる", options, async () => {
  const cases: Placement[] = [
    [[2, -60, -15], "short_grass"],
    [[2, -60, -5], "snow[layers=1]"],
    [[2, -61, 5], "water"],
    [[2, -61, 15], "lava"],
  ];
  const all = await joinMany(cases.length);
  await build(
    cases,
    cases.map(([at], i) => [all[i] as Bot, lane(at[2])]),
  );
  for (const bot of all) await hold(bot, "dirt", 5);
  for (const [i, [at, block]] of cases.entries()) {
    await step(block, async () => {
      await assertBlock(at, block);
      await assertPlaced(start(all[i] as Bot, at), at, "dirt", 4);
      await assertBlock(at, "dirt");
    });
  }
});

/** サーバーから見て、しゃがんでいるか。条件に合わないとき、RCONの返答は空になる。 */
async function isSneaking(bot: Bot): Promise<boolean> {
  const predicate = '{condition:"minecraft:entity_properties",entity:"this",predicate:{flags:{is_sneaking:true}}}';
  const reply = await rcon.send(`execute as ${bot.username} run execute if predicate ${predicate}`);
  assert.match(reply, /^(Test passed.*)?$/, "RCONでしゃがんでいるかを読めなかった");
  return reply !== "";
}

test("条件6: 右クリックで動くブロックの上に置け、相手は動かず、しゃがむ操作は元に戻る", options, async () => {
  const cases: { name: string; support: string; sneak: boolean }[] = [
    { name: "チェスト", support: "chest", sneak: false },
    { name: "作業台", support: "crafting_table", sneak: false },
    { name: "トラップドア", support: "oak_trapdoor[half=bottom,open=false]", sneak: false },
    { name: "レバー", support: "lever[face=floor,powered=false]", sneak: false },
    { name: "初めからしゃがんでいるときのチェスト", support: "chest", sneak: true },
  ];
  const all = await joinMany(cases.length);
  const targets = cases.map((c, i) => ({ ...c, bot: all[i] as Bot, z: i * 10 - 20 }));
  await build(
    targets.map(({ support, z }) => [[2, -60, z], support]),
    targets.map(({ bot, z }) => [bot, lane(z)]),
  );
  for (const { bot, sneak } of targets) {
    bot.setControlState("sneak", sneak);
    await hold(bot, "dirt", 5);
  }
  for (const { name, bot, support, sneak, z } of targets) {
    await step(name, async () => {
      const at: Block = [2, -59, z];
      assert.equal(await isSneaking(bot), sneak, "準備の失敗: しゃがむ操作が届いていない");
      await assertPlaced(start(bot, at), at, "dirt", 4);
      await assertBlock(at, "dirt");
      await assertBlock([2, -60, z], support);
      await sleep(200);
      await assertBlock([2, -60, z], support);
      assert.equal(await isSneaking(bot), sneak, "しゃがむ操作が、呼ばれる前の状態に戻っていない");
    });
  }
});

test("条件7: 下のハーフブロックを2枚重ねにせず、指定した座標に置くか、エラーにする", options, async () => {
  const [walled, alone, same, snowy] = (await joinMany(4)) as [Bot, Bot, Bot, Bot];
  const bottom = "oak_slab[type=bottom]";
  await build(
    [
      [[2, -60, -15], bottom],
      [[3, -59, -15], "stone"],
      [[2, -60, -5], bottom],
      [[2, -60, 5], bottom],
      [[2, -60, 15], "snow[layers=1]"],
    ],
    [
      [walled, lane(-15)],
      [alone, lane(-5)],
      [same, lane(5)],
      [snowy, lane(15)],
    ],
  );
  for (const bot of [walled, alone, same]) await hold(bot, "oak_slab", 5);
  await hold(snowy, "snow", 5);

  await step("横に石の壁があれば、指定した座標に置かれる", async () => {
    const at: Block = [2, -59, -15];
    await assertPlaced(start(walled, at), at, "oak_slab", 4);
    await assertBlock(at, "oak_slab");
    assert.ok(!(await isBlock(at, "oak_slab[type=double]")), "2枚重ねになった");
    await assertBlock([2, -60, -15], bottom);
  });
  await step("ほかに付けられるブロックがなければ、エラーになる", async () => {
    const at: Block = [2, -59, -5];
    const blocks: Placement[] = [
      [at, "air"],
      [[2, -60, -5], bottom],
    ];
    await assertUnchanged(alone, blocks, () => failed(start(alone, at), NO_NEIGHBOR));
  });
  await step("同じハーフブロックがあれば、埋まっているというエラーになる", async () => {
    const at: Block = [2, -60, 5];
    const { message } = await assertUnchanged(same, [[at, bottom]], () => failed(start(same, at), OCCUPIED));
    assert.match(message, /oak_slab/);
  });
  await step("雪の上に同じ雪を重ねず、埋まっているというエラーになる", async () => {
    const at: Block = [2, -60, 15];
    await assertUnchanged(snowy, [[at, "snow[layers=1]"]], () => failed(start(snowy, at), OCCUPIED));
  });
});

test("条件8: blockは、置かれたブロックの名前になる", options, async () => {
  const cases: { item: string; at: Block; support: Placement; placed: string; others?: Placement[] }[] = [
    { item: "torch", at: [2, -59, -15], support: [[3, -59, -15], "stone"], placed: "wall_torch" },
    { item: "redstone", at: [2, -60, -5], support: [[2, -61, -5], "stone"], placed: "redstone_wire" },
    { item: "carrot", at: [2, -60, 5], support: [[2, -61, 5], "farmland"], placed: "carrots" },
    {
      item: "oak_door",
      at: [2, -60, 15],
      support: [[2, -61, 15], "stone"],
      placed: "oak_door",
      others: [
        [[2, -60, 15], "oak_door[half=lower]"],
        [[2, -59, 15], "oak_door[half=upper]"],
      ],
    },
  ];
  const all = await joinMany(cases.length);
  await build(
    cases.map(({ support }) => support),
    cases.map(({ at }, i) => [all[i] as Bot, lane(at[2])]),
  );
  for (const [i, { item }] of cases.entries()) await hold(all[i] as Bot, item, 5);
  for (const [i, { item, at, support, placed, others = [] }] of cases.entries()) {
    await step(item, async () => {
      const bot = all[i] as Bot;
      await assertPlaced(start(bot, at), at, placed, 4);
      await assertBlocks([[at, placed], support, ...others]);
      assert.deepEqual(await inventory(bot), [{ slot: 0, id: item, count: 4 }]);
    });
  }
});

test("条件9: 空中で壁の側面に砂を置くと、成功し、砂は地面まで落ちる", options, async () => {
  const bot = await join();
  const at: Block = [2, -58, 0];
  await build([[[3, -58, 0], "stone"]], [[bot]]);
  await hold(bot, "sand", 5);
  await assertPlaced(start(bot, at), at, "sand", 4);
  const deadline = Date.now() + 3_000;
  while (!(await isBlock(SPOT, "sand")) && Date.now() < deadline) await sleep(50);
  await assertBlock(SPOT, "sand");
  await assertBlock(at, "air");
  assert.deepEqual(await inventory(bot), [{ slot: 0, id: "sand", count: 4 }]);
});

test("条件10: 埋まっている場所と、隣に付けられるブロックがない場所は、エラーになる", options, async () => {
  const bot = await join();
  const grass: Placement = [[-2, -60, 0], "short_grass"];
  const aboveGrass: Block = [-2, -59, 0];
  const midair: Block = [0, -58, 2];
  await build([[SPOT, "stone"], grass], [[bot]]);
  await hold(bot, "dirt", 5);
  await step("石で埋まっている場所", async () => {
    const { message } = await assertUnchanged(bot, [[SPOT, "stone"], FLOOR], () => failed(start(bot, SPOT), OCCUPIED));
    assert.match(message, /stone/);
  });
  await step("隣にブロックがない空中", async () => {
    const { message } = await assertUnchanged(bot, [[midair, "air"]], () => failed(start(bot, midair), NO_NEIGHBOR));
    assert.doesNotMatch(message, HIDDEN);
  });
  await step("隣に背の低い草しかない場所", async () => {
    const blocks: Placement[] = [[aboveGrass, "air"], grass];
    const { message } = await assertUnchanged(bot, blocks, () => failed(start(bot, aboveGrass), NO_NEIGHBOR));
    assert.doesNotMatch(message, HIDDEN);
  });
});

test("条件11: 4.4ブロックの距離では置け、4.6ブロックと、隠れた面は、違う文のエラーになる", options, async () => {
  const [near, far, behind, above] = (await joinMany(4)) as [Bot, Bot, Bot, Bot];
  // 目の高さの壁の、西の面だけに付けられる場所。
  const nearAt: Block = [4, -59, -15];
  const nearWall: Placement = [[5, -59, -15], "stone"];
  const farAt: Block = [4, -59, -5];
  const farWall: Placement = [[5, -59, -5], "stone"];
  const behindAt: Block = [3, -60, 5];
  const wall: Placement[] = [];
  for (const y of [-60, -59, -58]) for (const z of [3, 4, 5, 6, 7]) wall.push([[2, y, z], "stone"]);
  const scaffold: Placement = [[0, -58, 15], "stone"];
  const edgeAt: Block = [1, -58, 15];
  await build(
    [nearWall, farWall, ...wall, scaffold],
    [
      [near, { ...lane(-15), x: 0.6 }],
      [far, { ...lane(-5), x: 0.4 }],
      [behind, lane(5)],
      [above, { ...lane(15), y: -57 }],
    ],
  );
  for (const bot of [near, far, behind, above]) await hold(bot, "dirt", 5);

  await step("4.4ブロック", async () => {
    await assertPlaced(start(near, nearAt), nearAt, "dirt", 4);
    await assertBlock(nearAt, "dirt");
  });
  const messages: string[] = [];
  await step("4.6ブロック", async () => {
    const { message } = await assertUnchanged(far, [[farAt, "air"], farWall], () => failed(start(far, farAt), TOO_FAR));
    assert.doesNotMatch(message, HIDDEN);
    messages.push(message);
  });
  await step("壁の向こう", async () => {
    const blocks: Placement[] = [[behindAt, "air"], [[3, -61, 5], "grass_block"], ...wall];
    const { message } = await assertUnchanged(behind, blocks, () => failed(start(behind, behindAt), HIDDEN));
    assert.notEqual(message, messages[0]);
  });
  await step("足場の先の空中", async () => {
    await assertUnchanged(above, [[edgeAt, "air"], scaffold], () => failed(start(above, edgeAt), HIDDEN));
  });
});

test("条件12: 手に何も持っていないと、ほかの欄や左手に土があっても、エラーになる", options, async () => {
  const bot = await join();
  await build([], [[bot]]);
  const cases: [name: string, slot?: string][] = [
    ["何も持っていない"],
    ["持ち物の欄に土がある", "inventory.5"],
    ["手に持つ欄のうち、選んでいない欄に土がある", "hotbar.8"],
    ["左手に土がある", "weapon.offhand"],
  ];
  for (const [name, slot] of cases) {
    await step(name, async () => {
      if (slot) await give(bot, slot, "dirt", 5);
      await sleep(TERRAIN_MS);
      await assertUnchanged(bot, [[SPOT, "air"], FLOOR], () => failed(start(bot, SPOT), EMPTY_HAND));
      if (slot) await run(`item replace entity ${bot.username} ${slot} with minecraft:air`, /^Replaced a slot/);
    });
  }
});

test("条件13: 置けないアイテムを持っていると、その名前を伝えるエラーになる", options, async () => {
  const bot = await join();
  await build([], [[bot]]);
  for (const item of ["bread", "stick", "iron_shovel", "iron_hoe", "flint_and_steel", "bone_meal", "water_bucket"]) {
    await step(item, async () => {
      await hold(bot, item);
      await assertUnchanged(bot, [[SPOT, "air"], FLOOR], () => failed(start(bot, SPOT), new RegExp(item)));
    });
  }
});

test("条件14: 整数でない座標は、エラーになる", options, async () => {
  const bot = await join();
  await build([], [[bot]]);
  await hold(bot, "dirt", 5);
  const around: Placement[] = [FLOOR];
  for (const x of [1, 2, 3]) for (const z of [-1, 0, 1]) around.push([[x, -60, z], "air"]);
  const cases: Block[] = [0.5, Number.NaN].flatMap((bad): Block[] => [
    [bad, -60, 2],
    [2, bad, 0],
    [2, -60, bad],
  ]);
  for (const at of cases) await assertUnchanged(bot, around, () => failed(start(bot, at), /整数/));
});

test("条件15: サーバーが認めないと、5秒以内にエラーになり、botが持つ地形も変わらない", options, async () => {
  const [adventurer, outsider, self, pigNeighbor, gardener] = (await joinMany(5)) as [Bot, Bot, Bot, Bot, Bot];
  const outside: Block = [48, -60, -5];
  const cases: { name: string; bot: Bot; at: Block; stand: Position; support: string; item: string }[] = [
    {
      name: "アドベンチャーモード",
      bot: adventurer,
      at: [2, -60, -15],
      stand: lane(-15),
      support: "stone",
      item: "dirt",
    },
    {
      name: "ワールドの境界の外",
      bot: outsider,
      at: outside,
      stand: { ...lane(-5), x: 46.5 },
      support: "grass_block",
      item: "dirt",
    },
    { name: "ボット自身が立っている場所", bot: self, at: [0, -60, 5], stand: lane(5), support: "stone", item: "dirt" },
    { name: "豚がいる場所", bot: pigNeighbor, at: [2, -60, 15], stand: lane(15), support: "stone", item: "dirt" },
    { name: "石の上の苗木", bot: gardener, at: [2, -60, 25], stand: lane(25), support: "stone", item: "oak_sapling" },
  ];
  await build(
    cases.filter(({ at }) => at !== outside).map(({ at: [x, y, z], support }) => [[x, y - 1, z], support]),
    cases.map(({ bot, stand }) => [bot, stand]),
  );
  // 境界の外はresetWorldが戻さないので、前の実行で残っていても空気に戻す。
  await rcon.send(`setblock ${outside.join(" ")} minecraft:air`);
  await run(`gamemode adventure ${adventurer.username}`, /Adventure Mode/);
  await run("summon minecraft:pig 2.5 -60 15.5 {NoAI:1b,Silent:1b}", /^Summoned new/);
  for (const { bot, item } of cases) await hold(bot, item, 5);

  for (const { name, bot, at, support, item } of cases) {
    await step(name, async () => {
      const [x, y, z] = at;
      const blocks: Placement[] = [
        [at, "air"],
        [[x, y - 1, z], support],
      ];
      assert.deepEqual(await inventory(bot), [{ slot: 0, id: item, count: 5 }]);
      const seen = new Set<string | undefined>();
      const { message, ms } = await assertUnchanged(bot, blocks, async () => {
        const placing = start(bot, at);
        while (!placing.current()) {
          seen.add(localBlock(bot, at));
          await sleep(5);
        }
        return failed(placing, REJECTED);
      });
      seen.add(localBlock(bot, at));
      assert.deepEqual([...seen], ["air"], "botが持つ地形が書き換わった");
      assert.ok(ms < 5_000, `エラーになるまでに${ms}ミリ秒かかった`);
      for (const reason of [/アドベンチャー/, /境界/, /プレイヤー/, /モブ/, /支え/]) assert.match(message, reason);
    });
  }
});

test("条件16: サーバーが遅くても、土が現れてから結果が返る", options, async () => {
  const bot = await join();
  await build([], [[bot]]);
  await hold(bot, "dirt", 5);
  try {
    await run("tick rate 5", /tick rate to 5/);
    await sleep(TERRAIN_MS);
    const placing = start(bot, SPOT);
    await placing.outcome;
    const appeared = await isBlock(SPOT, "dirt");
    await assertPlaced(placing, SPOT, "dirt", 4);
    assert.ok(appeared, "結果が返ったのに、土がない");
  } finally {
    await run("tick rate 20", /tick rate to 20/);
  }
});

test("条件17: 歩きながら置いても、エラーになっても、歩く向きと距離は変わらない", options, async () => {
  const [placer, mistaken] = (await joinMany(2)) as [Bot, Bot];
  const onGround: Block = [-18, -60, -12];
  const chest: Placement = [[-15, -60, -8], "chest"];
  const onChest: Block = [-15, -59, -8];
  const buried: Placement = [[-18, -60, 12], "stone"];
  const strollers: { bot: Bot; from: Position }[] = [
    { bot: placer, from: { ...lane(-10), x: -20.5 } },
    { bot: mistaken, from: { ...lane(10), x: -20.5 } },
  ];
  await build(
    [chest, buried],
    strollers.map(({ bot, from }) => [bot, from]),
  );
  for (const { bot } of strollers) {
    await hold(bot, "dirt", 5);
    await bot.look(YAW_EAST, 0, true);
  }
  await sleep(TERRAIN_MS);
  const assertEast = async (bot: Bot) => {
    const { yaw, pitch } = await rotation(bot);
    assert.ok(angle(yaw, -90) < 1 && Math.abs(pitch) < 1, `向きが変わった: yaw=${yaw} pitch=${pitch}`);
  };
  for (const { bot } of strollers) await assertEast(bot);

  const called = Date.now();
  for (const { bot } of strollers) bot.setControlState("forward", true);
  const watchUntil = async (time: number) => {
    while (Date.now() < time) for (const { bot } of strollers) await assertEast(bot);
  };
  await watchUntil(called + 300);
  const first = start(placer, onGround);
  const error = start(mistaken, buried[0]);
  await watchUntil(called + 1_000);
  const second = start(placer, onChest);
  await watchUntil(called + 1_900);
  await sleepUntil(called + 2_000);
  for (const { bot } of strollers) {
    assert.equal(bot.getControlState("forward"), true, "歩く操作が止められた");
    bot.setControlState("forward", false);
  }
  await sleep(SLIDE_MS);

  await assertPlaced(first, onGround, "dirt", 4);
  await assertPlaced(second, onChest, "dirt", 3);
  await assertBlocks([[onGround, "dirt"], [onChest, "dirt"], chest]);
  await failed(error, OCCUPIED);
  await assertBlocks([buried]);
  assert.deepEqual(await inventory(mistaken), [{ slot: 0, id: "dirt", count: 5 }]);
  for (const { bot, from } of strollers) {
    const end = await position(bot);
    between(end.x - from.x, 8, 9, "東に進んだ距離");
    between(end.z - from.z, -0.3, 0.3, "南北のずれ");
    await assertEast(bot);
  }
});

test("条件18: 待たずに続けて呼ぶと、受け取った順に置く", options, async () => {
  const bot = await join();
  const upper: Block = [2, -59, 0];
  await step("土が2個なら、置いたブロックに付けて次を置く", async () => {
    await build([], [[bot]]);
    await hold(bot, "dirt", 2);
    const placings = [start(bot, SPOT), start(bot, upper)] as const;
    await assertPlaced(placings[0], SPOT, "dirt", 1);
    await assertPlaced(placings[1], upper, "dirt", 0);
    await assertBlocks([
      [SPOT, "dirt"],
      [upper, "dirt"],
    ]);
    assert.deepEqual(await inventory(bot), []);
  });
  await step("土が1個なら、2回目は手に何も持っていないというエラーになる", async () => {
    await build([], [[bot]]);
    await hold(bot, "dirt", 1);
    const placings = [start(bot, SPOT), start(bot, upper)] as const;
    await assertPlaced(placings[0], SPOT, "dirt", 0);
    await failed(placings[1], EMPTY_HAND);
    await assertBlocks([
      [SPOT, "dirt"],
      [upper, "air"],
    ]);
  });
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

test("条件19: 死亡して復活していないボットに呼ぶと、死亡を伝えるエラーになる", options, async () => {
  const bot = await join(NAME, { respawn: false });
  await build([], [[bot]]);
  await hold(bot, "dirt", 5);
  await kill(bot);
  await failed(start(bot, SPOT), /死亡/);
  await assertBlock(SPOT, "air");
});

test("条件19: 切断されたボットに呼ぶと、切断を伝えるエラーになる", options, async () => {
  const bot = await join();
  await build([], [[bot]]);
  await hold(bot, "dirt", 5);
  await kick(bot);
  await failed(start(bot, SPOT), /切断/);
  await assertBlock(SPOT, "air");
});

test("条件19: 呼ぶのと同時にkickしても、1秒以内に結果かエラーが返る", options, async () => {
  // 結果とエラーのどちらになるかはタイミングで変わるので、3人で試す。
  const all = await joinMany(3);
  const targets = all.map((bot, i) => ({ bot, z: i * 10 - 10 }));
  await build(
    [],
    targets.map(({ bot, z }) => [bot, lane(z)]),
  );
  for (const bot of all) await hold(bot, "dirt", 5);
  for (const { bot, z } of targets) {
    const at: Block = [2, -60, z];
    const placing = start(bot, at);
    await kick(bot);
    const { value, error, ms } = await placing.outcome;
    assert.ok(ms < 1_000, `終わるまでに${ms}ミリ秒かかった`);
    if (error) {
      assert.match(error.message, /切断/);
    } else {
      assert.deepEqual(value, { block: "dirt", x: 2, y: -60, z, remaining: 4 });
      await assertBlock(at, "dirt");
    }
  }
  // 処理されないエラーは、テストランナーがこのテストの失敗にする。時間切れの5秒を過ぎるまで待つ。
  await sleep(5_500);
});

/** 置く操作をサーバーに届けず、返事を待ち続ける状態にする。届けなかった数を返す関数を返す。 */
function dropPlacements(bot: Bot): () => number {
  let dropped = 0;
  const write = bot._client.write.bind(bot._client);
  bot._client.write = (packet, params) => {
    if (packet === "block_place") dropped++;
    else write(packet, params);
  };
  return () => dropped;
}

/** 置く操作を送り、返事を待っているところまで進める。 */
async function beginWaiting(bot: Bot): Promise<Placing> {
  const dropped = dropPlacements(bot);
  const placing = start(bot, SPOT);
  await sleep(1_000);
  if (placing.current()) await assertPlaced(placing, SPOT, "dirt", 4);
  assert.equal(dropped(), 1, "置く操作を1回だけ送っていない");
  assert.equal(placing.current(), undefined, "返事がないのに終わった");
  return placing;
}

/** 待っている間に起きたことを、すぐに伝えるエラーになることを確かめる。 */
async function assertInterrupted(placing: Placing, message: RegExp, interrupt: () => Promise<void>): Promise<void> {
  await interrupt();
  const interrupted = performance.now();
  await failed(placing, message);
  between(performance.now() - interrupted, 0, 1_000, "エラーになるまでのミリ秒");
}

test("置けたことの見分け方: 5秒たっても返事がなければ、置かれたか分からないというエラーになる", options, async () => {
  const bot = await join();
  await build([], [[bot]]);
  await hold(bot, "dirt", 5);
  const { ms } = await failed(await beginWaiting(bot), /分から/);
  between(ms, 4_800, 6_000, "エラーになるまでのミリ秒");
});

test("エラーにするとき: 地形を受け取っていない座標は、エラーになる", options, async () => {
  const bot = await join();
  await build([], [[bot]]);
  await hold(bot, "dirt", 5);
  await assertUnchanged(bot, [], () => failed(start(bot, [10_000, -60, 0]), /受け取/));
});

const endings: [name: string, finish: (bot: Bot) => Promise<unknown>][] = [
  ["成功", (bot) => assertPlaced(start(bot, SPOT), SPOT, "dirt", 4)],
  ["呼んだときのエラー", (bot) => failed(start(bot, [0, -58, 2]), NO_NEIGHBOR)],
  [
    "サーバーが認めなかったエラー",
    async (bot) => {
      await run(`gamemode adventure ${bot.username}`, /Adventure Mode/);
      await sleep(TERRAIN_MS);
      await failed(start(bot, SPOT), REJECTED);
    },
  ],
  [
    "待っている間の死亡",
    async (bot) => {
      await assertInterrupted(await beginWaiting(bot), /死亡/, () => kill(bot));
      await sleep(1_500);
    },
  ],
  ["待っている間の切断", async (bot) => assertInterrupted(await beginWaiting(bot), /切断/, () => kick(bot))],
];
for (const [name, finish] of endings) {
  test(`条件20: ${name}で終わると、イベントの処理が残らない`, options, async () => {
    const bot = await join();
    await build([], [[bot]]);
    await hold(bot, "dirt", 5);
    const emitters = [bot, bot._client, (bot as unknown as { world: unknown }).world, bot.inventory] as EventEmitter[];
    const listeners = () =>
      emitters.flatMap((emitter) =>
        emitter.eventNames().flatMap((event) => emitter.rawListeners(event).map((listener) => ({ event, listener }))),
      );
    const existing = listeners();
    await finish(bot);
    // 同じイベントを待つplaceの処理が、テストの処理より後に呼ばれることがある。
    await sleep(200);
    const left = listeners().filter(
      ({ event, listener }) => !existing.some((e) => e.event === event && e.listener === listener),
    );
    assert.deepEqual(
      left.map(({ event }) => String(event)),
      [],
      "placeが足したイベントの処理が残っている",
    );
  });
}
