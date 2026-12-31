// packages/bot-tools/find-path/GOAL.mdの合格条件を確かめる。先に pnpm server start を実行しておく。
// テスト名の「条件N」は、合格条件の番号を表す。
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { connectTestRcon, loadTestServer } from "@dwarfs-bot/test-server/connection";
import type { Rcon } from "@dwarfs-bot/test-server/rcon";
import { ARENA, resetPlayer, resetWorld, START } from "@dwarfs-bot/test-server/reset";
import mineflayer, { type Bot } from "mineflayer";
import { type FindPathResult, findPath, type PathStep } from "../src/tool.ts";

const NAME = "PathTest";
/** 参加した直後のkillでは、ボットが死亡しないことがある。 */
const AFTER_JOIN_MS = 1_000;
/** RCONで行った準備が、ボットに届くまで待つ時間。 */
const SETUP_LIMIT_MS = 10_000;
/** 地形を変えてから、findPathの結果に反映されるまで待つ時間。 */
const REFLECT_LIMIT_MS = 1_000;
const options = { timeout: 90_000 };
const BODY = 1.8;
const EPSILON = 1e-6;

/** 平らな地面に立ったときに足が入る高さ。テストの中の高さは、ここを0として書く。-1は地面のブロックになる。 */
const F = START.y;
/** x、高さ、z。高さはFからの差。 */
type Cell = [x: number, y: number, z: number];
type Range = number | [from: number, to: number];
type Fill = [x: Range, y: Range, z: Range, block: string];

let rcon: Rcon;
let bot: Bot;
/** 参加に失敗したものも含む、すべてのボット。後始末で切断する。 */
const bots: Bot[] = [];

before(async () => {
  rcon = await connectTestRcon();
  await resetWorld(rcon);
  bot = await join(NAME);
});
after(async () => {
  for (const joined of bots) if (!joined._client.ended) joined._client.socket.destroy();
  if (!rcon) return;
  await waitFor("ボットがlistからいなくならない", async () => !(await rcon.send("list")).includes(NAME));
  await resetWorld(rcon);
  rcon.close();
});

async function join(username: string, extra: { respawn?: boolean } = {}): Promise<Bot> {
  const server = loadTestServer();
  const joined = mineflayer.createBot({
    host: server.host,
    port: server.gamePort,
    username,
    auth: "offline",
    version: "26.1",
    ...extra,
  });
  bots.push(joined);
  await new Promise<void>((resolve, reject) => {
    joined.once("spawn", resolve);
    joined.once("error", reject);
    joined.once("end", (reason) => reject(new Error(`参加できずに切断された: ${reason}`)));
  });
  await joined.waitForChunksToLoad();
  await sleep(AFTER_JOIN_MS);
  await resetPlayer(rcon, username);
  return joined;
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
  assert.match(await rcon.send(command), expected, `準備の失敗: ${command}`);
}

const ends = (range: Range): [number, number] => (typeof range === "number" ? [range, range] : range);

async function fill([x, y, z, block]: Fill): Promise<void> {
  const [x0, x1] = ends(x);
  const [y0, y1] = ends(y);
  const [z0, z1] = ends(z);
  await run(`fill ${x0} ${F + y0} ${z0} ${x1} ${F + y1} ${z1} minecraft:${block}`, /filled/);
}

/** ボットに地形が届いたことを知るための目印。どのルートからも届かない、範囲の上端に置く。 */
const MARKER = { x: ARENA.min, y: ARENA.top, z: ARENA.min };
let builds = 0;

/** 地形を平らに戻してから、書いた順にブロックを置き、ボットを立たせる。 */
async function build(fills: Fill[], [x, y, z]: Cell = [0, 0, 0], offset: [x: number, z: number] = [0.5, 0.5]) {
  await resetWorld(rcon);
  for (const entry of fills) await fill(entry);
  // 直前の目印と区別できるように、2種類を交互に置く。
  const marker = builds++ % 2 === 0 ? "gold_block" : "iron_block";
  await run(`setblock ${MARKER.x} ${MARKER.y} ${MARKER.z} minecraft:${marker}`, /Changed/);
  const place = bot.entity.position.clone().set(MARKER.x, MARKER.y, MARKER.z);
  await waitFor("地形が届かない", () => bot.blockAt(place)?.name === marker);
  await stand([x, y, z], offset);
}

async function stand([x, y, z]: Cell, offset: [x: number, z: number] = [0.5, 0.5]): Promise<void> {
  const at = { x: x + offset[0], y: F + y, z: z + offset[1] };
  await resetPlayer(rcon, NAME, at);
  const arrived = bot.entity.position.clone().set(at.x, at.y, at.z);
  await waitFor("ボットに位置が届かない", () => bot.entity.position.distanceTo(arrived) < 0.01);
}

