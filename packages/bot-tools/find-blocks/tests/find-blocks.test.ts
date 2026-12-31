// packages/bot-tools/find-blocks/GOAL.mdの合格条件を確かめる。先に pnpm server start を実行しておく。
// テスト名の「条件N」は、合格条件の番号を表す。
import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { connectTestRcon, loadTestServer } from "@dwarfs-bot/test-server/connection";
import type { Rcon } from "@dwarfs-bot/test-server/rcon";
import { ARENA, resetPlayer, resetWorld, START } from "@dwarfs-bot/test-server/reset";
import mineflayer, { type Bot } from "mineflayer";
import { type Direction, type FoundBlock, findBlocks } from "../src/tool.ts";

const NAME = "FindTest";
/** 地形やボットの位置を変えてから、結果に反映されるまで待つ時間。 */
const MATCH_LIMIT_MS = 1_000;
/** テストの準備が終わるまで待つ時間。 */
const SETUP_LIMIT_MS = 10_000;
/** 参加した直後のkillでは、ボットが死亡しないことがある。 */
const AFTER_JOIN_MS = 1_000;
const options = { timeout: 60_000 };

/** 地面のブロックの高さと、その上に立つボットの足元の高さ。 */
const GROUND = ARENA.ground;
const FEET = START.y;

/** ブロックの座標。xは東、zは南が正。ボットは初めx=0、z=0のマスにいる。 */
type Cell = [x: number, y: number, z: number];
type Placement = [at: Cell, block: string];
type Options = { maxDistance?: number; maxCount?: number };

let rcon: Rcon;
let bot: Bot;

before(async () => {
  rcon = await connectTestRcon();
});
after(async () => {
  if (!rcon) return;
  await resetWorld(rcon);
  rcon.close();
});
beforeEach(async () => {
  await resetWorld(rcon);
  bot = await join();
});
afterEach(leave);

async function join(extra: { respawn?: boolean } = {}): Promise<Bot> {
  const server = loadTestServer();
  const joined = mineflayer.createBot({
    host: server.host,
    port: server.gamePort,
    username: NAME,
    auth: "offline",
    version: "26.1",
    ...extra,
  });
  await new Promise<void>((resolve, reject) => {
    joined.once("spawn", resolve);
    joined.once("error", reject);
    joined.once("end", (reason) => reject(new Error(`参加できずに切断された: ${reason}`)));
  });
  await resetPlayer(rcon, NAME);
  // 遠くに置いたブロックも調べるため、テストに使う範囲のすべてのチャンクを受け取るまで待つ。
  await waitFor("地形を受け取れない", () => {
    for (let x = ARENA.min >> 4; x <= ARENA.max >> 4; x++) {
      for (let z = ARENA.min >> 4; z <= ARENA.max >> 4; z++) if (!joined.world.getColumn(x, z)) return false;
    }
    return true;
  });
  return joined;
}

async function leave(): Promise<void> {
  if (bot && !bot._client.ended) bot._client.socket.destroy();
  await waitFor(`${NAME}がlistからいなくならない`, async () => !(await rcon.send("list")).includes(NAME));
}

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

const setBlock = ([at, block]: Placement) => run(`setblock ${at.join(" ")} minecraft:${block}`, /^Changed the block/);

async function assertBlock(at: Cell, block: string): Promise<void> {
  await run(`execute if block ${at.join(" ")} minecraft:${block}`, /^Test passed/);
}

/** ボットが持つ地形の、その座標のブロックの名前。 */
function localBlock([x, y, z]: Cell): string | undefined {
  const p = bot.entity.position;
  return bot.blockAt(p.offset(x + 0.5 - p.x, y + 0.5 - p.y, z + 0.5 - p.z))?.name;
}

/**
 * ブロックを置き、サーバーで置いたとおりの状態になったことと、ボットに届いたことを確かめる。
 * 届く前に調べると、「返らない」ことを確かめるテストが、誤って合格するためである。
 */
