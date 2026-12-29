// packages/bot-tools/walk/GOAL.mdの合格条件を確かめる。先に pnpm server start を実行しておく。
// テスト名の「条件N」は、合格条件の番号を表す。
import assert from "node:assert/strict";
import type { EventEmitter } from "node:events";
import { after, afterEach, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { connectTestRcon, loadTestServer } from "@dwarfs-bot/test-server/connection";
import type { Rcon } from "@dwarfs-bot/test-server/rcon";
import { resetPlayer, resetWorld, START } from "@dwarfs-bot/test-server/reset";
import mineflayer, { type Bot } from "mineflayer";
import { type Direction, walk } from "../src/walk.ts";

const NAME = "WalkTest";
/** 参加した直後のkillでは、ボットが死亡しないことがある。 */
const AFTER_JOIN_MS = 1_000;
/** RCONで変えた地形が、ボットに届くまで待つ時間。 */
const TERRAIN_MS = 500;
/** 操作をやめてから、滑って止まるまで待つ時間。 */
const SLIDE_MS = 500;
const options = { timeout: 60_000 };
const H = Math.SQRT1_2;
const VECTORS: Record<Direction, [x: number, z: number]> = {
  north: [0, -1],
  northeast: [H, -H],
  east: [1, 0],
  southeast: [H, H],
  south: [0, 1],
  southwest: [-H, H],
  west: [-1, 0],
  northwest: [-H, -H],
};

type Position = { x: number; y: number; z: number };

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
  while (names.some((name) => listed.has(name))) {
    if (Date.now() > deadline) throw new Error("ボットがlistからいなくならない");
    await sleep(50);
    await readList();
  }
});

let listed = new Set<string>();
async function readList(): Promise<void> {
  const reply = await rcon.send("list");
  listed = new Set(
    reply
      .slice(reply.indexOf(":") + 1)
      .split(",")
      .map((name) => name.trim()),
  );
}

/** RCONは失敗しても文章を返すだけなので、期待した返答かどうかを確かめる。 */
async function run(command: string, expected: RegExp): Promise<void> {
  const reply = await rcon.send(command);
  assert.match(reply, expected, `準備の失敗: ${command}`);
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
  listed.add(username);
  await sleep(AFTER_JOIN_MS);
  await resetPlayer(rcon, username);
  return bot;
}

/** 地形を平らに戻してから、指定した範囲にブロックを置き、ボットを立たせる。 */
async function build(fills: [area: string, block: string][], at: Position = START): Promise<void> {
  await resetWorld(rcon);
  for (const [area, block] of fills) await run(`fill ${area} minecraft:${block}`, /filled/);
  await sleep(TERRAIN_MS);
  await resetPlayer(rcon, NAME, at);
  await sleep(TERRAIN_MS);
}

async function data(name: string, key: string): Promise<string> {
  const reply = await rcon.send(`data get entity ${name} ${key}`);
  const value = /entity data: (.*)$/s.exec(reply)?.[1];
  assert.ok(value !== undefined, `RCONで${key}を読めなかった: ${reply}`);
  return value;
}

async function position(name = NAME): Promise<Position> {
  const [x, y, z] = ((await data(name, "Pos")).match(/-?\d+(\.\d+)?(E-?\d+)?/g) ?? []).map(Number);
  assert.ok(x !== undefined && y !== undefined && z !== undefined, "RCONの位置を読み取れなかった");
  return { x, y, z };
}

/** 指定した時間、RCONの位置を約50ミリ秒ごとに読む。 */
async function track(ms: number): Promise<Position[]> {
  const end = Date.now() + ms;
  const positions: Position[] = [];
  while (Date.now() < end) {
    positions.push(await position());
    await sleep(50);
  }
  return positions;
}

/** 向きに沿って進んだ距離と、横にずれた距離。 */
function progress(direction: Direction, from: Position, to: Position): { along: number; aside: number } {
  const [dx, dz] = VECTORS[direction];
  const [x, z] = [to.x - from.x, to.z - from.z];
  return { along: x * dx + z * dz, aside: Math.abs(x * dz - z * dx) };
}

const between = (value: number, min: number, max: number, what: string) =>
  assert.ok(value >= min && value <= max, `${what}が${min}〜${max}ではない: ${value}`);