/** 中心が(0, 0)で、1辺が2r+1マスの、正方形の輪。 */
function ring(r: number, y: Range, block: string): Fill[] {
  return [
    [[-r, r], y, -r, block],
    [[-r, r], y, r, block],
    [-r, y, [-r, r], block],
    [r, y, [-r, r], block],
  ];
}
/** 越えられない、高さ3ブロックの囲い。 */
const walls = (r = 2): Fill[] => ring(r, [0, 2], "stone");
/** 囲いの東側(2, 0)に、扉を付ける。 */
const wallsWithDoor = (door: string, open: boolean, facing = "east"): Fill[] => [
  ...walls(),
  [2, [0, 1], 0, "air"],
  [2, 0, 0, `${door}[facing=${facing},half=lower,open=${open}]`],
  [2, 1, 0, `${door}[facing=${facing},half=upper,open=${open}]`],
];
const wallsWithGate = (open: boolean): Fill[] => [
  ...walls(),
  [2, [0, 1], 0, "air"],
  [2, 0, 0, `oak_fence_gate[facing=east,open=${open}]`],
];

// ---- RCONで読んだブロックとの照合 ----

type Kind = {
  /** 当たり判定の、ブロックの底からの高さ。なければ0 */
  top: number;
  liquid?: "water" | "lava";
  /** 閉じていて、手で開けられる扉かフェンスゲート */
  closed?: true;
};
/** 上から順に調べ、最初に当てはまったものを使う。 */
const KINDS: [predicate: string, kind: Kind][] = [
  ["#minecraft:air", { top: 0 }],
  ["minecraft:grass_block", { top: 1 }],
  ["minecraft:stone", { top: 1 }],
  ["minecraft:dirt", { top: 1 }],
  ["minecraft:water[level=0]", { top: 0, liquid: "water" }],
  ["minecraft:lava", { top: 0, liquid: "lava" }],
  ["minecraft:stone_slab[type=bottom,waterlogged=false]", { top: 0.5 }],
  ["minecraft:white_carpet", { top: 1 / 16 }],
  ["minecraft:farmland", { top: 15 / 16 }],
  ["minecraft:pointed_dripstone[vertical_direction=up,thickness=tip]", { top: 11 / 16 }],
  ["#minecraft:fences", { top: 1.5 }],
  ["#minecraft:walls", { top: 1.5 }],
  ["#minecraft:fence_gates[open=true]", { top: 0 }],
  ["#minecraft:fence_gates[open=false]", { top: 1.5, closed: true }],
  // 開いた扉の板は、向きによってさえぎる。それは条件8で確かめる。
  ["#minecraft:doors[open=true]", { top: 0 }],
  ["#minecraft:mob_interactable_doors[open=false]", { top: 1, closed: true }],
  ["minecraft:iron_door[open=false]", { top: 1 }],
];
/** 水源の水面の、ブロックの底からの高さ。 */
const WATER_TOP = 8 / 9;

async function matches(x: number, y: number, z: number, predicate: string): Promise<boolean> {
  const reply = await rcon.send(`execute if block ${x} ${y} ${z} ${predicate}`);
  assert.match(reply, /^Test (passed|failed)/, `RCONで(${x}, ${y}, ${z})を読めなかった: ${predicate}`);
  return reply.startsWith("Test passed");
}

/** 1つのルートを確かめる間だけ、読んだブロックを覚える。 */
function blockReader() {
  const known = new Map<string, Kind>();
  return async (x: number, y: number, z: number): Promise<Kind> => {
    const key = `${x},${y},${z}`;
    const cached = known.get(key);
    if (cached) return cached;
    for (const [predicate, kind] of KINDS) {
      if (!(await matches(x, y, z, predicate))) continue;
      known.set(key, kind);
      return kind;
    }
    throw new Error(`テストの誤り: (${key})に、KINDSにないブロックがある`);
  };
}

async function position(name = NAME): Promise<{ x: number; y: number; z: number }> {
  const reply = await rcon.send(`data get entity ${name} Pos`);
  const [x, y, z] = (reply.split("entity data: ")[1]?.match(/-?\d+(\.\d+)?(E-?\d+)?/g) ?? []).map(Number);
  assert.ok(x !== undefined && y !== undefined && z !== undefined, `RCONの位置を読み取れなかった: ${reply}`);
  return { x, y, z };
}

type Found = Extract<FindPathResult, { found: true }>;
type Position = { x: number; y: number; z: number };
const show = ({ x, y, z }: Position) => `(${x}, ${y}, ${z})`;
const DIRECTIONS = { north: [0, -1], east: [1, 0], south: [0, 1], west: [-1, 0] } as const;

/** 足の高さの差から段数を求める。上りは正、下りは負の差を渡す。 */
const levels = (difference: number) => Math.max(0, Math.ceil(Math.abs(difference) - 0.2 - EPSILON));