async function place(...blocks: Placement[]): Promise<void> {
  for (const block of blocks) await setBlock(block);
  for (const [at, block] of blocks) await assertBlock(at, block);
  await waitFor("置いたブロックがボットに届かない", () =>
    blocks.every(([at, block]) => localBlock(at) === block.replace(/\[.*/, "")),
  );
}

const placeAll = (block: string, cells: Cell[]) => place(...cells.map((at): Placement => [at, block]));

async function numbers(key: string): Promise<number[]> {
  const reply = await rcon.send(`data get entity ${NAME} ${key}`);
  const value = /entity data: (.*)$/s.exec(reply)?.[1];
  assert.ok(value !== undefined, `RCONで${key}を読めなかった: ${reply}`);
  return (value.match(/-?\d+(\.\d+)?(E-?\d+)?/g) ?? []).map(Number);
}

/** RCONで読んだ位置から求めた、ボットのマス。 */
async function botCell(): Promise<Cell> {
  const [x, y, z] = await numbers("Pos");
  assert.ok(x !== undefined && y !== undefined && z !== undefined, "RCONの位置を読み取れなかった");
  return [Math.floor(x), Math.floor(y), Math.floor(z)];
}

/** RCONのtpで移し、ボットに届くまで待つ。 */
async function teleport(x: number, y: number, z: number, rotation = ""): Promise<void> {
  await run(`tp ${NAME} ${x} ${y} ${z} ${rotation}`.trim(), /^Teleported/);
  await waitFor("tpした位置がボットに届かない", () => {
    const p = bot.entity.position;
    return Math.hypot(p.x - x, p.y - y, p.z - z) < 0.01;
  });
}

const DIRECTIONS: Direction[] = ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"];

/** 仕様の「距離と方向」と「順序と件数」の決まりで、返るはずの結果を作る。 */
function expectedFrom([bx, by, bz]: Cell, name: string, cells: Cell[]): FoundBlock[] {
  return cells
    .map(([x, y, z]) => {
      const [dx, dy, dz] = [x - bx, y - by, z - bz];
      const turn = Math.round(Math.atan2(dx, -dz) / (Math.PI / 4));
      const direction = dx === 0 && dz === 0 ? null : (DIRECTIONS[(turn + 8) % 8] as Direction);
      const square = dx * dx + dy * dy + dz * dz;
      return { square, block: { name, x, y, z, distance: Math.round(Math.sqrt(square) * 10) / 10, direction } };
    })
    .sort((a, b) => a.square - b.square || a.block.x - b.block.x || a.block.y - b.block.y || a.block.z - b.block.z)
    .map(({ block }) => block);
}

/** 期待した結果になるまで、最長1秒待つ。 */
async function assertResult(name: string, limits: Options | undefined, expected: FoundBlock[]): Promise<void> {
  const deadline = Date.now() + MATCH_LIMIT_MS;
  for (;;) {
    const result = findBlocks(bot, name, limits);
    if (isDeepStrictEqual(result, expected)) return;
    if (Date.now() > deadline) {
      assert.deepEqual(result, expected, `${name} ${JSON.stringify(limits)}の結果が、1秒待っても期待と違う`);
    }
    await sleep(20);
  }
}

/** 指定した座標のブロックだけが、正しい距離、方向、順序で返ることを確かめる。 */
async function assertFound(name: string, limits: Options | undefined, cells: Cell[]): Promise<void> {
  await assertResult(name, limits, expectedFrom(await botCell(), name, cells));
}

/** findBlocksが投げたエラーの文を返す。 */
function errorOf(name: string, limits?: Options): string {
  let error: unknown;
  try {
    findBlocks(bot, name, limits);
  } catch (err) {
    error = err;
  }
  assert.ok(error instanceof Error, `${JSON.stringify(limits)}で、エラーにならなかった`);
  assert.match(error.message, /[ぁ-ん]/, `日本語のエラーではない: ${error.message}`);
  return error.message;
}

type Facing = "north" | "south" | "east" | "west";
const STEP: Record<Facing, [dx: number, dz: number]> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
};

