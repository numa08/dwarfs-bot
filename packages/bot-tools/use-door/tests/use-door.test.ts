// packages/bot-tools/use-door/GOAL.mdの合格条件を確かめる。先に pnpm server start を実行しておく。
// テスト名の「条件N」は、合格条件の番号を表す。
import assert from "node:assert/strict";
import type { EventEmitter } from "node:events";
import { after, afterEach, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { connectTestRcon, loadTestServer } from "@dwarfs-bot/test-server/connection";
import { openServerLog } from "@dwarfs-bot/test-server/log";
import type { Rcon } from "@dwarfs-bot/test-server/rcon";
import { resetPlayer, resetWorld, START } from "@dwarfs-bot/test-server/reset";
import mineflayer, { type Bot } from "mineflayer";
import { type UseDoorResult, useDoor } from "../src/tool.ts";

const NAME = "DoorTest";
/** 参加した直後のkillでは、ボットが死亡しないことがある。 */
const AFTER_JOIN_MS = 1_000;
/** RCONで変えた持ち物やゲームモードが、ボットに届くまで待つ時間。 */
const TERRAIN_MS = 500;
/** 「状態が変わらない」を確かめるまで待つ時間。 */
const UNCHANGED_MS = 1_000;
/** ボットが送った向きを、サーバーが処理するまで待つ時間。 */
const LOOK_MS = 200;
/** 結果が分からないとあきらめるまでの時間。ほかのエラーは、これより早く出る。 */
const GIVE_UP_MS = 5_000;
const SETUP_LIMIT_MS = 10_000;
/** 目の高さ。 */
const EYE = 1.62;
const options = { timeout: 60_000 };
/** mineflayerの向き。 */
const YAW = { west: Math.PI / 2, east: -Math.PI / 2 };

type Position = { x: number; y: number; z: number };
/** ブロックの座標。 */
type Cell = [x: number, y: number, z: number];
type Facing = "north" | "south" | "east" | "west";
/** 扉かフェンスゲート。atは、扉なら下半分の座標。 */
type Door = { name: string; at: Cell; facing: Facing; hinge: "left" | "right" };

/** 閉じた扉の板は、マスの中の、facingと反対の端にある。eastなら西の端で、原点側から見て手前になる。 */
const door = (at: Cell, name = "oak_door", more: Partial<Door> = {}): Door => ({
  name,
  at,
  facing: "east",
  hinge: "left",
  ...more,
});
const isGate = ({ name }: Door) => name.endsWith("_fence_gate");
const upper = ([x, y, z]: Cell): Cell => [x, y + 1, z];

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
  await waitFor("ボットがlistからいなくならない", async () => {
    const reply = await rcon.send("list");
    const listed = reply
      .slice(reply.indexOf(":") + 1)
      .split(",")
      .map((name) => name.trim());
    return !names.some((name) => listed.includes(name));
  });
});

async function waitFor(what: string, done: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + SETUP_LIMIT_MS;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(what);
    await sleep(50);
  }
}

/** RCONは失敗しても文章を返すだけなので、期待した返答かどうかを確かめる。 */
async function run(command: string, expected: RegExp): Promise<void> {
  const reply = await rcon.send(command);
  assert.match(reply, expected, `RCONのコマンドが失敗した: ${command}`);
}

const setBlock = (at: Cell, block: string) => run(`setblock ${at.join(" ")} minecraft:${block}`, /^Changed the block/);

async function assertBlock(at: Cell, block: string): Promise<void> {
  const command = `execute if block ${at.join(" ")} minecraft:${block}`;
  const reply = await rcon.send(command);
  assert.match(reply, /^Test (passed|failed)/, `RCONのコマンドが失敗した: ${command}`);
  assert.ok(reply.startsWith("Test passed"), `${at.join(" ")}が${block}ではない`);
}