/** GOAL.mdの「found: trueになる条件では、毎回、次のことも確かめる」を、RCONで読んだ位置とブロックで確かめる。 */
async function assertRoute(result: Found, target: Position): Promise<void> {
  const { steps, legs, length, maxDrop } = result;
  const read = blockReader();
  const at = await position();
  const start = { x: Math.floor(at.x), y: Math.floor(at.y + EPSILON), z: Math.floor(at.z) };

  /** 足が入るマスから、足の高さを求める。立てなければ失敗にする。 */
  const standing = async (cell: Position): Promise<{ height: number; water: boolean }> => {
    const inside = await read(cell.x, cell.y, cell.z);
    assert.notEqual(inside.liquid, "lava", `${show(cell)}は溶岩の中`);
    if (inside.liquid === "water") return { height: cell.y + WATER_TOP, water: true };
    if (inside.top > 0 && inside.top < 1) return { height: cell.y + inside.top, water: false };
    const below = await read(cell.x, cell.y - 1, cell.z);
    assert.ok(below.top >= 1, `${show(cell)}の足の下に、立てるブロックも水もない`);
    return { height: cell.y - 1 + below.top, water: false };
  };

  const opened = new Set<string>();
  /** fromからtoの高さまで、体をさえぎるブロックと溶岩がないことを確かめる。 */
  const assertClear = async ({ x, z }: Position, from: number, to: number) => {
    for (let y = Math.floor(from) - 1; y < to - EPSILON; y++) {
      if (opened.has(`${x},${y},${z}`)) continue;
      const { top, liquid } = await read(x, y, z);
      const blocked = top > 0 && y + top > from + EPSILON;
      assert.ok(!blocked, `(${x}, ${y}, ${z})のブロックが、高さ${from}〜${to}を通る体をさえぎる`);
      assert.ok(liquid !== "lava" || y + 1 <= from, `(${x}, ${y}, ${z})の溶岩に、体が触れる`);
    }
  };

  let last: Position = start;
  let from = await standing(start);
  let deepest = 0;
  for (const step of steps) {
    assert.ok([step.x, step.y, step.z].every(Number.isInteger), `座標が整数でない: ${show(step)}`);
    const moved = Math.abs(step.x - last.x) + Math.abs(step.z - last.z);
    assert.equal(moved, 1, `${show(last)}から${show(step)}へ、東西南北に1マスで進んでいない`);

    const { closed } = await read(step.x, step.y, step.z);
    assert.equal(step.action, closed ? "open-door" : null, `${show(step)}のaction`);
    if (closed) for (const y of [step.y, step.y + 1]) opened.add(`${step.x},${y},${step.z}`);
    // 開けて通るフェンスゲートと扉の上には立たないので、足の高さは、下のブロックで決まる。
    const to = closed
      ? { height: step.y - 1 + (await read(step.x, step.y - 1, step.z)).top, water: false }
      : await standing(step);

    const difference = to.height - from.height;
    if (difference > 0) {
      const limit = from.water && !to.water ? 0.2 : 1.2;
      assert.ok(difference <= limit + EPSILON, `${show(last)}から${show(step)}へ、${difference}ブロック上っている`);
    } else {
      deepest = Math.max(deepest, levels(difference));
    }
    const head = Math.max(from.height, to.height) + BODY;
    await assertClear(last, from.height, head);
    await assertClear(step, to.height, head);
    last = step;
    from = to;
  }
  assert.deepEqual({ x: last.x, y: last.y, z: last.z }, target, "ルートの最後が目的地ではない");
  assert.equal(length, steps.length, "lengthとstepsの数");
  assert.equal(maxDrop, deepest, "maxDropと、RCONで読んだブロックから求めた段数");

  let { x, z } = start;
  const walked: { x: number; z: number }[] = [];
  for (const [i, leg] of legs.entries()) {
    assert.ok(Number.isInteger(leg.steps) && leg.steps > 0, `legsの${i}番目のsteps: ${leg.steps}`);
    assert.notEqual(leg.direction, legs[i - 1]?.direction, `legsの${i}番目が、前の区間と同じ向き`);
    const [dx, dz] = DIRECTIONS[leg.direction];
    for (let n = 0; n < leg.steps; n++) {
      x += dx;
      z += dz;
      walked.push({ x, z });
    }
  }
  assert.deepEqual(
    walked,
    steps.map((step) => ({ x: step.x, z: step.z })),
    "legsをたどったマスとsteps",
  );
}

// ---- 期待する結果 ----

type Options = { maxDistance?: number };
type Expected = {
  length?: number;
  maxDrop?: number;
  /** 通るマスのすべて。最後は目的地 */
  cells?: Cell[];
  /** 必ず通るマス */
  through?: Cell[];
  /** open-doorが付くマスのすべて。省略すると、1つもないことを確かめる */
  doors?: Cell[];
};
const relative = ({ x, y, z }: Position): Cell => [x, y - F, z];