const near = (value: number, expected: number, what: string) => between(value, expected - 0.01, expected + 0.01, what);

/** まだ終わっていない歩行が残っていれば、待つ間に動く。復活した直後は高さが0.1ずれるので、水平の位置だけを比べる。 */
async function assertStill(ms: number): Promise<Position> {
  const first = await position();
  await sleep(ms);
  const { x, z } = await position();
  assert.deepEqual({ x, z }, { x: first.x, z: first.z }, "止まったはずのボットが動いた");
  return first;
}

function controls(bot: Bot) {
  return { forward: bot.getControlState("forward"), jump: bot.getControlState("jump") };
}
const RELEASED = { forward: false, jump: false };

test("条件1: すぐに戻り、戻ったあともボットは進み続ける", options, async () => {
  const bot = await join();
  await build([]);
  const start = performance.now();
  const result: unknown = walk(bot, "north", 2);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 100, `戻るまでに${elapsed}ミリ秒かかった`);
  assert.equal(result, undefined);

  const first = await position();
  for (let i = 0, last = first; i < 3; i++) {
    await sleep(400);
    const now = await position();
    assert.ok(now.z < last.z - 0.5, `北に進み続けていない: ${last.z} → ${now.z}`);
    last = now;
  }
});

test("条件2、12: 8体を8方向へ同時に2秒歩かせると、それぞれが8〜9ブロック進んで止まる", options, async () => {
  await resetWorld(rcon);
  const walkers = await Promise.all(
    (Object.keys(VECTORS) as Direction[]).map(async (direction) => ({
      direction,
      bot: await join(`${NAME}_${direction}`.slice(0, 16)),
    })),
  );
  for (const { bot, direction } of walkers) walk(bot, direction, 2);
  await sleep(3_000);
  const stopped = [];
  for (const { bot } of walkers) stopped.push(await position(bot.username));
  await sleep(1_000);
  for (const [i, { bot, direction }] of walkers.entries()) {
    const end = await position(bot.username);
    const { along, aside } = progress(direction, START, end);
    between(along, 8, 9, `${direction}に進んだ距離`);
    assert.ok(aside < 0.3, `${direction}から横に${aside}ずれた`);
    assert.deepEqual(end, stopped[i], `${direction}: 3秒後に止まっていない`);
  }
});

test("条件3: 5段続く段差を上る", options, async () => {
  const bot = await join();
  await build([
    ...[1, 2, 3, 4].map((i): [string, string] => [`-2 -60 ${-2 - i} 2 ${-61 + i} ${-2 - i}`, "stone"]),
    ["-2 -60 -25 2 -56 -7", "stone"],
  ]);
  walk(bot, "north", 5);
  await sleep(5_000 + SLIDE_MS);
  const end = await position();
  assert.ok(end.z < -7, `上りきっていない: ${JSON.stringify(end)}`);
  near(end.y, -55, "高さ");
});

test("条件3: ハーフブロックを、跳ばずに越える", options, async () => {
  const bot = await join();
  await build([["-2 -60 -4 2 -60 -3", "stone_slab"]]);
  walk(bot, "north", 2);
  const positions = await track(2_000 + SLIDE_MS);
  near(Math.max(...positions.map(({ y }) => y)), -59.5, "最も高い位置");
  const end = await position();
  assert.ok(end.z < -5, `越えていない: ${JSON.stringify(end)}`);
  near(end.y, -60, "高さ");
});

test("条件3: 斜めに歩いても、1ブロックの段差を上る", options, async () => {
  const bot = await join();
  await build([["3 -60 -15 15 -60 -3", "stone"]]);
  walk(bot, "northeast", 2);
  await sleep(2_000 + SLIDE_MS);
  const end = await position();
  assert.ok(end.x > 3 && end.z < -2, `段差の上にいない: ${JSON.stringify(end)}`);
  near(end.y, -59, "高さ");
});