/** 扉は上下の2マス、フェンスゲートは1マスの、座標とブロックの状態。 */
function cellsOf(target: Door, open: boolean): [at: Cell, block: string][] {
  const { name, at, facing, hinge } = target;
  if (isGate(target)) return [[at, `${name}[open=${open}]`]];
  const state = `facing=${facing},hinge=${hinge},open=${open},powered=false`;
  return [
    [at, `${name}[half=lower,${state}]`],
    [upper(at), `${name}[half=upper,${state}]`],
  ];
}

/** RCONで読むと、扉なら上下とも、指定した状態であることを確かめる。 */
async function assertDoor(target: Door, open: boolean): Promise<void> {
  for (const [at, block] of cellsOf(target, open)) await assertBlock(at, block);
}

/** 終わった直後も、1秒後も、指定した状態のままであることを確かめる。 */
async function assertStays(...doors: [target: Door, open: boolean][]): Promise<void> {
  for (const [target, open] of doors) await assertDoor(target, open);
  await sleep(UNCHANGED_MS);
  for (const [target, open] of doors) await assertDoor(target, open);
}

async function data(bot: Bot, key: string): Promise<string> {
  const reply = await rcon.send(`data get entity ${bot.username} ${key}`);
  const value = /entity data: (.*)$/s.exec(reply)?.[1];
  assert.ok(value !== undefined, `RCONで${key}を読めなかった: ${reply}`);
  return value;
}

async function numbers(bot: Bot, key: string): Promise<number[]> {
  return ((await data(bot, key)).match(/-?\d+(\.\d+)?(E-?\d+)?/g) ?? []).map(Number);
}

async function position(bot: Bot): Promise<Position> {
  const [x, y, z] = await numbers(bot, "Pos");
  assert.ok(x !== undefined && y !== undefined && z !== undefined, "RCONの位置を読み取れなかった");
  return { x, y, z };
}

type Rotation = { yaw: number; pitch: number };

/** RCONで読んだ向き。度で、yawは0が南(+z)、-90が東(+x)。pitchは正が下。 */
async function rotation(bot: Bot): Promise<Rotation> {
  const [yaw, pitch] = await numbers(bot, "Rotation");
  assert.ok(yaw !== undefined && pitch !== undefined, "RCONの向きを読み取れなかった");
  return { yaw, pitch };
}

async function assertFacing(bot: Bot, { yaw, pitch }: Rotation): Promise<void> {
  const now = await rotation(bot);
  const turned = Math.abs(((((now.yaw - yaw) % 360) + 540) % 360) - 180);
  assert.ok(turned < 1 && Math.abs(now.pitch - pitch) < 1, `向きが変わった: ${JSON.stringify(now)}`);
}

/** 視線が、扉なら上下の2マス、フェンスゲートなら1マスの範囲を通るか。 */
function looksAt(from: Position, { yaw, pitch }: Rotation, target: Door): boolean {
  const [ry, rp] = [(yaw * Math.PI) / 180, (pitch * Math.PI) / 180];
  const direction = [-Math.sin(ry) * Math.cos(rp), -Math.sin(rp), Math.cos(ry) * Math.cos(rp)];
  const eye = [from.x, from.y + EYE, from.z];
  const size = [1, isGate(target) ? 1 : 2, 1];
  let [near, far] = [0, Number.POSITIVE_INFINITY];
  for (const [i, low] of target.at.entries()) {
    const [o, d] = [eye[i] as number, direction[i] as number];
    const [a, b] = [(low - o) / d, (low + (size[i] as number) - o) / d];
    near = Math.max(near, Math.min(a, b));
    far = Math.min(far, Math.max(a, b));
  }
  return near <= far;
}

function localBlock(bot: Bot, [x, y, z]: Cell) {
  const p = bot.entity.position;
  return bot.blockAt(p.offset(x + 0.5 - p.x, y + 0.5 - p.y, z + 0.5 - p.z));
}