const find = ([x, y, z]: Cell, extra?: Options) => findPath(bot, x, F + y, z, extra);

async function expectRoute(target: Cell, expected: Expected, extra?: Options): Promise<Found> {
  const result = find(target, extra);
  assert.ok(result.found, `(${target})へのルートが返らなかった: ${result.found || result.reason}`);
  const [x, y, z] = target;
  await assertRoute(result, { x, y: F + y, z });
  const cells = result.steps.map(relative);
  const context = `ルート: ${JSON.stringify(cells)}`;
  if (expected.length !== undefined) assert.equal(result.length, expected.length, `length。${context}`);
  if (expected.maxDrop !== undefined) assert.equal(result.maxDrop, expected.maxDrop, `maxDrop。${context}`);
  if (expected.cells) assert.deepEqual(cells, expected.cells);
  for (const cell of expected.through ?? []) {
    assert.ok(
      cells.some((passed) => String(passed) === String(cell)),
      `(${cell})を通っていない。${context}`,
    );
  }
  const doors = result.steps.filter((step: PathStep) => step.action === "open-door").map(relative);
  assert.deepEqual(doors, expected.doors ?? [], `open-doorのマス。${context}`);
  return result;
}

/** 「ルートを返せないとき」の理由を見分ける言葉。GOAL.mdの同じ項目の文から取った。 */
const REASONS = {
  far: /maxDistance.*より遠い/s,
  unloaded: /地形を.*受け取っていない/s,
  unstandable: /目的地.*立てない/s,
  noStart: /出発できない/,
  limit: /20,?000/,
  noRoute: /ルートがない(?!とは限らない)/,
};
type Reason = keyof typeof REASONS;

/** 理由の文が、期待した理由のどれか1つだけに当てはまることを確かめる。 */
function expectNoRoute(target: Cell, expected: Reason | Reason[] = "noRoute", extra?: Options): void {
  const result = find(target, extra);
  assert.ok(!result.found, `(${target})へのルートが返った: ${JSON.stringify(result)}`);
  const matched = (Object.keys(REASONS) as Reason[]).filter((name) => REASONS[name].test(result.reason));
  assert.equal(matched.length, 1, `理由が1つに決まらない（${matched}）: ${result.reason}`);
  assert.ok([expected].flat().includes(matched[0] as Reason), `理由が${expected}ではない: ${result.reason}`);
}

// ---- 合格条件 ----

test("条件1: 平地では、東西南北と斜めの目的地へ、最短のルートが返る。負の座標でも同じ", options, async () => {
  for (const [start, offset] of [
    [
      [0, 0, 0],
      [0.5, 0.5],
    ],
    // 切り捨てと、四捨五入や0への丸めとの違いが出る位置。
    [
      [-21, 0, -21],
      [0.8, 0.1],
    ],
  ] as [Cell, [number, number]][]) {
    await build([], start, offset);
    for (const [dx, dz] of [
      [0, -10],
      [10, 0],
      [0, 10],
      [-10, 0],
      [7, -5],
      [-4, 9],
    ] as const) {
      const length = Math.abs(dx) + Math.abs(dz);
      await expectRoute([start[0] + dx, 0, start[2] + dz], { length, maxDrop: 0 });
    }
  }
});

test("条件2: 壁の端を回る。高さ2ブロックの穴は通り、高さ1ブロックの穴は通らない", options, async () => {
  const wall: Fill = [[-3, 4], [0, 2], -5, "stone"];
  const target: Cell = [0, 0, -10];
  await build([wall]);
  await expectRoute(target, { length: 18, maxDrop: 0, through: [[-4, 0, -5]] });
  await build([wall, [2, [0, 1], -5, "air"]]);
  await expectRoute(target, { length: 14, maxDrop: 0, through: [[2, 0, -5]] });
  await build([wall, [2, 0, -5, "air"]]);
  await expectRoute(target, { length: 18, maxDrop: 0, through: [[-4, 0, -5]] });
});

test("条件3: ボットか目的地を高さ3ブロックの壁で囲むと、ルートは返らない", options, async () => {
  await build(walls());
  expectNoRoute([5, 0, 0]);
  // 囲いの外は広いので、ボットの側から調べると、20,000マスの上限に先に当たる。
  await build(walls(), [6, 0, 0]);
  expectNoRoute([0, 0, 0], ["noRoute", "limit"]);
});