const walls: [name: string, area: string, block: string][] = [
  ["2ブロックの壁", "-4 -60 -3 4 -59 -3", "stone"],
  ["フェンス", "-4 -60 -3 4 -60 -3", "oak_fence"],
];
for (const [name, area, block] of walls) {
  test(`条件4: ${name}では、越えも跳びもせず、反対の向きには歩ける`, options, async () => {
    const bot = await join();
    await build([[area, block]]);
    walk(bot, "north", 2);
    const positions = await track(2_000 + SLIDE_MS);
    for (const { y } of positions) near(y, -60, "高さ");
    const end = await position();
    // フェンスはブロックより細いので、柱の手前まで、ブロックの境目（-2）を少し越えて進む。
    between(end.z, -2.1, -1, "壁の手前のz");

    walk(bot, "south", 1);
    await sleep(1_000 + SLIDE_MS);
    between(progress("south", end, await position()).along, 3.5, 5, "反対の向きに進んだ距離");
  });
}

test("条件5: 途中でもう一度呼ぶと、新しい向きと時間に置き換わる", options, async () => {
  const bot = await join();
  await build([]);
  const start = Date.now();
  walk(bot, "north", 5);
  await sleep(1_000);
  const turn = await position();
  walk(bot, "east", 1);
  await sleep(1_000 + SLIDE_MS);
  const end = await position();
  between(progress("east", turn, end).along, 3.5, 5, "東に進んだ距離");
  between(turn.z - end.z, 0, 0.7, "呼び直したあとに北へ進んだ距離");
  await assertStill(start + 6_000 - Date.now());
});

test("条件6: 途中で0を渡すと、0.5秒以内に止まり、そのまま動かない", options, async () => {
  const bot = await join();
  await build([]);
  const start = Date.now();
  walk(bot, "north", 5);
  await sleep(1_000);
  const before = await position();
  assert.ok(before.z < START.z - 2, "0を渡す前に歩いていない");
  walk(bot, "north", 0);
  await sleep(500);
  const end = await assertStill(start + 6_000 - Date.now());
  assert.ok(before.z - end.z < 0.7, `止まるまでに${before.z - end.z}ブロック進んだ`);
});

test("条件7: 5ブロックの落差でも手前で止まらずに降り、体力が減る", options, async () => {
  const bot = await join();
  await build([["-1 -60 -1 1 -56 1", "stone"]], { ...START, y: -55 });
  walk(bot, "north", 2);
  // 満腹だと体力はすぐに回復するので、最も減ったときの値を見る。
  let health = 20;
  for (const end = Date.now() + 2_500; Date.now() < end; await sleep(30)) {
    health = Math.min(health, parseFloat(await data(NAME, "Health")));
  }
  assert.ok(health < 20, "体力が減っていない");
  near((await position()).y, -60, "高さ");
});

test("条件8: 平らな耕地の上を、止まらずに歩く", options, async () => {
  const bot = await join();
  await build([["-2 -61 -15 2 -61 -2", "farmland[moisture=7]"]]);
  walk(bot, "north", 2);
  await sleep(2_000 + SLIDE_MS);
  between(progress("north", START, await position()).along, 8, 9, "進んだ距離");
});

for (const depth of [1, 3]) {
  test(`条件9: 深さ${depth}の水に入り、向こう岸に上がる`, options, async () => {
    const bot = await join();
    await build([[`-3 ${-60 - depth} -6 3 -61 -3`, "water"]]);
    walk(bot, "north", 5);
    const positions = await track(5_000 + SLIDE_MS);
    assert.ok(
      positions.some(({ y, z }) => y < -60.1 && z < -2 && z > -6),
      "水に入っていない",
    );
    const end = await position();
    assert.ok(end.z < -6, `向こう岸に着いていない: ${JSON.stringify(end)}`);
    near(end.y, -60, "高さ");
  });
}

test("条件10: 歩いている途中で死亡すると、復活した場所から動かない", options, async () => {
  const bot = await join();
  await build([]);
  walk(bot, "north", 4);
  await sleep(1_000);
  assert.ok((await position()).z < START.z - 2, "死亡させる前に歩いていない");
  await run(`kill ${NAME}`, /^Killed/);
  await sleep(1_500);
  assert.ok(parseFloat(await data(NAME, "Health")) > 0, "復活していない");
  const end = await assertStill(2_500);
  assert.ok(Math.hypot(end.x - START.x, end.z - START.z) < 1, `復活した場所から動いた: ${JSON.stringify(end)}`);

  walk(bot, "north", 1);
  await sleep(1_000 + SLIDE_MS);
  between(progress("north", end, await position()).along, 3.5, 5, "復活後に歩いた距離");
});

