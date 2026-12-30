// packages/bot-tools/dig/GOAL.mdの合格条件を確かめる。先に pnpm server start を実行しておく。
// テスト名の「条件N」は、合格条件の番号を表す。
import assert from "node:assert/strict";
import type { EventEmitter } from "node:events";
import { after, afterEach, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { connectTestRcon, loadTestServer } from "@dwarfs-bot/test-server/connection";
import type { Rcon } from "@dwarfs-bot/test-server/rcon";
import { resetPlayer, resetWorld, START } from "@dwarfs-bot/test-server/reset";
import mineflayer, { type Bot } from "mineflayer";
import { type DigResult, dig } from "../src/dig.ts";

const NAME = "DigTest";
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
const YAW = { north: 0, west: Math.PI / 2, south: Math.PI, east: -Math.PI / 2 };

type Position = { x: number; y: number; z: number };
/** ブロックの座標。 */
type Block = [x: number, y: number, z: number];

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

/** ブロックの近くに落ちているアイテムがあるか。idを省くと、種類を問わない。 */
function hasItem([x, y, z]: Block, id?: string): Promise<boolean> {
  const nbt = id ? `,nbt={Item:{id:"minecraft:${id}"}}` : "";
  return executeIf(`entity @e[type=minecraft:item,x=${x + 0.5},y=${y + 0.5},z=${z + 0.5},distance=..3${nbt}]`);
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

/** 視線がブロックを通るか。 */
function looksAt(from: Position, { yaw, pitch }: { yaw: number; pitch: number }, at: Block): boolean {
  const [ry, rp] = [(yaw * Math.PI) / 180, (pitch * Math.PI) / 180];
  const direction = [-Math.sin(ry) * Math.cos(rp), -Math.sin(rp), Math.cos(ry) * Math.cos(rp)];
  const eye = [from.x, from.y + EYE, from.z];
  let [near, far] = [0, Number.POSITIVE_INFINITY];
  for (const [i, low] of at.entries()) {
    const [o, d] = [eye[i] as number, direction[i] as number];
    const [a, b] = [(low - o) / d, (low + 1 - o) / d];
    near = Math.max(near, Math.min(a, b));
    far = Math.min(far, Math.max(a, b));
  }
  return near <= far;
}

/** 目から、ブロックの一番近い所までの距離。 */
function eyeDistance(from: Position, at: Block): number {
  const eye = [from.x, from.y + EYE, from.z];
  return Math.hypot(...at.map((low, i) => Math.max(low - (eye[i] as number), 0, (eye[i] as number) - (low + 1))));
}

/** ボットが持つ地形の、その座標のブロックの名前。 */
function localBlock(bot: Bot, [x, y, z]: Block): string | undefined {
  const p = bot.entity.position;
  return bot.blockAt(p.offset(x + 0.5 - p.x, y + 0.5 - p.y, z + 0.5 - p.z))?.name;
}

/** 参加し、体力、持ち物、復活する場所を決まった状態にして、原点に立たせる。 */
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
  return bot;
}

/** 別々の名前で、指定した数のボットを参加させる。 */
function joinMany(count: number): Promise<Bot[]> {
  return Promise.all(Array.from({ length: count }, (_, i) => join(`${NAME}_${i}`)));
}

/** 地形を平らに戻してからブロックを置き、ボットを立たせる。 */
async function build(blocks: [at: Block, block: string][], stands: [bot: Bot, at?: Position][]): Promise<void> {
  await resetWorld(rcon);
  for (const [at, block] of blocks) await setBlock(at, block);
  await sleep(TERRAIN_MS);
  for (const [bot, at = START] of stands) await resetPlayer(rcon, bot.username, at);
  await sleep(TERRAIN_MS);
}

async function hold(bot: Bot, item: string): Promise<void> {
  await run(`item replace entity ${bot.username} weapon.mainhand with minecraft:${item}`, /^Replaced a slot/);
  await sleep(TERRAIN_MS);
}

type Outcome = ({ value: DigResult; error?: never } | { value?: never; error: Error }) & {
  /** 呼んでから終わるまでのミリ秒。 */
  ms: number;
  /** 終わった時刻。 */
  at: number;
};
type Digging = { outcome: Promise<Outcome>; current(): Outcome | undefined };

/** digを呼ぶ。失敗しても拒否されないPromiseにして、テストがあとから結果を調べられるようにする。 */
function start(bot: Bot, at: Block): Digging {
  const called = performance.now();
  let current: Outcome | undefined;
  const finish = (result: { value: DigResult } | { error: Error }) => {
    current = { ...result, ms: performance.now() - called, at: Date.now() };
    return current;
  };
  const outcome = dig(bot, ...at).then(
    (value) => finish({ value }),
    (error: Error) => finish({ error }),
  );
  return { outcome, current: () => current };
}

async function succeeded(digging: Digging): Promise<DigResult & { ms: number; at: number }> {
  const { value, error, ms, at } = await digging.outcome;
  if (error) throw error;
  return { ...value, ms, at };
}

async function failed(digging: Digging, message: RegExp): Promise<{ message: string; ms: number; at: number }> {
  const { value, error, ms, at } = await digging.outcome;
  assert.ok(error, `エラーにならなかった: ${JSON.stringify(value)}`);
  assert.match(error.message, message);
  return { message: error.message, ms, at };
}

/** まだ待っていることを確かめる。 */
function assertPending(digging: Digging): void {
  const outcome = digging.current();
  if (outcome?.error) throw outcome.error;
  assert.equal(outcome, undefined, "もう終わっている");
}

async function assertDone(digging: Digging, block: string): Promise<DigResult & { ms: number; at: number }> {
  const result = await succeeded(digging);
  assert.deepEqual(
    { block: result.block, done: result.done, remainingSeconds: result.remainingSeconds },
    { block, done: true, remainingSeconds: 0 },
  );
  return result;
}

/** 掘り終わるまで、同じ座標で呼び直す。 */
async function digUntilDone(bot: Bot, at: Block): Promise<DigResult> {
  for (let i = 0; i < 4; i++) {
    const result = await succeeded(start(bot, at));
    if (result.done) return result;
  }
  throw new Error("20秒呼び直しても掘り終わらない");
}

const between = (value: number, min: number, max: number, what: string) =>
  assert.ok(value >= min && value <= max, `${what}が${min}〜${max}ではない: ${value}`);

const sleepUntil = (time: number) => sleep(Math.max(0, time - Date.now()));

const NO_BLOCK = /掘れるブロックが(ない|ありません)/;
const REJECTED = /認め/;
const TOO_FAR = /離れ|届/;

test("条件1: 素手で土を掘ると、ブロックがなくなって土が落ち、ブロックのほうを向いている", options, async () => {
  const bot = await join();
  const dirt: Block = [3, -60, 0];
  await build([[dirt, "dirt"]], [[bot]]);
  assert.ok(!looksAt(await position(bot), await rotation(bot), dirt), "掘る前から、ブロックのほうを向いている");

  const result = await succeeded(start(bot, dirt));
  assert.ok(await isBlock(dirt, "air"), "戻った時点で、ブロックが残っている");
  assert.ok(await hasItem(dirt, "dirt"), "土が落ちていない");
  const { ms, at: _, ...value } = result;
  assert.deepEqual(value, { block: "dirt", done: true, remainingSeconds: 0, drops: true });
  assert.ok(ms < 5_000, `戻るまでに${ms}ミリ秒かかった`);
  await sleep(200);
  const facing = await rotation(bot);
  assert.ok(looksAt(await position(bot), facing, dirt), `ブロックのほうを向いていない: ${JSON.stringify(facing)}`);
});

test("条件2: 道具とブロックの組み合わせごとに、計算値から0.5秒以内に壊れる", options, async () => {
  const cases: { block: string; tool: string; seconds: number }[] = [
    { block: "dirt", tool: "air", seconds: 0.75 },
    { block: "dirt", tool: "iron_shovel", seconds: 0.15 },
    { block: "oak_log", tool: "air", seconds: 3 },
    { block: "oak_log", tool: "iron_axe", seconds: 0.5 },
    { block: "stone", tool: "air", seconds: 7.5 },
    { block: "stone", tool: "iron_pickaxe", seconds: 0.4 },
    { block: "obsidian", tool: "diamond_pickaxe", seconds: 9.4 },
    { block: "iron_ore", tool: "stone_pickaxe", seconds: 1.15 },
  ];
  const all = await joinMany(cases.length);
  const targets = cases.map((c, i) => ({ ...c, bot: all[i] as Bot, at: [3, -60, i * 10 - 35] as Block }));
  await build(
    targets.map(({ at, block }) => [at, block]),
    targets.map(({ bot, at }) => [bot, { ...START, z: at[2] + 0.5 }]),
  );
  for (const { bot, tool } of targets) if (tool !== "air") await hold(bot, tool);

  let error: unknown;
  const pending = targets.map((target) => {
    const called = Date.now();
    const digging = digUntilDone(target.bot, target.at).catch((reason: unknown) => {
      error = reason;
      return undefined;
    });
    return { ...target, called, digging };
  });
  const broken: ((typeof pending)[number] & { elapsed: number })[] = [];
  while (pending.length > 0) {
    for (const target of [...pending]) {
      const { block, tool, seconds, at, called } = target;
      const gone = await isBlock(at, "air");
      if (error) throw error;
      const elapsed = (Date.now() - called) / 1_000;
      if (gone) {
        broken.push({ ...target, elapsed });
        pending.splice(pending.indexOf(target), 1);
      } else {
        assert.ok(elapsed < seconds + 2, `${block}(${tool}): ${seconds}秒を過ぎても壊れない`);
      }
    }
    await sleep(20);
  }
  for (const { block, tool, seconds, elapsed, digging } of broken) {
    const result = await digging;
    if (error) throw error;
    assert.equal(result?.block, block);
    between(elapsed, seconds - 0.5, seconds + 0.5, `${block}(${tool})が壊れるまでの秒数`);
  }
});

test("条件3: 素手で石を掘ると5秒で戻り、呼び直すと続きを待つ", options, async () => {
  const bot = await join();
  const stone: Block = [3, -60, 0];
  await build([[stone, "stone"]], [[bot]]);
  const called = Date.now();
  const first = await succeeded(start(bot, stone));
  await assertBlock(stone, "stone");
  between(first.ms, 4_800, 5_500, "1回目が戻るまでのミリ秒");
  assert.deepEqual(
    { block: first.block, done: first.done, drops: first.drops },
    { block: "stone", done: false, drops: false },
  );
  between(first.remainingSeconds, 2.2, 2.7, "残りの秒数");
  assert.equal(first.remainingSeconds, Math.round(first.remainingSeconds * 10) / 10, "小数第1位までではない");

  const second = await assertDone(start(bot, stone), "stone");
  await assertBlock(stone, "air");
  between(second.at - called, 7_000, 8_200, "1回目の呼び出しから掘り終わるまでのミリ秒");
  assert.equal(second.drops, false);
  assert.ok(!(await hasItem(stone)), "素材が落ちている");
});

test("条件4: 5秒で戻ったあとも掘り続け、壊れたあとに呼ぶとエラーになる", options, async () => {
  const bot = await join();
  const stone: Block = [3, -60, 0];
  await build([[stone, "stone"]], [[bot]]);
  const first = await succeeded(start(bot, stone));
  assert.equal(first.done, false);
  await sleep(3_000);
  await assertBlock(stone, "air");
  await failed(start(bot, stone), NO_BLOCK);
});

test("条件5: 別の座標で呼ぶと、前の呼び出しはエラーになり、前のブロックは残る", options, async () => {
  const bot = await join();
  const stone: Block = [3, -60, 0];
  const dirt: Block = [-3, -60, 0];
  await build(
    [
      [stone, "stone"],
      [dirt, "dirt"],
    ],
    [[bot]],
  );
  const called = Date.now();
  const first = start(bot, stone);
  await sleep(1_000);
  assertPending(first);
  const switched = Date.now();
  const second = start(bot, dirt);
  const { at } = await failed(first, /別/);
  between(at - switched, 0, 500, "1回目がエラーになるまでのミリ秒");
  await assertDone(second, "dirt");
  await assertBlock(dirt, "air");
  await sleepUntil(called + 10_000);
  await assertBlock(stone, "stone");
});

/** digが戻るまで、ボットが持つ地形が元のブロックのままであることを確かめ続ける。 */
async function assertRejected(bot: Bot, at: Block, limit: number): Promise<void> {
  const digging = start(bot, at);
  const seen = new Set<string | undefined>();
  while (!digging.current()) {
    seen.add(localBlock(bot, at));
    await sleep(20);
  }
  const { ms } = await failed(digging, REJECTED);
  assert.ok(ms < limit, `エラーになるまでに${ms}ミリ秒かかった`);
  seen.add(localBlock(bot, at));
  await sleep(TERRAIN_MS);
  seen.add(localBlock(bot, at));
  assert.deepEqual([...seen], ["dirt"], "botが持つ地形が書き換わった");
  await assertBlock(at, "dirt");
}

test("条件6: アドベンチャーモードで土を掘ると、サーバーが認めなかったというエラーになる", options, async () => {
  const bot = await join();
  const dirt: Block = [3, -60, 0];
  await build([[dirt, "dirt"]], [[bot]]);
  await run(`gamemode adventure ${bot.username}`, /Adventure Mode/);
  await sleep(TERRAIN_MS);
  await assertRejected(bot, dirt, 5_000);
});

test("条件6: ワールドの境界の外の土を掘ると、サーバーが認めなかったというエラーになる", options, async () => {
  const bot = await join();
  const dirt: Block = [48, -60, 0];
  await build([], [[bot, { ...START, x: 46.5 }]]);
  try {
    // 境界の外はresetWorldが戻さないので、前の実行で残っていても置けるようにする。
    await rcon.send(`setblock ${dirt.join(" ")} minecraft:air`);
    await setBlock(dirt, "dirt");
    await sleep(TERRAIN_MS);
    assert.equal(localBlock(bot, dirt), "dirt", "準備の失敗: 境界の外の土がボットに届いていない");
    await assertRejected(bot, dirt, 5_000);
  } finally {
    await rcon.send(`setblock ${dirt.join(" ")} minecraft:air`);
    await assertBlock(dirt, "air");
  }
});

test("条件7: サーバーが半分の速さでも、ブロックがなくなってからdone: trueが返る", options, async () => {
  const bot = await join();
  const dirt: Block = [3, -60, 0];
  await build([[dirt, "dirt"]], [[bot]]);
  try {
    await run("tick rate 10", /tick rate to 10/);
    await sleep(TERRAIN_MS);
    const result = await succeeded(start(bot, dirt));
    assert.ok(await isBlock(dirt, "air"), "done: trueが返ったのに、ブロックが残っている");
    assert.equal(result.done, true);
    assert.equal(result.remainingSeconds, 0);
  } finally {
    await run("tick rate 20", /tick rate to 20/);
  }
});

test("条件8: 歩きながら横や後ろの土を掘っても、歩く向きと距離は変わらない", options, async () => {
  const [side, back] = (await joinMany(2)) as [Bot, Bot];
  const strollers: { bot: Bot; from: Position; dirt: Block }[] = [
    { bot: side, from: { ...START, x: -20.5, z: -9.5 }, dirt: [-18, -60, -8] },
    { bot: back, from: { ...START, x: -20.5, z: 10.5 }, dirt: [-22, -60, 10] },
  ];
  await build(
    strollers.map(({ dirt }) => [dirt, "dirt"]),
    strollers.map(({ bot, from }) => [bot, from]),
  );
  for (const { bot } of strollers) await bot.look(YAW.east, 0, true);
  await sleep(TERRAIN_MS);
  const assertEast = async (bot: Bot) => {
    const { yaw, pitch } = await rotation(bot);
    assert.ok(angle(yaw, -90) < 1 && Math.abs(pitch) < 1, `向きが変わった: yaw=${yaw} pitch=${pitch}`);
  };
  for (const { bot } of strollers) await assertEast(bot);

  const called = Date.now();
  for (const { bot } of strollers) bot.setControlState("forward", true);
  await sleep(150);
  const diggings = strollers.map(({ bot, dirt }) => start(bot, dirt));
  while (Date.now() < called + 1_800) {
    for (const { bot } of strollers) await assertEast(bot);
  }
  await sleepUntil(called + 2_000);
  for (const { bot } of strollers) {
    assert.equal(bot.getControlState("forward"), true, "歩く操作が止められた");
    bot.setControlState("forward", false);
  }
  await sleep(SLIDE_MS);
  for (const [i, { bot, from, dirt }] of strollers.entries()) {
    await assertDone(diggings[i] as Digging, "dirt");
    await assertBlock(dirt, "air");
    const end = await position(bot);
    between(end.x - from.x, 8, 9, "東に進んだ距離");
    between(end.z - from.z, -0.3, 0.3, "南北のずれ");
    await assertEast(bot);
  }
});

test("条件9: 掘り始めてから歩いても、向きを変えても、届く範囲にいれば壊れる", options, async () => {
  const [stroller, turner] = (await joinMany(2)) as [Bot, Bot];
  const dirts: [Block, Block] = [
    [3, -60, -10],
    [3, -60, 10],
  ];
  const from = { ...START, z: -9.5 };
  await build(
    dirts.map((at) => [at, "dirt"]),
    [
      [stroller, from],
      [turner, { ...START, z: 10.5 }],
    ],
  );
  const diggings = [start(stroller, dirts[0]), start(turner, dirts[1])];
  await sleep(150);
  for (const digging of diggings) assertPending(digging);
  await stroller.look(YAW.south, 0, true);
  stroller.setControlState("forward", true);
  await turner.look(YAW.west, 0, true);
  await sleep(200);
  await turner.look(YAW.north, -1, true);
  await sleep(400);
  assert.equal(stroller.getControlState("forward"), true, "歩く操作が止められた");
  stroller.setControlState("forward", false);
  for (const [i, digging] of diggings.entries()) {
    await assertDone(digging, "dirt");
    await assertBlock(dirts[i] as Block, "air");
  }
  await sleep(SLIDE_MS);
  const end = await position(stroller);
  between(end.z - from.z, 1.5, 4, "南に歩いた距離");
  between(end.x - from.x, -0.3, 0.3, "東西のずれ");
  assert.ok(angle((await rotation(turner)).yaw, 180) < 1, "掘っている間に、向きが戻された");
});

test("条件10: 歩いて離れても、移されて離れても、5秒を待たずにエラーになり、石は残る", options, async () => {
  const [stroller, moved] = (await joinMany(2)) as [Bot, Bot];
  const stones: [Block, Block] = [
    [3, -60, -10],
    [3, -60, 10],
  ];
  await build(
    stones.map((at) => [at, "stone"]),
    [
      [stroller, { ...START, z: -9.5 }],
      [moved, { ...START, z: 10.5 }],
    ],
  );
  const called = Date.now();
  const strolling = start(stroller, stones[0]);
  const teleported = start(moved, stones[1]);
  await sleep(300);
  assertPending(strolling);
  assertPending(teleported);

  await stroller.look(YAW.west, 0, true);
  stroller.setControlState("forward", true);
  const tpAt = Date.now();
  await run(`tp ${moved.username} -4 -60 10.5`, /^Teleported/);
  const afterTp = await failed(teleported, TOO_FAR);
  between(afterTp.at - tpAt, 0, 1_000, "移してからエラーになるまでのミリ秒");

  const afterStroll = await failed(strolling, TOO_FAR);
  const at = await position(stroller);
  between(eyeDistance(at, stones[0]), 5.0, 7, "エラーになったときの、目からブロックまでの距離");
  assert.ok(afterStroll.ms < 5_000);
  assert.equal(stroller.getControlState("forward"), true, "歩く操作が止められた");
  await sleep(1_000);
  assert.ok((await position(stroller)).x < at.x - 3, "歩き続けていない");
  stroller.setControlState("forward", false);

  await sleepUntil(called + 10_000);
  for (const stone of stones) await assertBlock(stone, "stone");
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

test("条件11: 掘っている途中に死亡するとエラーになり、復活したあとも掘らない", options, async () => {
  const bot = await join();
  const stone: Block = [3, -60, 0];
  await build([[stone, "stone"]], [[bot]]);
  const digging = start(bot, stone);
  await sleep(1_000);
  assertPending(digging);
  const killed = Date.now();
  await kill(bot);
  const { at } = await failed(digging, /死亡/);
  between(at - killed, 0, 1_000, "エラーになるまでのミリ秒");
  await sleep(1_500);
  const [health] = await numbers(bot.username, "Health");
  assert.ok(health !== undefined && health > 0, "復活していない");
  assert.ok(eyeDistance(await position(bot), stone) < 4.5, "準備の失敗: 復活した場所が石に届かない");
  await sleep(9_000);
  await assertBlock(stone, "stone");
});

test("条件12: 掘っている途中に切断されるとエラーになり、そのあと送信せず、呼ぶとエラーになる", options, async () => {
  const bot = await join();
  const stone: Block = [3, -60, 0];
  await build([[stone, "stone"]], [[bot]]);
  let ended = false;
  bot.prependOnceListener("end", () => {
    ended = true;
  });
  const sent: string[] = [];
  const write = bot._client.write.bind(bot._client);
  bot._client.write = (name, params) => {
    if (ended) sent.push(name);
    write(name, params);
  };
  const digging = start(bot, stone);
  await sleep(1_000);
  assertPending(digging);
  const kicked = Date.now();
  await kick(bot);
  const { at } = await failed(digging, /切断/);
  between(at - kicked, 0, 1_000, "エラーになるまでのミリ秒");
  // 処理されないエラーは、テストランナーがこのテストの失敗にする。掘り終わるはずの時刻を過ぎるまで待つ。
  await sleep(8_000);
  assert.deepEqual(sent, [], "切断のあとに送信した");
  await assertBlock(stone, "stone");
  await failed(start(bot, stone), /切断/);
});

test("条件12: 死亡していて復活していないボットに呼ぶと、エラーになる", options, async () => {
  const bot = await join(NAME, { respawn: false });
  const stone: Block = [3, -60, 0];
  await build([[stone, "stone"]], [[bot]]);
  await kill(bot);
  await failed(start(bot, stone), /死亡/);
});

test("条件13: 掘っている途中にブロックが消えるとdone: trueになり、原木に変わるとエラーになる", options, async () => {
  const [removed, replaced] = (await joinMany(2)) as [Bot, Bot];
  const stones: [Block, Block] = [
    [3, -60, -10],
    [3, -60, 10],
  ];
  await build(
    stones.map((at) => [at, "stone"]),
    [
      [removed, { ...START, z: -9.5 }],
      [replaced, { ...START, z: 10.5 }],
    ],
  );
  const called = Date.now();
  const first = start(removed, stones[0]);
  const second = start(replaced, stones[1]);
  await sleep(1_000);
  assertPending(first);
  assertPending(second);
  const changed = Date.now();
  await setBlock(stones[0], "air");
  await setBlock(stones[1], "oak_log");

  const done = await assertDone(first, "stone");
  between(done.at - changed, 0, 1_000, "消してから戻るまでのミリ秒");
  const error = await failed(second, /oak_log/);
  between(error.at - changed, 0, 1_000, "置き換えてからエラーになるまでのミリ秒");
  await sleepUntil(called + 10_000);
  await assertBlock(stones[1], "oak_log");
});

test("条件14: 草はすぐに壊れ、氷、海草、水を含んだハーフブロックは水になる", options, async () => {
  const cases: { block: string; name: string; y: number; after: string }[] = [
    { block: "short_grass", name: "short_grass", y: -60, after: "air" },
    { block: "ice", name: "ice", y: -61, after: "water" },
    { block: "seagrass", name: "seagrass", y: -61, after: "water" },
    { block: "oak_slab[waterlogged=true]", name: "oak_slab", y: -61, after: "water" },
  ];
  const all = await joinMany(cases.length);
  const targets = cases.map((c, i) => ({ ...c, bot: all[i] as Bot, at: [2, c.y, i * 8 - 12] as Block }));
  await build(
    targets.map(({ at, block }) => [at, block]),
    targets.map(({ bot, at }) => [bot, { ...START, z: at[2] + 0.5 }]),
  );
  const diggings = targets.map(({ bot, at }) => start(bot, at));
  for (const [i, { name, at, after }] of targets.entries()) {
    const result = await assertDone(diggings[i] as Digging, name);
    await assertBlock(at, after);
    if (name === "short_grass") assert.ok(result.ms < 1_000, `草を掘るのに${result.ms}ミリ秒かかった`);
  }
});

test("条件15: 4.4ブロックの距離では掘れ、4.6ブロックと壁の向こうは、違う文のエラーになる", options, async () => {
  const [near, far, hidden] = (await joinMany(3)) as [Bot, Bot, Bot];
  const nearDirt: Block = [5, -59, -10];
  const farDirt: Block = [5, -59, 0];
  const hiddenDirt: Block = [3, -60, 10];
  const wall: [Block, string][] = [];
  for (const y of [-60, -59, -58]) for (const z of [8, 9, 10, 11, 12]) wall.push([[2, y, z], "stone"]);
  await build(
    [[nearDirt, "dirt"], [farDirt, "dirt"], [hiddenDirt, "dirt"], ...wall],
    [
      [near, { ...START, x: 0.6, z: -9.5 }],
      [far, { ...START, x: 0.4 }],
      [hidden, { ...START, z: 10.5 }],
    ],
  );
  const reachable = start(near, nearDirt);
  const tooFar = await failed(start(far, farDirt), /届/);
  const behindWall = await failed(start(hidden, hiddenDirt), /隠/);
  assert.notEqual(tooFar.message, behindWall.message);
  assert.doesNotMatch(tooFar.message, /隠/);
  await assertDone(reachable, "dirt");
  await assertBlock(nearDirt, "air");
  await assertBlock(farDirt, "dirt");
  await assertBlock(hiddenDirt, "dirt");
});

test("条件15: 深さ2ブロックの穴の、端だけが見える底を掘れる", options, async () => {
  const bot = await join();
  const bottom: Block = [2, -63, 0];
  // 穴の手前の縁から0.6ブロックに立つと、底の面の中央は縁に隠れ、奥の端だけが見える。
  await build(
    [
      [[2, -61, 0], "air"],
      [[2, -62, 0], "air"],
    ],
    [[bot, { ...START, x: 1.4 }]],
  );
  await assertBlock(bottom, "dirt");
  await assertDone(start(bot, bottom), "dirt");
  await assertBlock(bottom, "air");
});

/** dx、dzだけずらした位置に、掘れない座標を用意する。 */
function invalidTargets(dx: number, dz: number) {
  const water: Block = [dx + 1, -61, dz + 2];
  const lava: Block = [dx - 1, -61, dz + 2];
  const bedrock: Block = [dx, -60, dz + 3];
  const tooFar: Block = [dx, -59, dz - 7];
  const blocks: [Block, string][] = [
    [water, "water"],
    [lava, "lava"],
    [bedrock, "bedrock"],
    [tooFar, "dirt"],
  ];
  const calls: [at: Block, message: RegExp][] = [
    [[dx, -59, dz + 2], NO_BLOCK],
    [water, NO_BLOCK],
    [lava, NO_BLOCK],
    [bedrock, NO_BLOCK],
    [[dx + 0.5, -61, dz], /整数/],
    [[dx, -60.5, dz], /整数/],
    [[dx, -61, Number.NaN], /整数/],
    [tooFar, /届/],
  ];
  return { blocks, calls };
}

test("条件16: 掘れない座標はエラーになり、掘っている石は壊れる", options, async () => {
  const bot = await join();
  const stone: Block = [3, -60, 0];
  const { blocks, calls } = invalidTargets(0, 0);
  await build([[stone, "stone"], ...blocks], [[bot]]);
  const called = Date.now();
  const first = start(bot, stone);
  await sleep(1_000);
  assertPending(first);
  for (const [at, message] of calls) await failed(start(bot, at), message);
  assertPending(first);
  const result = await succeeded(first);
  assert.equal(result.done, false);
  const done = await assertDone(start(bot, stone), "stone");
  between(done.at - called, 7_000, 8_200, "1回目の呼び出しから掘り終わるまでのミリ秒");
  await assertBlock(stone, "air");
});

test("条件16: 歩いている途中に掘れない座標を呼ぶと、エラーになり、歩き続ける", options, async () => {
  const bot = await join();
  const from = { ...START, x: -20.5 };
  const { blocks, calls } = invalidTargets(-18, 0);
  await build(blocks, [[bot, from]]);
  await bot.look(YAW.east, 0, true);
  await sleep(TERRAIN_MS);
  const called = Date.now();
  bot.setControlState("forward", true);
  await sleep(500);
  const diggings = calls.map(([at, message]) => ({ digging: start(bot, at), message }));
  for (const { digging, message } of diggings) await failed(digging, message);
  await sleepUntil(called + 2_000);
  assert.equal(bot.getControlState("forward"), true, "歩く操作が止められた");
  bot.setControlState("forward", false);
  await sleep(SLIDE_MS);
  const end = await position(bot);
  between(end.x - from.x, 8, 9, "東に進んだ距離");
  between(end.z - from.z, -0.3, 0.3, "南北のずれ");
  assert.ok(angle((await rotation(bot)).yaw, -90) < 1, "向きが変わった");
});

test("条件17: dropsは、今の道具で素材が落ちるかを表す", options, async () => {
  const cases: { block: string; tool: string; item: string | undefined }[] = [
    { block: "glass", tool: "air", item: undefined },
    { block: "iron_ore", tool: "wooden_pickaxe", item: undefined },
    { block: "iron_ore", tool: "stone_pickaxe", item: "raw_iron" },
  ];
  const all = await joinMany(cases.length);
  const targets = cases.map((c, i) => ({ ...c, bot: all[i] as Bot, at: [3, -60, i * 10 - 10] as Block }));
  await build(
    targets.map(({ at, block }) => [at, block]),
    targets.map(({ bot, at }) => [bot, { ...START, z: at[2] + 0.5 }]),
  );
  for (const { bot, tool } of targets) if (tool !== "air") await hold(bot, tool);
  const results = await Promise.all(targets.map(({ bot, at }) => digUntilDone(bot, at)));
  for (const [i, { block, tool, item, at }] of targets.entries()) {
    assert.equal(results[i]?.drops, item !== undefined, `${block}(${tool})のdrops`);
    await assertBlock(at, "air");
    assert.equal(await hasItem(at, item), item !== undefined, `${block}(${tool})の落ちたアイテム`);
  }
});

const STONE: Block = [3, -60, 0];
const DIRT: Block = [-3, -60, 0];

/** 掘り始めて、まだ待っていることを確かめる。 */
async function begin(bot: Bot): Promise<Digging> {
  const digging = start(bot, STONE);
  await sleep(500);
  assertPending(digging);
  return digging;
}

const endings: [name: string, finish: (bot: Bot) => Promise<unknown>][] = [
  ["完了", (bot) => assertDone(start(bot, DIRT), "dirt")],
  [
    "戻ったあとの完了",
    async (bot) => {
      assert.equal((await succeeded(start(bot, STONE))).done, false);
      await sleep(3_000);
      await assertBlock(STONE, "air");
    },
  ],
  [
    "呼び直したあとの完了",
    async (bot) => {
      assert.equal((await succeeded(start(bot, STONE))).done, false);
      await assertDone(start(bot, STONE), "stone");
    },
  ],
  [
    "別の座標での中止",
    async (bot) => {
      const first = await begin(bot);
      const second = start(bot, DIRT);
      await failed(first, /別/);
      await assertDone(second, "dirt");
    },
  ],
  [
    "離れての中止",
    async (bot) => {
      const digging = await begin(bot);
      await run(`tp ${bot.username} -4 -60 0.5`, /^Teleported/);
      await failed(digging, TOO_FAR);
    },
  ],
  [
    "ブロックが変わるエラー",
    async (bot) => {
      const digging = await begin(bot);
      await setBlock(STONE, "oak_log");
      await failed(digging, /oak_log/);
    },
  ],
  [
    "サーバーが認めないエラー",
    async (bot) => {
      await run(`gamemode adventure ${bot.username}`, /Adventure Mode/);
      await sleep(TERRAIN_MS);
      await failed(start(bot, DIRT), REJECTED);
    },
  ],
  ["呼んだときのエラー", (bot) => failed(start(bot, [0, -59, 2]), NO_BLOCK)],
  [
    "死亡",
    async (bot) => {
      const digging = await begin(bot);
      await kill(bot);
      await failed(digging, /死亡/);
      await sleep(1_500);
    },
  ],
  [
    "切断",
    async (bot) => {
      const digging = await begin(bot);
      await kick(bot);
      await failed(digging, /切断/);
    },
  ],
];
for (const [name, finish] of endings) {
  test(`条件18: ${name}で終わると、イベントの処理とタイマーが残らない`, options, async () => {
    const bot = await join();
    await build(
      [
        [STONE, "stone"],
        [DIRT, "dirt"],
      ],
      [[bot]],
    );
    const emitters = [bot, bot._client, (bot as unknown as { world: unknown }).world, bot.inventory] as EventEmitter[];
    const listeners = () =>
      emitters.flatMap((emitter) =>
        emitter.eventNames().flatMap((event) => emitter.rawListeners(event).map((listener) => ({ event, listener }))),
      );
    const existing = listeners();
    // タイマーが残っていると、終わったあとも掘る操作や腕を振る操作を送る。
    let recording = false;
    const sent: string[] = [];
    const write = bot._client.write.bind(bot._client);
    bot._client.write = (packet, params) => {
      if (recording && (packet === "block_dig" || packet === "arm_animation")) sent.push(packet);
      write(packet, params);
    };
    await finish(bot);
    // 同じイベントを待つdigの処理が、テストの処理より後に呼ばれることがある。
    await sleep(200);
    const left = listeners().filter(
      ({ event, listener }) => !existing.some((e) => e.event === event && e.listener === listener),
    );
    assert.deepEqual(
      left.map(({ event }) => String(event)),
      [],
      "digが足したイベントの処理が残っている",
    );
    recording = true;
    await sleep(1_000);
    assert.deepEqual(sent, [], "終わったあとも、掘る操作か腕を振る操作を送っている");
  });
}