test("条件4: 1段の段差が続く階段と、ハーフブロックを上る", options, async () => {
  await build([
    ...[1, 2, 3, 4, 5].map((height): Fill => [height + 1, [0, height - 1], 0, "stone"]),
    [[7, 9], [0, 4], 0, "stone"],
  ]);
  await expectRoute([9, 5, 0], { length: 9, maxDrop: 0 });

  // x=3の高さは1.5ブロックなので、x=2のハーフブロックからしか上れない。
  await build([
    [2, 0, 0, "stone_slab"],
    [3, 0, 0, "stone"],
    [3, 1, 0, "stone_slab"],
  ]);
  const cells: Cell[] = [
    [1, 0, 0],
    [2, 0, 0],
    [3, 1, 0],
  ];
  await expectRoute([3, 1, 0], { cells, maxDrop: 0 });
});

test(
  "条件4: 囲いの1か所が高さ2ブロックなら上らず、1ブロックなら越える。低い天井があると上らない",
  options,
  async () => {
    const target: Cell = [5, 0, 0];
    await build([...walls(), [2, 2, 0, "air"]]);
    expectNoRoute(target);
    const low: Fill[] = [...walls(), [2, [1, 2], 0, "air"]];
    await build(low);
    await expectRoute(target, { length: 5, maxDrop: 1, through: [[2, 1, 0]] });
    await build([...low, [1, 2, 0, "stone"]]);
    expectNoRoute(target);
  },
);

for (const block of ["oak_fence", "cobblestone_wall"]) {
  test(`条件5: ${block}の囲いは、隣に足場があるときだけ越える`, options, async () => {
    const target: Cell = [5, 0, 0];
    const fence = ring(2, 0, block);
    await build(fence);
    expectNoRoute(target);

    const inside: Fill = [1, 0, 0, "stone"];
    const over: Cell[] = [
      [1, 1, 0],
      [2, 1, 0],
    ];
    const ground: Cell[] = [
      [3, 0, 0],
      [4, 0, 0],
      [5, 0, 0],
    ];
    await build([...fence, inside]);
    await expectRoute(target, { cells: [...over, ...ground], maxDrop: 2 });

    await build([...fence, inside, [3, 0, 0, "stone"]]);
    await expectRoute(target, { cells: [...over, [3, 1, 0], ...ground.slice(1)], maxDrop: 1 });

    await build([...fence, [1, 0, 0, "stone_slab"]]);
    await expectRoute(target, { cells: [[1, 0, 0], [2, 1, 0], ...ground], maxDrop: 2 });

    await build([...fence, inside, [[1, 2], 3, 0, "stone"]]);
    expectNoRoute(target);
  });
}

for (const [name, scene] of [
  ["木の扉", (open) => wallsWithDoor("oak_door", open)],
  ["銅の扉", (open) => wallsWithDoor("copper_door", open)],
  ["フェンスゲート", wallsWithGate],
] as [string, (open: boolean) => Fill[]][]) {
  test(`条件6: 閉じた${name}を通るルートではopen-doorになり、開いていればnullになる`, options, async () => {
    const door: Cell = [2, 0, 0];
    await build(scene(false));
    await expectRoute([5, 0, 0], { length: 5, maxDrop: 0, through: [door], doors: [door] });
    await build(scene(true));
    await expectRoute([5, 0, 0], { length: 5, maxDrop: 0, through: [door], doors: [] });
  });
}

test("条件7: 閉じた鉄の扉は通れず、開いていれば通る", options, async () => {
  await build(wallsWithDoor("iron_door", false));
  expectNoRoute([5, 0, 0]);
  await build(wallsWithDoor("iron_door", true));
  await expectRoute([5, 0, 0], { length: 5, maxDrop: 0, through: [[2, 0, 0]], doors: [] });
});

test("条件8: 開いた扉の板を横切る向きには進めない", options, async () => {
  // 北か南を向く扉は、開くと、板が東か西の辺に移る。
  for (const facing of ["north", "south"]) {
    await build(wallsWithDoor("oak_door", true, facing));
    expectNoRoute([5, 0, 0]);
    // 閉じていれば板に触れずに進めるが、開けてから通るルートだけを探すので、同じ結果になる。
    await build(wallsWithDoor("oak_door", false, facing));
    expectNoRoute([5, 0, 0]);
  }
});

test("条件9: 遠回りで増えるマス数が2なら扉を避け、4なら扉を通る", options, async () => {
  const wall: Fill[] = [
    [2, [0, 2], [-12, 12], "stone"],
    [2, 0, 0, "oak_door[facing=east,half=lower,open=false]"],
    [2, 1, 0, "oak_door[facing=east,half=upper,open=false]"],
  ];
  await build([...wall, [2, [0, 2], 1, "air"]]);
  await expectRoute([4, 0, 0], { length: 6, through: [[2, 0, 1]], doors: [] });
  await build([...wall, [2, [0, 2], 2, "air"]]);
  await expectRoute([4, 0, 0], { length: 4, doors: [[2, 0, 0]] });
});