/** ボットが持つ地形で、扉のすべてのマスが指定した状態か。 */
const isLocally = (bot: Bot, target: Door, open: boolean) =>
  cellsOf(target, open).every(([at]) => {
    const block = localBlock(bot, at);
    return block?.name === target.name && block.getProperties().open === open;
  });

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

/**
 * 地形を平らに戻してから、扉とほかのブロックを置き、ボットを南に向けて立たせる。
 * 扉が置いたとおりの状態になり、すべてのボットに届いたことを確かめる。
 */
async function build(
  doors: [target: Door, open: boolean][],
  stands: [bot: Bot, at?: Position][],
  blocks: [at: Cell, block: string][] = [],
): Promise<void> {
  await resetWorld(rcon);
  for (const [at, block] of blocks) await setBlock(at, block);
  for (const [target, open] of doors) {
    for (const [at, block] of cellsOf(target, open)) {
      await setBlock(at, isGate(target) ? block.replace("[", `[facing=${target.facing},`) : block);
    }
  }
  for (const [target, open] of doors) await assertDoor(target, open);
  for (const [bot, at = START] of stands) await resetPlayer(rcon, bot.username, at);
  await sleep(TERRAIN_MS);
  for (const [bot] of stands) {
    for (const [at, block] of blocks) {
      await waitFor(
        "準備の失敗: ブロックがボットに届かない",
        () => localBlock(bot, at)?.name === block.replace(/\[.*/, ""),
      );
    }
    for (const [target, open] of doors) {
      await waitFor("準備の失敗: 扉がボットに届かない", () => isLocally(bot, target, open));
    }
  }
}

async function setMode(bot: Bot, mode: "adventure" | "spectator"): Promise<void> {
  await run(`gamemode ${mode} ${bot.username}`, new RegExp(`${mode} mode`, "i"));
  await sleep(TERRAIN_MS);
}

async function hold(bot: Bot, item: string): Promise<void> {
  await run(`item replace entity ${bot.username} weapon.mainhand with minecraft:${item}`, /^Replaced a slot/);
  await sleep(TERRAIN_MS);
}

/** サーバーを1秒に2回の処理まで遅くして、bodyを実行する。 */
async function slowly(body: () => Promise<void>): Promise<void> {
  try {
    await run("tick rate 2", /tick rate to 2/);
    await sleep(TERRAIN_MS);
    await body();
  } finally {
    await run("tick rate 20", /tick rate to 20/);
  }
}

type Outcome = ({ value: UseDoorResult; error?: never } | { value?: never; error: unknown }) & {
  /** 呼んでから終わるまでのミリ秒。 */
  ms: number;
};

/** useDoorを呼ぶ。失敗しても拒否されないPromiseにして、テストがあとから結果を調べられるようにする。 */
async function call(bot: Bot, at: Cell, open?: boolean): Promise<Outcome> {
  const called = performance.now();
  try {
    const value = await useDoor(bot, ...at, open);
    return { value, ms: performance.now() - called };
  } catch (error) {
    return { error, ms: performance.now() - called };
  }
}

/** 成功し、扉の名前、扉なら下半分の座標、指定した状態が返ることを確かめる。 */
async function succeeds(calling: Promise<Outcome>, { name, at: [x, y, z] }: Door, open: boolean): Promise<void> {
  const { value, error } = await calling;
  if (error) throw error;
  assert.deepEqual(value, { block: name, x, y, z, open });
}

/** 5秒を待たずに、日本語のエラーになることを確かめ、エラーの文を返す。 */
async function fails(calling: Promise<Outcome>, ...expected: RegExp[]): Promise<string> {
  const { value, error, ms } = await calling;
  assert.ok(error instanceof Error, `エラーにならなかった: ${JSON.stringify(value)}`);
  const { message } = error;
  for (const pattern of [/[ぁ-ん]/, ...expected]) assert.match(message, pattern);
  const { host, gamePort } = loadTestServer();
  for (const secret of [host, String(gamePort)]) {
    assert.ok(!message.includes(secret), `エラーの文に接続先がある: ${message}`);
  }
  assert.ok(ms < GIVE_UP_MS, `エラーになるまでに${ms}ミリ秒かかった`);
  return message;
}

const between = (value: number, min: number, max: number, what: string) =>
  assert.ok(value >= min && value <= max, `${what}が${min}〜${max}ではない: ${value}`);

/** 原点に立つボットの、東に2.5ブロックの所にある扉。 */
const OAK = door([3, -60, 0]);
/** 今の状態（閉じている）を伝える文。 */
const STILL_CLOSED = /閉じ|閉ま/;

for (const [half, at] of [
  ["下半分", OAK.at],
  ["上半分", upper(OAK.at)],
] as const) {
  test(
    `条件1: 閉じたオークの扉の${half}を指定してtrueを渡すと、上下とも開き、下半分の座標が返る`,
    options,
    async () => {
      const bot = await join();
      await build([[OAK, false]], [[bot]]);
      await succeeds(call(bot, at, true), OAK, true);
      await assertStays([OAK, true]);
    },
  );

  test(`条件2: 開いたオークの扉の${half}を指定してfalseを渡すと、上下とも閉じる`, options, async () => {
    const bot = await join();
    await build([[OAK, true]], [[bot]]);
    await succeeds(call(bot, at, false), OAK, false);
    await assertStays([OAK, false]);
  });
}

test("条件3: フェンスゲートと銅の扉も、trueで開き、falseで閉まる", options, async () => {
  const names = ["oak_fence_gate", "copper_door", "waxed_oxidized_copper_door"];
  const all = await joinMany(names.length);
  const targets = names.map((name, i) => ({ bot: all[i] as Bot, target: door([3, -60, i * 10 - 10], name) }));
  await build(
    targets.map(({ target }) => [target, false]),
    targets.map(({ bot, target }) => [bot, { ...START, z: target.at[2] + 0.5 }]),
  );
  for (const open of [true, false]) {
    for (const { bot, target } of targets) {
      await succeeds(call(bot, target.at, open), target, open);
      await assertDoor(target, open);
    }
  }
});

test("条件4: openを省略すると、閉じた扉は開き、もう一度呼ぶと閉まる", options, async () => {
  const bot = await join();
  await build([[OAK, false]], [[bot]]);
  await succeeds(call(bot, OAK.at), OAK, true);
  await assertDoor(OAK, true);
  await succeeds(call(bot, OAK.at), OAK, false);
  await assertStays([OAK, false]);
});

test("条件5: すでに指定した状態なら、離れた扉や隠れた扉でも、何も変えずに成功する", options, async () => {
  const bot = await join();
  const doors: [Door, boolean][] = [
    [door([3, -60, 0]), true],
    [door([-3, -60, 0]), false],
    [door([10, -60, 0]), true],
    [door([-10, -60, 0]), false],
    // 1つ手前の石の壁で、完全に隠す。
    [door([0, -60, -4], "oak_door", { facing: "north" }), false],
  ];
  const wall = [-60, -59, -58].flatMap((y) => [-2, -1, 0, 1, 2].map((x): [Cell, string] => [[x, y, -3], "stone"]));
  await build(doors, [[bot]], wall);
  const facing = await rotation(bot);
  for (const [target, open] of doors) {
    await succeeds(call(bot, target.at, open), target, open);
    await sleep(LOOK_MS);
    await assertFacing(bot, facing);
  }
  await assertStays(...doors);
  await assertFacing(bot, facing);
});

test("条件6: 両開きの扉の片方を開けても、もう片方は閉じたままである", options, async () => {
  const bot = await join();
  const other = door([3, -60, 1], "oak_door", { hinge: "right" });
  await build(
    [
      [OAK, false],
      [other, false],
    ],
    [[bot]],
  );
  await succeeds(call(bot, OAK.at, true), OAK, true);
  await assertStays([OAK, true], [other, false]);
});

test("条件7: 鉄の扉は、今の状態やopenの値によらず、手では開閉できないというエラーになる", options, async () => {
  const bot = await join();
  const closed = door([3, -60, 0], "iron_door");
  const opened = door([-3, -60, 0], "iron_door");
  await build(
    [
      [closed, false],
      [opened, true],
    ],
    [[bot]],
  );
  for (const { at } of [closed, opened]) {
    for (const open of [true, false, undefined]) await fails(call(bot, at, open), /手で/);
  }
  await assertStays([closed, false], [opened, true]);
});

test("条件8: 扉でもフェンスゲートでもない座標は、ブロックの名前を書いたエラーになる", options, async () => {
  const bot = await join();
  const stone: Cell = [2, -60, 0];
  const trapdoor: Cell = [-2, -60, 0];
  const closed = "oak_trapdoor[open=false,half=bottom,facing=east,powered=false]";
  await build(
    [],
    [[bot]],
    [
      [stone, "stone"],
      [trapdoor, closed],
    ],
  );
  await fails(call(bot, stone, true), /stone/);
  await fails(call(bot, [0, -60, 2], true), /air/);
  for (const open of [true, undefined]) await fails(call(bot, trapdoor, open), /oak_trapdoor/);
  await assertBlock(trapdoor, closed);
  await sleep(UNCHANGED_MS);
  await assertBlock(trapdoor, closed);
});

test("条件8: 整数でない座標はエラーになり、扉の状態は変わらない", options, async () => {
  const bot = await join();
  await build([[OAK, false]], [[bot]]);
  const cells: Cell[] = [
    [3.5, -60, 0],
    [3, -59.5, 0],
    [3, -60, 0.1],
    [Number.NaN, -60, 0],
    [3, -60, Number.POSITIVE_INFINITY],
  ];
  for (const at of cells) await fails(call(bot, at, true), /整数/);
  await assertStays([OAK, false]);
});

test("エラーにするとき: 地形を受け取っていない座標は、近づくか待つように伝えるエラーになる", options, async () => {
  const bot = await join();
  await fails(call(bot, [100_000, -60, 0], true), /近づ|待/);
});

test("条件9: 扉の板まで4.4ブロックなら開けられ、4.6ブロックでは届かないというエラーになる", options, async () => {
  const [near, far] = (await joinMany(2)) as [Bot, Bot];
  // facingがwestなので、板はマスの東の端にあり、板の表面はx=5.8125になる。マスの端までの距離で測ると、どちらも届いてしまう。
  const reachable = door([5, -60, -10], "oak_door", { facing: "west" });
  const tooFar = door([5, -60, 10], "oak_door", { facing: "west" });
  await build(
    [
      [reachable, false],
      [tooFar, false],
    ],
    [
      [near, { ...START, x: 5.8125 - 4.4, z: -9.5 }],
      [far, { ...START, x: 5.8125 - 4.6, z: 10.5 }],
    ],
  );
  await succeeds(call(near, reachable.at, true), reachable, true);
  await assertDoor(reachable, true);
  const message = await fails(call(far, tooFar.at, true), /届/, /4\.5/, /4\.(6|59)/);
  assert.doesNotMatch(message, /隠/);
  await assertStays([tooFar, false]);
});

test("条件10: 石の壁で完全に隠れた扉は、届かないときとは違う、隠れているというエラーになる", options, async () => {
  const bot = await join();
  const wall = [-60, -59, -58].flatMap((y) => [-2, -1, 0, 1, 2].map((z): [Cell, string] => [[2, y, z], "stone"]));
  const distant = door([-10, -60, 0]);
  await build(
    [
      [OAK, false],
      [distant, false],
    ],
    [[bot]],
    wall,
  );
  const hidden = await fails(call(bot, OAK.at, true), /隠/);
  const tooFar = await fails(call(bot, distant.at, true), /届/);
  assert.notEqual(hidden, tooFar);
  await assertStays([OAK, false], [distant, false]);
});

test("条件10: 石で下半分だけが隠れた扉は、下半分を指定しても開けられる", options, async () => {
  const bot = await join();
  const wall = [-2, -1, 0, 1, 2].map((z): [Cell, string] => [[2, -60, z], "stone"]);
  await build([[OAK, false]], [[bot]], wall);
  await succeeds(call(bot, OAK.at, true), OAK, true);
  await assertStays([OAK, true]);
});

for (const target of [OAK, door([3, -60, 0], "oak_fence_gate")]) {
  test(`条件11: 立ち止まって背を向けたボットが${target.name}を開けると、そのほうを向いている`, options, async () => {
    const bot = await join();
    await build([[target, false]], [[bot]]);
    await bot.look(YAW.west, 0, true);
    await sleep(TERRAIN_MS);
    await assertFacing(bot, { yaw: 90, pitch: 0 });

    await succeeds(call(bot, target.at, true), target, true);
    await assertDoor(target, true);
    await sleep(LOOK_MS);
    const facing = await rotation(bot);
    assert.ok(looksAt(await position(bot), facing, target), `扉のほうを向いていない: ${JSON.stringify(facing)}`);
  });
}

test("条件12: 東へ歩きながら横や後ろの扉を開けても、歩く向きは変わらず、進み続ける", options, async () => {
  const [side, back] = (await joinMany(2)) as [Bot, Bot];
  const walkers = [
    { bot: side, from: { ...START, x: -20.5, z: -9.5 }, target: door([-18, -60, -8]) },
    { bot: back, from: { ...START, x: -20.5, z: 10.5 }, target: door([-22, -60, 10]) },
  ];
  await build(
    walkers.map(({ target }) => [target, false]),
    walkers.map(({ bot, from }) => [bot, from]),
  );
  const east: Rotation = { yaw: -90, pitch: 0 };
  for (const { bot } of walkers) await bot.look(YAW.east, 0, true);
  await sleep(TERRAIN_MS);
  for (const { bot } of walkers) await assertFacing(bot, east);

  for (const { bot } of walkers) bot.setControlState("forward", true);
  await sleep(150);
  const callings = walkers.map(({ bot, target }) => call(bot, target.at, true));
  const until = Date.now() + 500;
  while (Date.now() < until) for (const { bot } of walkers) await assertFacing(bot, east);
  for (const [i, { target }] of walkers.entries()) {
    await succeeds(callings[i] as Promise<Outcome>, target, true);
    await assertDoor(target, true);
  }

  const opened = await Promise.all(walkers.map(({ bot }) => position(bot)));
  await sleep(1_000);
  for (const [i, { bot, from }] of walkers.entries()) {
    const now = await position(bot);
    assert.ok(now.x - (opened[i] as Position).x > 3, `東へ進み続けていない: ${JSON.stringify(now)}`);
    assert.equal(bot.getControlState("forward"), true, "歩く操作が止められた");
    between(now.z - from.z, -0.3, 0.3, "南北のずれ");
    await assertFacing(bot, east);
  }
});

test("条件13: 土を持って開けても、土は置かれず、数も減らない", options, async () => {
  const bot = await join();
  await build([[OAK, false]], [[bot]]);
  await hold(bot, "dirt 5");
  const held = await data(bot, "SelectedItem");
  assert.match(held, /dirt/, "準備の失敗: 土を持っていない");
  await succeeds(call(bot, OAK.at, true), OAK, true);
  await assertStays([OAK, true]);
  assert.equal(await data(bot, "SelectedItem"), held);
  // 置かれた土があれば、消した数が返る。
  await run("fill -6 -60 -6 6 -55 6 minecraft:air replace minecraft:dirt", /^No blocks were filled/);
});

test("条件13: 鉄の斧を持って錆びた銅の扉を開けても、錆は落ちない", options, async () => {
  const bot = await join();
  const rusted = door([3, -60, 0], "oxidized_copper_door");
  await build([[rusted, false]], [[bot]]);
  await hold(bot, "iron_axe");
  const held = await data(bot, "SelectedItem");
  assert.match(held, /iron_axe/, "準備の失敗: 斧を持っていない");
  await succeeds(call(bot, rusted.at, true), rusted, true);
  await assertStays([rusted, true]);
  assert.equal(await data(bot, "SelectedItem"), held);
});

test("条件14: アドベンチャーモードでも、扉を開けられる", options, async () => {
  const bot = await join();
  await build([[OAK, false]], [[bot]]);
  await setMode(bot, "adventure");
  await succeeds(call(bot, OAK.at, true), OAK, true);
  await assertStays([OAK, true]);
});

/** 求めた状態にならないエラーになり、その間もあとも、ボットが持つ地形では閉じたままであることを確かめる。 */
async function assertRefused(bot: Bot, target: Door): Promise<void> {
  let finished = false;
  const calling = call(bot, target.at, true).finally(() => {
    finished = true;
  });
  const assertLocal = () => assert.ok(isLocally(bot, target, false), "botが持つ地形が書き換わった");
  while (!finished) {
    assertLocal();
    await sleep(10);
  }
  const message = await fails(calling, STILL_CLOSED);
  assert.doesNotMatch(message, /届|隠/);
  await assertStays([target, false]);
  assertLocal();
}

test("条件15: スペクテイターモードでは、求めた状態にならなかったというエラーになる", options, async () => {
  const bot = await join();
  await build([[OAK, false]], [[bot]]);
  await setMode(bot, "spectator");
  await assertRefused(bot, OAK);
});

test("条件15: ワールドの境界の外の扉は、求めた状態にならなかったというエラーになる", options, async () => {
  const bot = await join();
  const outside = door([48, -60, 0]);
  // 境界の外はresetWorldが戻さないので、前の実行で残っていても置けるようにし、終わったら消す。
  const clear = async () => {
    for (const at of [outside.at, upper(outside.at)]) await rcon.send(`setblock ${at.join(" ")} minecraft:air`);
  };
  await clear();
  try {
    await resetPlayer(rcon, bot.username, { ...START, x: 46.5 });
    await build([[outside, false]], [[bot, { ...START, x: 46.5 }]]);
    await assertRefused(bot, outside);
  } finally {
    await clear();
    for (const at of [outside.at, upper(outside.at)]) await assertBlock(at, "air");
  }
});

test("条件16: サーバーの処理が1秒に2回でも、open: trueが返った時点で開いている", options, async () => {
  const bot = await join();
  await build([[OAK, false]], [[bot]]);
  await slowly(async () => {
    await succeeds(call(bot, OAK.at, true), OAK, true);
    await assertDoor(OAK, true);
  });
});

for (const [name, second] of [
  ["同じ座標", OAK.at],
  ["上半分と下半分", upper(OAK.at)],
] as const) {
  test(`条件17: ${name}でtrueの呼び出しを同時に2回行うと、どちらも成功し、開いている`, options, async () => {
    const bot = await join();
    await build([[OAK, false]], [[bot]]);
    const callings = [call(bot, OAK.at, true), call(bot, second, true)];
    for (const calling of callings) await succeeds(calling, OAK, true);
    await assertStays([OAK, true]);
  });

  test(`条件17: ${name}でopenを省略した呼び出しを同時に2回行うと、開いてから閉じる`, options, async () => {
    const bot = await join();
    await build([[OAK, false]], [[bot]]);
    const callings = [call(bot, OAK.at), call(bot, second)] as const;
    await succeeds(callings[0], OAK, true);
    await succeeds(callings[1], OAK, false);
    await assertStays([OAK, false]);
  });
}

test("条件18: 死亡していて復活していないボットで呼ぶと、エラーになる", options, async () => {
  const bot = await join(NAME, { respawn: false });
  await build([[OAK, false]], [[bot]]);
  const died = new Promise<void>((resolve) => bot.once("death", () => resolve()));
  await run(`kill ${bot.username}`, /^Killed/);
  await died;
  await fails(call(bot, OAK.at, true), /死亡/, /復活/);
  await assertStays([OAK, false]);
});

test("条件18: キックされて切断されたボットで呼ぶと、エラーになる", options, async () => {
  const bot = await join();
  await build([[OAK, false]], [[bot]]);
  const ended = new Promise<void>((resolve) => bot.once("end", () => resolve()));
  await run(`kick ${bot.username}`, /^Kicked/);
  await ended;
  await fails(call(bot, OAK.at, true), /切断/, /join/);
  await assertStays([OAK, false]);
});

test("条件19: 遅いサーバーで呼んだ直後に接続を切ると、5秒を待たずにエラーになる", options, async () => {
  const bot = await join();
  await build([[OAK, false]], [[bot]]);
  const log = await openServerLog();
  await slowly(async () => {
    const calling = call(bot, OAK.at, true);
    bot._client.socket.destroy();
    await fails(calling, /切断/, /join/);
  });
  await waitFor("サーバーのログに退出が残らない", async () =>
    (await log.lines()).some((line) => line.endsWith(`${NAME} left the game`)),
  );
  // 処理されないエラーは、テストランナーがこのテストの失敗にする。待つのをやめる時刻を過ぎるまで待つ。
  await sleep(GIVE_UP_MS);
});

/** 動いているタイマーの数。ほかの処理の短いタイマーを数えないように、0.5秒の間の一番少ない数を返す。 */
async function timers(): Promise<number> {
  let fewest = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 25; i++) {
    await sleep(20);
    fewest = Math.min(fewest, process.getActiveResourcesInfo().filter((name) => name === "Timeout").length);
  }
  return fewest;
}