test("条件11: 歩いている途中で切断されても処理されないエラーは出ず、そのあと呼ぶとエラーになる", options, async () => {
  const bot = await join();
  await build([]);
  const ended = new Promise<void>((resolve) => bot.once("end", () => resolve()));
  walk(bot, "north", 2);
  await sleep(500);
  await run(`kick ${NAME}`, /^Kicked/);
  await ended;
  // 処理されないエラーは、テストランナーがこのテストの失敗にする。歩き終わるはずの時刻を過ぎるまで待つ。
  await sleep(2_000);
  assert.throws(() => walk(bot, "north", 1), /切断/);
});

test("条件11: 死亡していて復活していないボットに呼ぶと、エラーになる", options, async () => {
  const bot = await join(NAME, { respawn: false });
  const died = new Promise<void>((resolve) => bot.once("death", () => resolve()));
  await run(`kill ${NAME}`, /^Killed/);
  await died;
  assert.throws(() => walk(bot, "north", 1), /死亡/);
});

const invalid: [direction: string, seconds: number, message: RegExp][] = [
  ["up", 1, /direction/],
  ["North", 1, /direction/],
  ["", 1, /direction/],
  ["toString", 1, /direction/],
  ["north", -1, /seconds/],
  ["north", 10.1, /seconds/],
  ["north", Number.NaN, /seconds/],
];
test("条件13: 正しくない向きと時間はエラーになり、止まっているボットは動かない", options, async () => {
  const bot = await join();
  await build([]);
  for (const [direction, seconds, message] of invalid) {
    assert.throws(() => walk(bot, direction as Direction, seconds), message, `${direction} ${seconds}`);
  }
  await assertStill(1_000);
});

test("歩いている途中の正しくない呼び出しはエラーになり、始めの歩行は続く", options, async () => {
  const bot = await join();
  await build([]);
  walk(bot, "north", 2);
  await sleep(500);
  for (const [direction, seconds, message] of invalid) {
    assert.throws(() => walk(bot, direction as Direction, seconds), message, `${direction} ${seconds}`);
  }
  await sleep(1_500 + SLIDE_MS);
  between(progress("north", START, await position()).along, 8, 9, "進んだ距離");
});

const endings: [name: string, finish: (bot: Bot) => Promise<unknown>][] = [
  ["時間切れ", () => sleep(2_200)],
  ["0での停止", async (bot) => walk(bot, "north", 0)],
  [
    "死亡",
    async (bot) => {
      const died = new Promise<void>((resolve) => bot.once("death", () => resolve()));
      await run(`kill ${NAME}`, /^Killed/);
      await died;
    },
  ],
  [
    "切断",
    async (bot) => {
      const ended = new Promise<void>((resolve) => bot.once("end", () => resolve()));
      await run(`kick ${NAME}`, /^Kicked/);
      await ended;
    },
  ],
];
for (const [name, finish] of endings) {
  test(`条件14: ${name}で終わると、操作が解除され、イベントの処理が残らない`, options, async () => {
    const bot = await join();
    await build([]);
    const emitters: EventEmitter[] = [bot as unknown as EventEmitter, bot._client];
    const listeners = () =>
      emitters.flatMap((emitter) => emitter.eventNames().flatMap((event) => emitter.rawListeners(event)));
    // mineflayer自身も処理を足したり外したりするので、walkを呼んだ間に増えた処理だけを見る。
    const existing = new Set(listeners());
    walk(bot, "north", 2);
    const added = new Set(listeners().filter((listener) => !existing.has(listener)));
    await sleep(500);
    assert.equal(controls(bot).forward, true, "歩いていない");
    await finish(bot);
    // 同じイベントを待つwalkの処理が、テストの処理より後に呼ばれることがある。
    await sleep(100);
    assert.deepEqual(controls(bot), RELEASED);
    assert.deepEqual(
      listeners().filter((listener) => added.has(listener)),
      [],
      "walkが足したイベントの処理が残っている",
    );
  });
}