/** 足側をatに置き、頭側をfacingの方向に置く。 */
function bed(name: string, [x, y, z]: Cell, facing: Facing): Placement[] {
  const [dx, dz] = STEP[facing];
  return [
    [[x, y, z], `${name}[part=foot,facing=${facing}]`],
    [[x + dx, y, z + dz], `${name}[part=head,facing=${facing}]`],
  ];
}

const upDown = (name: string, [x, y, z]: Cell, state = ""): Placement[] => [
  [[x, y, z], `${name}[half=lower${state}]`],
  [[x, y + 1, z], `${name}[half=upper${state}]`],
];

/** 2つつながったチェスト。type=leftのマスをatに置く。もう片方は、facingから時計回りに90度の方向になる。 */
async function placeDoubleChest(name: string, [x, y, z]: Cell, facing: Facing): Promise<void> {
  const clockwise: Record<Facing, Facing> = { north: "east", east: "south", south: "west", west: "north" };
  const [dx, dz] = STEP[clockwise[facing]];
  const other: Cell = [x + dx, y, z + dz];
  // 1つ目は、置いた時点では相手がないのでsingleになる。2つ目を置くと、サーバーがつなげる。
  await setBlock([[x, y, z], `${name}[type=left,facing=${facing}]`]);
  await setBlock([other, `${name}[type=right,facing=${facing}]`]);
  await assertBlock([x, y, z], `${name}[type=left]`);
  await assertBlock(other, `${name}[type=right]`);
  await waitFor("チェストがボットに届かない", () => localBlock([x, y, z]) === name && localBlock(other) === name);
}

test("条件1: 3つのブロックが、座標、距離、方向とともに近い順に返り、その座標にブロックがある", options, async () => {
  await placeAll("gold_block", [
    [-8, FEET + 1, 9],
    [3, FEET, 4],
    [0, FEET, -7],
  ]);
  await assertResult("gold_block", undefined, [
    { name: "gold_block", x: 3, y: FEET, z: 4, distance: 5, direction: "southeast" },
    { name: "gold_block", x: 0, y: FEET, z: -7, distance: 7, direction: "north" },
    { name: "gold_block", x: -8, y: FEET + 1, z: 9, distance: 12.1, direction: "southwest" },
  ]);
  for (const { name, x, y, z } of findBlocks(bot, "gold_block")) await assertBlock([x, y, z], name);
});

test("条件2: 8方向と、方向の境目の近くにあるブロックの方向が返る", options, async () => {
  const cases: [x: number, z: number, direction: Direction][] = [
    [0, -5, "north"],
    [6, -6, "northeast"],
    [7, 0, "east"],
    [8, 8, "southeast"],
    [0, 9, "south"],
    [-10, 10, "southwest"],
    [-11, 0, "west"],
    [-12, -12, "northwest"],
    [5, 2, "east"],
    [5, 3, "southeast"],
    [-2, -5, "north"],
    [-3, -5, "northwest"],
  ];
  await placeAll(
    "gold_block",
    cases.map(([x, z]): Cell => [x, FEET, z]),
  );
  await assertFound(
    "gold_block",
    { maxCount: 100 },
    cases.map(([x, z]): Cell => [x, FEET, z]),
  );
  const found = findBlocks(bot, "gold_block", { maxCount: 100 });
  for (const [x, z, direction] of cases) {
    assert.equal(found.find((block) => block.x === x && block.z === z)?.direction, direction, `x=${x} z=${z}`);
  }
});

test("条件2: 真上、真下、ボットと同じマスのブロックは、方向がnullになる", options, async () => {
  await placeAll("gold_block", [
    [0, FEET + 6, 0],
    [0, GROUND, 0],
  ]);
  await place([[0, FEET, 0], "white_carpet"]);
  await assertResult("gold_block", undefined, [
    { name: "gold_block", x: 0, y: GROUND, z: 0, distance: 1, direction: null },
    { name: "gold_block", x: 0, y: FEET + 6, z: 0, distance: 6, direction: null },
  ]);
  await assertResult("white_carpet", undefined, [
    { name: "white_carpet", x: 0, y: FEET, z: 0, distance: 0, direction: null },
  ]);
});