const endings: [name: string, finish: (bot: Bot) => Promise<unknown>][] = [
  ["成功", (bot) => succeeds(call(bot, OAK.at, true), OAK, true)],
  ["同時に2回呼んだ成功", (bot) => Promise.all([1, 2].map(() => succeeds(call(bot, OAK.at, true), OAK, true)))],
  ["操作しない成功", (bot) => succeeds(call(bot, OAK.at, false), OAK, false)],
  ["呼んだときのエラー", (bot) => fails(call(bot, [0, -60, 2], true), /air/)],
  [
    "求めた状態にならないエラー",
    async (bot) => {
      await setMode(bot, "spectator");
      await fails(call(bot, OAK.at, true), STILL_CLOSED);
    },
  ],
  [
    "切断",
    async (bot) => {
      const calling = call(bot, OAK.at, true);
      bot._client.socket.destroy();
      await fails(calling, /切断/);
    },
  ],
];
for (const [name, finish] of endings) {
  test(`エラーにするとき: ${name}で終わると、イベントの処理とタイマーが残らない`, options, async () => {
    const bot = await join();
    await build([[OAK, false]], [[bot]]);
    const emitters = [bot, bot._client, bot.world, bot.inventory] as unknown as EventEmitter[];
    const listeners = () =>
      emitters.flatMap((emitter) =>
        emitter.eventNames().flatMap((event) => emitter.rawListeners(event).map((listener) => ({ event, listener }))),
      );
    const existing = listeners();
    const running = await timers();
    await finish(bot);
    const left = listeners().filter(
      ({ event, listener }) => !existing.some((e) => e.event === event && e.listener === listener),
    );
    assert.deepEqual(
      left.map(({ event }) => String(event)),
      [],
      "useDoorが足したイベントの処理が残っている",
    );
    assert.ok((await timers()) <= running, "useDoorのタイマーが残っている");
  });
}