test("条件10: 水は、足すコストより遠回りのマス数が少なければ避け、多ければ通る", options, async () => {
  // 幅1マスなら足すコストは8、幅2マスなら16。
  for (const [x, z, detour] of [
    [2, [-3, 2], 6],
    [2, [-5, 4], null],
    [[2, 3], [-7, 6], 14],
    [[2, 3], [-9, 8], null],
  ] as [Range, Range, number | null][]) {
    await build([[x, -1, z, "water"]]);
    if (detour !== null) await expectRoute([5, 0, 0], { length: 5 + detour, maxDrop: 0 });
    else await expectRoute([5, 0, 0], { length: 5, maxDrop: 0, through: [[2, -1, 0]] });
  }
});

test("条件10: 水を通るしかなければ、渡って、水面と同じ高さの岸に上がる。高い岸には上がらない", options, async () => {
  await build([...ring(2, -1, "water"), ...ring(3, -1, "water")]);
  const through: Cell[] = [
    [2, -1, 0],
    [3, -1, 0],
  ];
  await expectRoute([6, 0, 0], { length: 6, maxDrop: 0, through });

  await build([...ring(2, -1, "air"), ...ring(2, -2, "water")]);
  expectNoRoute([6, 0, 0]);
});

test("条件11: 溶岩で囲むとルートは返らず、避ける道があれば、遠回りでも返る", options, async () => {
  await build(ring(2, -1, "lava"));
  expectNoRoute([5, 0, 0]);
  await build([[2, -1, [-30, 30], "lava"]]);
  await expectRoute([4, 0, 0], { length: 66, maxDrop: 0 });
});

test("条件12: 高い足場から下りるしかないとき、段数がmaxDropになる", options, async () => {
  for (const drop of [2, 3, 4, 5]) {
    await build([[[-1, 1], [0, drop - 1], [-1, 1], "stone"]], [0, drop, 0]);
    await expectRoute([4, 0, 0], { length: 4, maxDrop: drop });
  }
});

/**
 * 高さdropの足場(0, 0)から、東へ直接下りる道と、西の階段で下りて南を回って戻る道を作る。目的地は(2, 0, 0)。
 * 両側の壁で、階段の途中からは下りられない。階段の道は、直接下りるより2×(flat+drop)+4マス長い。
 */
function stairs(drop: number, flat: number): Fill[] {
  const lowest = -(flat + drop - 1);
  const steps = Array.from({ length: drop - 1 }, (_, i): Fill => [-flat - 1 - i, [0, drop - 2 - i], 0, "stone"]);
  return [
    [[-flat, 0], [0, drop - 1], 0, "stone"],
    ...steps,
    [[lowest, 0], [0, drop + 2], -1, "stone"],
    [[lowest, 0], [0, drop + 2], 1, "stone"],
  ];
}

test("条件12: 階段の遠回りが、足すコストより短ければ階段を、長ければ直接下りる道を通る", options, async () => {
  for (const [drop, flat, detour] of [
    [2, 0, 8],
    [2, 2, null],
    [4, 3, 18],
    [4, 5, null],
    [5, 7, 28],
    [5, 9, null],
  ] as [number, number, number | null][]) {
    await build(stairs(drop, flat), [0, drop, 0]);
    if (detour === null) await expectRoute([2, 0, 0], { length: 2, maxDrop: drop });
    else await expectRoute([2, 0, 0], { length: 2 + detour, maxDrop: 1 });
  }
});

test("条件13: 2段下りた先から、元の場所へのルートは返らない", options, async () => {
  await build([...ring(7, [0, 4], "stone"), [[-1, 1], [0, 1], [-1, 1], "stone"]], [0, 2, 0]);
  await expectRoute([4, 0, 0], { length: 4, maxDrop: 2 });
  await stand([4, 0, 0]);
  expectNoRoute([0, 2, 0]);
});

test("条件14: 耕地とカーペットの上は、平らな地面として通る", options, async () => {
  for (const [y, block] of [
    [-1, "farmland[moisture=7]"],
    [0, "white_carpet"],
  ] as const) {
    await build([[[1, 3], y, [-6, 6], block]]);
    const through: Cell[] = [1, 2, 3].map((x) => [x, y, 0]);
    await expectRoute([5, 0, 0], { length: 5, maxDrop: 0, through });
    await expectRoute([2, y, 0], { cells: through.slice(0, 2), maxDrop: 0 });
  }
});