test("条件3: 負で小数を含む位置でも決まりどおりになり、同じマスの中で動いても変わらない", options, async () => {
  // ボットのマスは x=-4、z=-9。ハーフブロックの上に立たせ、高さも負の小数にする。
  await place([[-4, FEET, -9], "stone_slab"]);
  await placeAll("gold_block", [
    [-1, FEET, -5],
    [-4, FEET, -11],
    [-9, FEET + 2, -9],
  ]);
  const expected: FoundBlock[] = [
    { name: "gold_block", x: -4, y: FEET, z: -11, distance: 2, direction: "north" },
    { name: "gold_block", x: -1, y: FEET, z: -5, distance: 5, direction: "southeast" },
    { name: "gold_block", x: -9, y: FEET + 2, z: -9, distance: 5.4, direction: "west" },
  ];
  for (const [x, z] of [
    [-3.3, -8.3],
    [-3.7, -8.8],
    [-3.5, -8.2],
  ] as const) {
    await teleport(x, FEET + 0.5, z);
    assert.deepEqual(await botCell(), [-4, FEET, -9], "準備の失敗: ボットのマスが違う");
    await assertResult("gold_block", undefined, expected);
  }
});

test("条件4: maxDistanceの範囲に、ちょうどの距離と、斜めと、上下のブロックも入る", options, async () => {
  const south: Cell = [0, FEET, 32];
  const north: Cell = [1, FEET, -32];
  await placeAll("gold_block", [south, north]);
  await assertFound("gold_block", undefined, [south]);
  await assertFound("gold_block", { maxDistance: 33 }, [south, north]);

  const above: Cell = [0, FEET + 30, 0];
  await placeAll("iron_block", [above]);
  await assertFound("iron_block", undefined, [above]);
  await assertFound("iron_block", { maxDistance: 29.9 }, []);

  await placeAll("diamond_block", [[35, FEET, 35]]);
  await teleport(15.5, FEET, 15.5);
  await assertResult("diamond_block", undefined, [
    { name: "diamond_block", x: 35, y: FEET, z: 35, distance: 28.3, direction: "southeast" },
  ]);
});

test("条件5: maxCountを省略すると近い10件、渡すとその件数まで返る", options, async () => {
  // 遠いほうから置く。
  const cells = Array.from({ length: 12 }, (_, i): Cell => [i % 2 ? 14 - i : i - 14, FEET, 3]);
  await placeAll("gold_block", cells);
  const near = cells.toReversed();
  await assertFound("gold_block", undefined, near.slice(0, 10));
  await assertFound("gold_block", { maxCount: 3 }, near.slice(0, 3));
  await assertFound("gold_block", { maxCount: 100 }, near);
});

test("条件6: maxCountが1でも、いちばん近いブロックが返る", options, async () => {
  await placeAll("gold_block", [
    [-3, FEET, -3],
    [0, FEET, 20],
  ]);
  await assertResult("gold_block", { maxCount: 1 }, [
    { name: "gold_block", x: -3, y: FEET, z: -3, distance: 4.2, direction: "northwest" },
  ]);
});

test("条件7: 同じ距離のブロックは、x、y、zの順に比べて小さいほうから返る", options, async () => {
  // どれも距離は5。返るはずの順に並べてある。
  const cells: Cell[] = [
    [-5, FEET, 0],
    [-4, FEET, -3],
    [-4, FEET, 3],
    [-4, FEET + 3, 0],
    [-3, FEET, -4],
    [0, FEET, -5],
    [0, FEET, 5],
    [0, FEET + 3, -4],
    [0, FEET + 4, 3],
    [3, FEET, 4],
    [5, FEET, 0],
  ];
  await placeAll("gold_block", cells.toReversed());
  await assertFound("gold_block", { maxCount: 100 }, cells);
  const order = findBlocks(bot, "gold_block", { maxCount: 100 }).map(({ x, y, z }) => [x, y, z]);
  assert.deepEqual(order, cells);
  for (const maxCount of [1, 4, 8]) await assertFound("gold_block", { maxCount }, cells.slice(0, maxCount));
});

test("条件8: 石で囲んだブロックと、地中のブロックも返る", options, async () => {
  const enclosed: Cell = [5, FEET + 1, 0];
  const buried: Cell = [-3, GROUND - 2, 2];
  await run(`fill 4 ${FEET} -1 6 ${FEET + 2} 1 minecraft:stone`, /filled/);
  await placeAll("diamond_ore", [enclosed, buried]);
  await assertBlock([-3, GROUND, 2], "grass_block");
  await assertFound("diamond_ore", undefined, [buried, enclosed]);
});

test("条件9: 名前の一部が同じだけのブロックは返らない", options, async () => {
  await place([[2, FEET, 0], "dark_oak_log"], [[3, FEET, 0], "stripped_oak_log"], [[6, FEET, 0], "oak_log"]);
  await assertFound("oak_log", undefined, [[6, FEET, 0]]);
});

test("条件10: 一致するブロックがない名前では、空の配列が返る", options, async () => {
  await placeAll("gold_block", [[3, FEET, 0]]);
  await assertFound("gold_block", undefined, [[3, FEET, 0]]);
  for (const name of ["diamond_block", "no_such_block", "constructor", "gold", "minecraft:gold_block", ""]) {
    assert.deepEqual(findBlocks(bot, name), [], `名前: "${name}"`);
  }
});

test("条件11: ベッドは1件で、西か北のマスが返り、反対側から見ても座標が変わらない", options, async () => {
  await place(
    ...bed("red_bed", [5, FEET, -6], "east"),
    ...bed("red_bed", [6, FEET, -2], "west"),
    ...bed("red_bed", [9, FEET, 2], "south"),
    ...bed("red_bed", [12, FEET, 7], "north"),
  );
  const cells: Cell[] = [
    [5, FEET, -6],
    [5, FEET, -2],
    [9, FEET, 2],
    [12, FEET, 6],
  ];
  await assertFound("red_bed", undefined, cells);
  await teleport(20.5, FEET, 12.5);
  await assertFound("red_bed", undefined, cells);
});

test("条件11: 扉と2マスの高さの植物は1件で、下のマスが返り、反対側から見ても座標が変わらない", options, async () => {
  const plants: [name: string, at: Cell][] = [
    ["oak_door", [4, FEET, 1]],
    ["iron_door", [6, FEET, -3]],
    ["sunflower", [8, FEET, 2]],
    ["tall_grass", [5, FEET, 5]],
  ];
  for (const [name, at] of plants) await place(...upDown(name, at));
  for (const [name, at] of plants) await assertFound(name, undefined, [at]);
  // 上のマスのほうが近くなる高さから見る。
  await place([[14, FEET + 5, 0], "stone"]);
  await teleport(14.5, FEET + 6, 0.5);
  for (const [name, at] of plants) await assertFound(name, undefined, [at]);
});

test(
  "条件11: 2つつながったチェストは1件で、西か北のマスが返り、反対側から見ても座標が変わらない",
  options,
  async () => {
    const cells: Cell[] = [
      [5, FEET, -6],
      [5, FEET, -2],
      [9, FEET, 2],
      [12, FEET, 6],
    ];
    await placeDoubleChest("chest", [5, FEET, -6], "north");
    await placeDoubleChest("chest", [6, FEET, -2], "south");
    await placeDoubleChest("chest", [9, FEET, 2], "east");
    await placeDoubleChest("chest", [12, FEET, 7], "west");
    await placeDoubleChest("trapped_chest", [4, FEET, 10], "north");
    await placeDoubleChest("copper_chest", [8, FEET, 10], "east");
    const check = async () => {
      await assertFound("chest", undefined, cells);
      await assertFound("trapped_chest", undefined, [[4, FEET, 10]]);
      await assertFound("copper_chest", undefined, [[8, FEET, 10]]);
    };
    await check();
    await teleport(20.5, FEET, 14.5);
    await check();
  },
);