test("条件15: 遠い、受け取っていない、立てない目的地は、理由を区別して返す", options, async () => {
  await build([
    [3, 0, 0, "stone"],
    [0, -1, -5, "lava"],
  ]);
  expectNoRoute([3, 0, 0], "unstandable");
  expectNoRoute([3, 5, 0], "unstandable");
  expectNoRoute([0, -1, -5], "unstandable");

  expectNoRoute([0, 0, 6], "far", { maxDistance: 5 });
  await expectRoute([0, 0, 6], { length: 6 }, { maxDistance: 6 });
  // 省略したときの上限は64。
  const loaded = bot.entity.position.clone();
  await waitFor("65マス先の地形が届かない", () => bot.blockAt(loaded.set(0, F - 1, 65)) !== null);
  await expectRoute([0, 0, 64], { length: 64 });
  expectNoRoute([0, 0, 65], "far");
  await expectRoute([0, 0, 65], { length: 65 }, { maxDistance: 65 });

  // 受け取っていない状態を、ボットの側から消して作る。xもzも負のマスだけが、このチャンクに入る。
  const column = bot.world.getColumn(-1, -1);
  bot.world.unloadColumn(-1, -1);
  try {
    expectNoRoute([-5, 0, -5], "unloaded");
  } finally {
    bot.world.setColumn(-1, -1, column);
  }
});

test("条件16: 調べるマスが20,000を超えると、ルートがないときとは異なる理由になる", options, async () => {
  const target: Cell = [10, 0, 0];
  const enclosed: Fill[] = [
    [[8, 12], [0, 2], [-2, 2], "stone"],
    [[9, 11], [0, 2], [-1, 1], "air"],
  ];
  await build(enclosed);
  // ボットの周りの161×161マス（25,921マス）の地形が届くまで待つ。
  const at = bot.entity.position.clone();
  const range = [-80, -64, -48, -32, -16, 0, 16, 32, 48, 64, 80];
  await waitFor("広い範囲の地形が届かない", () =>
    range.every((x) => range.every((z) => bot.blockAt(at.set(x, F - 1, z)) !== null)),
  );
  expectNoRoute(target, "limit");

  // 94×94マスに閉じ込めると、上限より少ないので、調べ終わる。
  const { min, max } = ARENA;
  await build([
    ...enclosed,
    [[min, max], [0, 2], min, "stone"],
    [[min, max], [0, 2], max, "stone"],
    [min, [0, 2], [min, max], "stone"],
    [max, [0, 2], [min, max], "stone"],
  ]);
  expectNoRoute(target, "noRoute");
});

test("条件17: ボットがいるマスを目的地にすると、空のルートが返る", options, async () => {
  await build([]);
  assert.deepEqual(find([0, 0, 0]), { found: true, steps: [], legs: [], length: 0, maxDrop: 0 });
});

test("条件18: 続けて2回呼ぶと同じ結果になり、置いた壁は1秒以内に反映される", options, async () => {
  await build([[3, -1, [-2, 2], "water"]]);
  // 同じコストのルートがいくつもある、斜めの目的地。
  const target: Cell = [8, 0, -7];
  await expectRoute(target, { length: 15 });
  assert.equal(JSON.stringify(find(target)), JSON.stringify(find(target)));

  await build([]);
  await expectRoute([0, 0, -6], { length: 6 });
  await fill([[-3, 3], [0, 2], -3, "stone"]);
  const deadline = Date.now() + REFLECT_LIMIT_MS;
  while (true) {
    const result = find([0, 0, -6]);
    if (result.found && result.length === 14) break;
    assert.ok(Date.now() < deadline, `1秒待っても、置いた壁が反映されない: ${JSON.stringify(result)}`);
    await sleep(20);
  }
  await expectRoute([0, 0, -6], { length: 14 });
});

test("条件19: ルートを探しても、ボットの位置と扉の状態は変わらない", options, async () => {
  await build(wallsWithDoor("oak_door", false));
  const from = await position();
  await expectRoute([5, 0, 0], { length: 5, doors: [[2, 0, 0]] });
  // 遅れて動き出したり、扉を開けたりしないかを見る。
  await sleep(1_000);
  assert.deepEqual(await position(), from);
  for (const [y, half] of [
    [F, "lower"],
    [F + 1, "upper"],
  ] as const) {
    assert.ok(await matches(2, y, 0, `minecraft:oak_door[half=${half},open=false]`), `扉の${half}が変わった`);
  }
});

const messageOf = (call: () => unknown): string => {
  try {
    call();
  } catch (err) {
    assert.ok(err instanceof Error, `Errorでないものが投げられた: ${err}`);
    return err.message;
  }
  return assert.fail("エラーにならなかった");
};