test(
  "条件11: ベッドの片方のマスだけが範囲内でも、代表のマスで返り、並べ替えにも代表のマスを使う",
  options,
  async () => {
    await place(...bed("red_bed", [-5, FEET, 0], "west"), ...bed("red_bed", [5, FEET, 0], "east"));
    const east: FoundBlock = { name: "red_bed", x: 5, y: FEET, z: 0, distance: 5, direction: "east" };
    const west: FoundBlock = { name: "red_bed", x: -6, y: FEET, z: 0, distance: 6, direction: "west" };
    await assertResult("red_bed", { maxDistance: 5 }, [east, west]);
    await assertResult("red_bed", { maxDistance: 5, maxCount: 1 }, [east]);
    await assertResult("red_bed", { maxDistance: 4 }, []);
  },
);

test("条件11: 隣り合わせの2つのベッド、2枚の扉、つながっていない2つのチェストは、2件ずつ返る", options, async () => {
  await place(
    // 横に並べたベッド
    ...bed("red_bed", [4, FEET, -4], "east"),
    ...bed("red_bed", [4, FEET, -3], "east"),
    // 縦に1列に並べたベッド
    ...bed("blue_bed", [4, FEET, 0], "east"),
    ...bed("blue_bed", [6, FEET, 0], "east"),
    // 両開きの扉
    ...upDown("oak_door", [4, FEET, 4], ",facing=north,hinge=left"),
    ...upDown("oak_door", [5, FEET, 4], ",facing=north,hinge=right"),
    [[4, FEET, 7], "chest[type=single,facing=north]"],
    [[5, FEET, 7], "chest[type=single,facing=north]"],
  );
  await assertFound("red_bed", undefined, [
    [4, FEET, -4],
    [4, FEET, -3],
  ]);
  await assertFound("blue_bed", undefined, [
    [4, FEET, 0],
    [6, FEET, 0],
  ]);
  await assertFound("oak_door", undefined, [
    [4, FEET, 4],
    [5, FEET, 4],
  ]);
  await assertFound("chest", undefined, [
    [4, FEET, 7],
    [5, FEET, 7],
  ]);
});

test("条件11: maxCountでは、ベッド1つを1件と数える", options, async () => {
  await place(
    ...bed("red_bed", [3, FEET, 0], "east"),
    ...bed("red_bed", [-6, FEET, 0], "west"),
    ...bed("red_bed", [0, FEET, 10], "south"),
  );
  await assertFound("red_bed", { maxCount: 2 }, [
    [3, FEET, 0],
    [-7, FEET, 0],
  ]);
});

test("条件11: 片方だけ置いたベッドは、そのマスの座標で返る", options, async () => {
  await place([[4, FEET, 0], "red_bed[part=foot,facing=west]"], [[-4, FEET, 0], "blue_bed[part=head,facing=east]"]);
  await assertFound("red_bed", undefined, [[4, FEET, 0]]);
  await assertFound("blue_bed", undefined, [[-4, FEET, 0]]);
});

test(
  "条件12: 続けて2回呼ぶと同じ文字列になり、足したり消したりしたブロックは1秒以内に反映される",
  options,
  async () => {
    const [first, second]: [Cell, Cell] = [
      [4, FEET, 3],
      [-2, FEET, 0],
    ];
    await placeAll("gold_block", [first]);
    await assertFound("gold_block", undefined, [first]);
    assert.equal(JSON.stringify(findBlocks(bot, "gold_block")), JSON.stringify(findBlocks(bot, "gold_block")));

    // assertFoundは、結果が一致するまで1秒しか待たない。
    await setBlock([second, "gold_block"]);
    await assertFound("gold_block", undefined, [second, first]);
    await setBlock([first, "air"]);
    await assertFound("gold_block", undefined, [second]);
  },
);

test("条件13: 受け取っていない地形は飛ばし、境目をまたぐものは受け取り済みのマスで返る", options, async () => {
  await placeAll("gold_block", [
    [-3, FEET, -3],
    [6, FEET, 0],
  ]);
  // チャンクの境目は、x、zとも-17と-16の間、-1と0の間にある。
  await place(...bed("red_bed", [-1, FEET, -5], "east"), ...bed("blue_bed", [-17, FEET, -5], "east"));
  await placeDoubleChest("chest", [-5, FEET, -1], "east");
  await assertFound("gold_block", undefined, [
    [-3, FEET, -3],
    [6, FEET, 0],
  ]);
  await assertFound("red_bed", undefined, [[-1, FEET, -5]]);
  await assertFound("blue_bed", undefined, [[-17, FEET, -5]]);
  await assertFound("chest", undefined, [[-5, FEET, -1]]);

  // 受け取っていない状態を、ボットの側から消して作る。x、zとも-16〜-1のマスが、このチャンクに入る。
  bot.world.unloadColumn(-1, -1);
  await assertFound("gold_block", undefined, [[6, FEET, 0]]);
  await assertFound("red_bed", undefined, [[0, FEET, -5]]);
  await assertFound("blue_bed", undefined, [[-17, FEET, -5]]);
  await assertFound("chest", undefined, [[-5, FEET, 0]]);
});

test("条件14: maxDistanceとmaxCountが範囲の外なら、使える範囲を書いたエラーになる", options, async () => {
  const cell: Cell = [1, FEET, 0];
  await placeAll("gold_block", [cell]);
  for (const maxDistance of [0, 64.1, Number.NaN]) {
    assert.match(errorOf("gold_block", { maxDistance }), /(?<![\d.])1\D+64(?![\d.])/, `maxDistance: ${maxDistance}`);
  }
  for (const maxCount of [0, 101, 1.5]) {
    assert.match(errorOf("gold_block", { maxCount }), /(?<![\d.])1\D+100(?![\d.])/, `maxCount: ${maxCount}`);
  }
  for (const limits of [{ maxDistance: 1 }, { maxDistance: 64 }, { maxCount: 1 }, { maxCount: 100 }]) {
    await assertFound("gold_block", limits, [cell]);
  }
});

test("条件15: 死亡したボットでは、死亡した場所を基準にした結果が返る", options, async () => {
  await leave();
  bot = await join({ respawn: false });
  await sleep(AFTER_JOIN_MS);
  await placeAll("gold_block", [
    [13, FEET, 14],
    [0, FEET, 2],
  ]);
  await teleport(10.5, FEET, 10.5);
  const cell = await botCell();
  assert.deepEqual(cell, [10, FEET, 10], "準備の失敗: ボットのマスが違う");

  const died = new Promise<void>((resolve) => bot.once("death", () => resolve()));
  await run(`kill ${NAME}`, /^Killed/);
  await died;
  assert.deepEqual(await numbers("Health"), [0], "準備の失敗: 死亡していない");
  await assertResult(
    "gold_block",
    undefined,
    expectedFrom(cell, "gold_block", [
      [13, FEET, 14],
      [0, FEET, 2],
    ]),
  );
});

test("条件16: kickで切断されたボットではエラーになる", options, async () => {
  await placeAll("gold_block", [[3, FEET, 0]]);
  const ended = new Promise<void>((resolve) => bot.once("end", () => resolve()));
  await run(`kick ${NAME}`, /^Kicked/);
  await ended;

  const message = errorOf("gold_block");
  assert.match(message, /切断/, `切断されていることが書かれていない: ${message}`);
  assert.match(message, /join/, `joinし直すことが書かれていない: ${message}`);
  const { host, gamePort } = loadTestServer();
  assert.ok(!message.includes(host) && !message.includes(String(gamePort)), `接続先が書かれている: ${message}`);
});

test("条件17: 呼ぶ前後で、ボットの位置と向きが変わらない", options, async () => {
  const cell: Cell = [-6, FEET, -4];
  await placeAll("gold_block", [cell]);
  await teleport(2.3, FEET, 3.7, "30 10");
  await sleep(500);
  const read = async () => ({ position: await numbers("Pos"), rotation: await numbers("Rotation") });
  const before = await read();
  await assertFound("gold_block", undefined, [cell]);
  // 動いていれば、サーバーに届くだけの時間を待つ。
  await sleep(500);
  assert.deepEqual(await read(), before);
});