test("条件20: 整数でない座標と、範囲の外のmaxDistanceはエラーになる", options, async () => {
  await build([]);
  for (const bad of [1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.match(
      messageOf(() => findPath(bot, bad, F, 0)),
      /整数/,
    );
    assert.match(
      messageOf(() => findPath(bot, 0, bad, 0)),
      /整数/,
    );
    assert.match(
      messageOf(() => findPath(bot, 0, F, bad)),
      /整数/,
    );
  }
  for (const maxDistance of [0, 129, Number.NaN]) {
    const message = messageOf(() => find([3, 0, 0], { maxDistance }));
    assert.match(message, /maxDistance/, `maxDistanceが${maxDistance}のとき`);
    assert.match(message, /[ぁ-ん]/, `日本語でない: ${message}`);
  }
  for (const maxDistance of [1, 128]) await expectRoute([1, 0, 0], { length: 1 }, { maxDistance });
});

test("条件20: 死亡して復活していないボットと、切断されたボットでは、エラーになる", options, async () => {
  await build([]);
  // 死亡したまま切断すると、同じ名前では次も死亡したまま参加し、spawnイベントが来ない。毎回違う名前にする。
  const dead = await join(`${NAME}${Date.now().toString(36).slice(-6)}`, { respawn: false });
  const died = new Promise<void>((resolve) => dead.once("death", () => resolve()));
  await run(`kill ${dead.username}`, /^Killed/);
  await died;
  assert.match(
    messageOf(() => findPath(dead, 3, F, 0)),
    /死亡/,
  );

  const kicked = await join(`${NAME}Kick`);
  const ended = new Promise<void>((resolve) => kicked.once("end", () => resolve()));
  await run(`kick ${kicked.username}`, /^Kicked/);
  await ended;
  const message = messageOf(() => findPath(kicked, 3, F, 0));
  assert.match(message, /切断/);
  assert.match(message, /join/);
  const { host, gamePort } = loadTestServer();
  assert.ok(!message.includes(host) && !message.includes(String(gamePort)), `接続先が書かれている: ${message}`);
});

test("条件21: どのブーツを着けていても、装備なしのときと同じ結果になる", options, async () => {
  // 足場から、直接下りる道と階段の道がある。その東に、水を通る道と、水を避ける道がある。
  await build([...stairs(4, 3), [8, -1, [-3, 2], "water"], [12, -1, [-20, 20], "water"]], [0, 4, 0]);
  const targets: Cell[] = [
    [2, 0, 0],
    [10, 0, 0],
    [14, 0, 0],
  ];
  const bare: string[] = [];
  for (const target of targets) bare.push(JSON.stringify(await expectRoute(target, {})));

  for (const [item, enchantment] of [
    ["diamond_boots", "frost_walker:2"],
    ["diamond_boots", "depth_strider:3"],
    ["diamond_boots", "feather_falling:4"],
    ["leather_boots", null],
  ] as const) {
    const [id, level] = enchantment?.split(":") ?? [];
    const components = id ? `[enchantments={"minecraft:${id}":${level}}]` : "";
    await run(`item replace entity ${NAME} armor.feet with minecraft:${item}${components}`, /^Replaced/);
    const worn = await rcon.send(`data get entity ${NAME} equipment.feet`);
    assert.match(worn, new RegExp(`minecraft:${item}`), "準備の失敗: ブーツを着けていない");
    if (id) assert.match(worn, new RegExp(`minecraft:${id}"?: ${level}`), "準備の失敗: エンチャントが付いていない");
    await waitFor("ブーツがボットに届かない", () => {
      const boots = bot.inventory.slots[8];
      // 届くエンチャントは番号なので、着けるものごとに違うレベルで見分ける。
      return boots?.name === item && (!id || JSON.stringify(boots.enchants).includes(`"level":${level}`));
    });
    for (const [i, target] of targets.entries()) {
      assert.equal(JSON.stringify(find(target)), bare[i], `${enchantment ?? item}で(${target})へのルートが変わった`);
    }
  }
});

test("条件22: 22段の下りは通り、23段は、下りる先が水でも通らない", options, async () => {
  const pillar = (height: number): Fill => [0, [0, height - 1], 0, "stone"];
  const target: Cell = [3, 0, 0];
  await build([pillar(22)], [0, 22, 0]);
  await expectRoute(target, { length: 3, maxDrop: 22 });
  await build([pillar(23)], [0, 23, 0]);
  expectNoRoute(target);
  await build([[[-5, 5], -1, [-5, 5], "water"], pillar(23)], [0, 23, 0]);
  expectNoRoute([8, 0, 0]);

  await build([pillar(23), [1, [0, 21], 0, "stone"]], [0, 23, 0]);
  await expectRoute([4, 0, 0], { length: 4, maxDrop: 22, through: [[1, 22, 0]] });
});

test("条件23: 上向きの鍾乳石の先端へは、10段まで下りる", options, async () => {
  const tips: Fill = [[-5, 5], 0, [-5, 5], "pointed_dripstone[vertical_direction=up,thickness=tip]"];
  for (const height of [10, 11]) {
    await build([tips, [0, [0, height - 1], 0, "stone"]], [0, height, 0]);
    // 先端の高さは0.6875ブロックなので、落差は9.3125と10.3125ブロック、段数は10と11になる。
    if (height === 10) await expectRoute([2, 0, 0], { length: 2, maxDrop: 10 });
    else expectNoRoute([2, 0, 0]);
  }
});
