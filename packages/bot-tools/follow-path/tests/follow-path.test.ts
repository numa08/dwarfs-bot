// packages/bot-tools/follow-path/GOAL.mdの合格条件を確かめる。先に pnpm server start を実行しておく。
// テスト名の「条件N」は、合格条件の番号を表す。
import assert from "node:assert/strict";
import type { EventEmitter } from "node:events";
import { after, afterEach, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { findPath } from "@dwarfs-bot/bot-tools-find-path";
import { connectTestRcon, loadTestServer } from "@dwarfs-bot/test-server/connection";
import type { Rcon } from "@dwarfs-bot/test-server/rcon";
import { ARENA, resetPlayer, resetWorld, START } from "@dwarfs-bot/test-server/reset";
import mineflayer, { type Bot, type ControlState } from "mineflayer";
import { followPath, type PathLeg, type PathPosition } from "../src/tool.ts";

const NAME = "FollowTest";
/** 参加した直後のkillでは、ボットが死亡しないことがある。 */
const AFTER_JOIN_MS = 1_000;
/** RCONで行った準備が、ボットに届くまで待つ時間。 */
const SETUP_LIMIT_MS = 10_000;
/** 途中で死亡か切断したときに、エラーになるまでの上限。 */
const ERROR_LIMIT_MS = 1_000;
const options = { timeout: 120_000 };
const EPSILON = 1e-6;
/** 止まったとみなす、位置の差。 */
const STILL = 0.01;
/** 最後のマスの中心からの、水平のずれの上限。 */
const CENTER = 0.3;

/** 平らな地面に立ったときに足が入る高さ。テストの中の高さは、ここを0として書く。-1は地面のブロックになる。 */
const F = START.y;
/** x、高さ、z。高さはFからの差。 */
type Cell = [x: number, y: number, z: number];
type Range = number | [from: number, to: number];
type Fill = [x: Range, y: Range, z: Range, block: string];
type Direction = PathLeg["direction"];
type Route = { legs: PathLeg[]; steps: PathPosition[] };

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
  bots = [];
  await waitFor("ボットがlistからいなくならない", async () => !(await rcon.send("list")).includes(NAME));
});

async function waitFor(what: string, done: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + SETUP_LIMIT_MS;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`時間内に確かめられなかった: ${what}`);
    await sleep(20);
  }
}

// ---- 準備 ----

/** RCONは失敗しても文章を返すだけなので、期待した返答かどうかを確かめる。 */
async function run(command: string, expected: RegExp): Promise<void> {
  assert.match(await rcon.send(command), expected, `準備の失敗: ${command}`);
}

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
  await bot.waitForChunksToLoad();
  await sleep(AFTER_JOIN_MS);
  await resetPlayer(rcon, username);
  return bot;
}

const ends = (range: Range): [number, number] => (typeof range === "number" ? [range, range] : range);

async function fill([x, y, z, block]: Fill): Promise<void> {
  const [x0, x1] = ends(x);
  const [y0, y1] = ends(y);
  const [z0, z1] = ends(z);
  await run(`fill ${x0} ${F + y0} ${z0} ${x1} ${F + y1} ${z1} minecraft:${block}`, /filled/);
}

/** ボットに地形が届いたことを知るための目印。どのルートからも離れた、範囲の上端に置く。 */
const MARKER = { x: ARENA.min, y: ARENA.top, z: ARENA.min };
let marks = 0;

/** ここまでにRCONで変えた地形が、ボットに届くまで待つ。 */
async function synced(bot: Bot): Promise<void> {
  // 直前の目印と区別できるように、2種類を交互に置く。
  const marker = marks++ % 2 === 0 ? "gold_block" : "iron_block";
  await run(`setblock ${MARKER.x} ${MARKER.y} ${MARKER.z} minecraft:${marker}`, /Changed/);
  const place = bot.entity.position.clone().set(MARKER.x, MARKER.y, MARKER.z);
  await waitFor("地形が届かない", () => bot.blockAt(place)?.name === marker);
}

/** 地形を平らに戻してから、書いた順にブロックを置き、ボットを立たせる。 */
async function build(bot: Bot, fills: Fill[], at: Cell = [0, 0, 0]): Promise<void> {
  await resetWorld(rcon);
  for (const entry of fills) await fill(entry);
  await synced(bot);
  await stand(bot, at);
}

async function stand(bot: Bot, [x, y, z]: Cell, offset: [x: number, z: number] = [0.5, 0.5]): Promise<void> {
  const at = { x: x + offset[0], y: F + y, z: z + offset[1] };
  await resetPlayer(rcon, bot.username, at);
  const arrived = bot.entity.position.clone().set(at.x, at.y, at.z);
  await waitFor("ボットに位置が届かない", () => bot.entity.position.distanceTo(arrived) < 0.01);
}

const VECTORS: Record<Direction, [x: number, z: number]> = {
  north: [0, -1],
  east: [1, 0],
  south: [0, 1],
  west: [-1, 0],
};
const LETTERS: Record<string, Direction> = { n: "north", e: "east", s: "south", w: "west" };

/**
 * 出発のマスと進み方から、legsとstepsを作る。
 * 進み方は、向きの頭文字、マス数（省略すると1）、1マスごとの高さの変化（省略すると0）を並べて書く。
 * 例えば"e2 e3+1 n"は、東へ2マス、1段ずつ上りながら東へ3マス、北へ1マスを表す。
 */
function route([x, y, z]: Cell, moves: string): Route {
  const legs: PathLeg[] = [];
  const steps: PathPosition[] = [];
  for (const move of moves.split(" ")) {
    const [, letter = "", count = "", rise = ""] = /^([nesw])(\d*)([+-]\d+)?$/.exec(move) ?? [];
    const direction = LETTERS[letter];
    assert.ok(direction, `テストの誤り: ${move}`);
    const length = Number(count || 1);
    const last = legs.at(-1);
    if (last?.direction === direction) last.steps += length;
    else legs.push({ direction, steps: length });
    for (let i = 0; i < length; i++) {
      x += VECTORS[direction][0];
      y += Number(rise || 0);
      z += VECTORS[direction][1];
      steps.push({ x, y: F + y, z });
    }
  }
  return { legs, steps };
}

/** 出発のマスとルートのマスだけが空いた、高さ3ブロックの壁に挟まれた通路。 */
function corridor(start: Cell, { steps }: Route): Fill[] {
  const cells = [{ x: start[0], z: start[2] }, ...steps];
  const xs = cells.map(({ x }) => x);
  const zs = cells.map(({ z }) => z);
  return [
    [[Math.min(...xs) - 1, Math.max(...xs) + 1], [0, 2], [Math.min(...zs) - 1, Math.max(...zs) + 1], "stone"],
    ...cells.map(({ x, z }): Fill => [x, [0, 2], z, "air"]),
  ];
}

type Opening = "oak_door" | "iron_door" | "oak_fence_gate";

/** 扉かフェンスゲートを置く。扉は2ブロックの高さがある。 */
function opening([x, y, z]: Cell, block: Opening, open: boolean, facing: Direction): Fill[] {
  if (block === "oak_fence_gate") return [[x, y, z, `${block}[facing=${facing},open=${open}]`]];
  return [
    [x, y, z, `${block}[facing=${facing},half=lower,open=${open}]`],
    [x, y + 1, z, `${block}[facing=${facing},half=upper,open=${open}]`],
  ];
}
/** x=atを南北に横切る、高さ3ブロックの壁。z=0に扉がある。 */
const wallWithOpening = (at: number, block: Opening, open: boolean, facing: Direction = "east"): Fill[] => [
  [at, [0, 2], [-3, 3], "stone"],
  [at, [0, 1], 0, "air"],
  ...opening([at, 0, 0], block, open, facing),
];

const isOpen = async ([x, y, z]: Cell, block: Opening, open: boolean) =>
  (await rcon.send(`execute if block ${x} ${F + y} ${z} minecraft:${block}[open=${open}]`)).startsWith("Test passed");

/** 置いてある扉かフェンスゲートを、RCONで開けるか閉める。扉の上半分は、下半分に合わせてサーバーが変える。 */
async function setOpen(cell: Cell, block: Opening, open: boolean, facing: Direction = "east"): Promise<void> {
  const [lower] = opening(cell, block, open, facing);
  assert.ok(lower);
  await fill(lower);
  const [x, y, z] = cell;
  assert.ok(await isOpen(cell, block, open), "準備の失敗: 扉の状態が変わらない");
  if (block !== "oak_fence_gate") {
    assert.ok(await isOpen([x, y + 1, z], block, open), "準備の失敗: 扉の上半分の状態が変わらない");
  }
}

// ---- RCONで読む値 ----

async function data(name: string, key: string): Promise<string> {
  const reply = await rcon.send(`data get entity ${name} ${key}`);
  const value = /entity data: (.*)$/s.exec(reply)?.[1];
  assert.ok(value !== undefined, `RCONで${key}を読めなかった: ${reply}`);
  return value;
}

async function position(name = NAME): Promise<PathPosition> {
  const [x, y, z] = ((await data(name, "Pos")).match(/-?\d+(\.\d+)?(E-?\d+)?/g) ?? []).map(Number);
  assert.ok(x !== undefined && y !== undefined && z !== undefined, "RCONの位置を読み取れなかった");
  return { x, y, z };
}

/** 足が入るマス。高さはFからの差にする。 */
const cellOf = ({ x, y, z }: PathPosition): Cell => [Math.floor(x), Math.floor(y + EPSILON) - F, Math.floor(z)];
const show = (value: unknown) => JSON.stringify(value);

function assertSame(actual: PathPosition, expected: PathPosition, what: string): void {
  const moved = Math.hypot(actual.x - expected.x, actual.y - expected.y, actual.z - expected.z);
  assert.ok(moved < STILL, `${what}: ${show(expected)} → ${show(actual)}`);
}

/** 1秒待っても、位置が変わらないことを確かめる。 */
async function assertStill(from: PathPosition, name = NAME): Promise<void> {
  await sleep(1_000);
  assertSame(await position(name), from, "止まったはずのボットが動いた");
}

function assertCentered(at: PathPosition): void {
  const off = Math.hypot(at.x - Math.floor(at.x) - 0.5, at.z - Math.floor(at.z) - 0.5);
  assert.ok(off <= CENTER + EPSILON, `マスの中心から${off}ずれて止まった: ${show(at)}`);
}

// ---- 呼び出しと、結果の確認 ----

type Outcome = { at: number } & ({ value: string } | { error: unknown });
type Walk = {
  outcome: Promise<Outcome>;
  /** 終わっていれば結果、歩いている間はundefined */
  done(): Outcome | undefined;
};

/** followPathを呼び、待たずに戻る。待つ前に失敗しても、処理されないエラーにしない。 */
function start(bot: Bot, { legs, steps }: Route): Walk {
  let finished: Outcome | undefined;
  const outcome = followPath(bot, legs, steps).then(
    (value): Outcome => ({ at: Date.now(), value }),
    (error: unknown): Outcome => ({ at: Date.now(), error }),
  );
  void outcome.then((result) => {
    finished = result;
  });
  return { outcome, done: () => finished };
}

async function returnValue(walk: Walk): Promise<string> {
  const outcome = await walk.outcome;
  if ("error" in outcome) throw outcome.error;
  return outcome.value;
}

/** 歩いている途中で、RCONの位置が条件を満たすまで待つ。その前に終わったら失敗にする。 */
async function walkUntil(walk: Walk, reached: (at: PathPosition) => boolean): Promise<PathPosition> {
  for (;;) {
    const at = await position();
    const outcome = walk.done();
    if (outcome) {
      if ("error" in outcome) throw outcome.error;
      assert.fail(`途中で戻った: ${outcome.value}`);
    }
    if (reached(at)) return at;
    await sleep(20);
  }
}

/** 「着く」を確かめる。 */
async function assertArrived(walk: Walk, { steps }: Route, name = NAME): Promise<void> {
  const value = await returnValue(walk);
  const at = await position(name);
  assert.equal(value, "Arrived");
  const last = steps.at(-1);
  assert.ok(last);
  assert.deepEqual(cellOf(at), [last.x, last.y - F, last.z], `最後のマスにいない: ${show(at)}`);
  assertCentered(at);
  await assertStill(at, name);
}
const arrives = (bot: Bot, path: Route) => assertArrived(start(bot, path), path, bot.username);

/** 理由の文を見分ける言葉。GOAL.mdの「途中で止まるとき」の表の、原因の欄から取った。 */
const CAUSES = {
  start: /出発/,
  door: /閉じ/,
  blocked: /通れない/,
  changed: /地形が.*変わ/s,
  unknown: /地形.*(分からない|受け取っていない)/s,
  stuck: /進めない/,
  off: /ルートから外れ/,
};
type Cause = keyof typeof CAUSES;
const EAST = /東|east/;

/** 文の中に、数がこの順に続けて書かれているか。座標の書き方は決めない。 */
function mentions(text: string, numbers: number[]): boolean {
  const found = (text.match(/-?\d+/g) ?? []).map(Number);
  return found.some((_, i) => numbers.every((number, j) => found[i + j] === number));
}
function assertMentions(text: string, [x, y, z]: Cell, what: string): void {
  assert.ok(mentions(text, [x, F + y, z]), `理由の文に、${what}の座標(${x}, ${F + y}, ${z})がない: ${text}`);
}

type Stop = {
  /** 止まるマス。省略すると、どのマスかは確かめない */
  cell?: Cell;
  /** マスの中心から0.3ブロック以内に止まるか。省略するとtrue */
  centered?: boolean;
  says?: RegExp[];
};

/** 「止まる」を確かめ、理由の文と、戻った時点の位置を返す。原因を複数渡すと、そのどれか1つに当てはまればよい。 */
async function assertStopped(
  walk: Walk,
  cause: Cause | Cause[],
  { cell, centered = true, says = [] }: Stop,
): Promise<{ reason: string; at: PathPosition }> {
  const reason = await returnValue(walk);
  const at = await position();
  assert.notEqual(reason, "Arrived", `止まるはずなのに、着いた: ${show(at)}`);
  if (cell) assert.deepEqual(cellOf(at), cell, `止まったマスが違う: ${show(at)} ${reason}`);
  const matched = (Object.keys(CAUSES) as Cause[]).filter((name) => CAUSES[name].test(reason));
  assert.equal(matched.length, 1, `原因が1つに決まらない（${matched}）: ${reason}`);
  assert.ok([cause].flat().includes(matched[0] as Cause), `原因が${cause}ではない: ${reason}`);
  assertMentions(reason, cellOf(at), "いまのマス");
  for (const pattern of says) assert.match(reason, pattern);
  if (centered) assertCentered(at);
  await assertStill(at);
  return { reason, at };
}

/** 日本語のエラーになったことを確かめる。 */
function assertError(outcome: Outcome | undefined, pattern: RegExp, what = ""): void {
  assert.ok(outcome, `${what}: まだ終わっていない`);
  assert.ok("error" in outcome, `${what}: エラーにならなかった: ${show(outcome)}`);
  const { error } = outcome;
  assert.ok(error instanceof Error);
  assert.match(error.message, pattern, what);
  assert.match(error.message, /[ぁ-ん]/, "日本語のエラーではない");
  const { host, gamePort } = loadTestServer();
  for (const secret of [host, String(gamePort)]) {
    assert.ok(!error.message.includes(secret), "エラーの文に、接続先がある");
  }
}

const CONTROLS: ControlState[] = ["forward", "back", "left", "right", "jump", "sprint", "sneak"];
const pressed = (bot: Bot) => CONTROLS.filter((control) => bot.getControlState(control));

const died = (bot: Bot) => new Promise<void>((resolve) => bot.once("death", () => resolve()));
const ended = (bot: Bot) => new Promise<void>((resolve) => bot.once("end", () => resolve()));

// ---- 合格条件 ----

test("条件1: 平地で、東西南北に5マスずつ歩くと着く。負の座標でも同じ", options, async () => {
  const bot = await join();
  await build(bot, []);
  for (const from of [
    [0, 0, 0],
    [-21, 0, -21],
  ] as Cell[]) {
    for (const move of ["n5", "e5", "s5", "w5"]) {
      await stand(bot, from);
      await arrives(bot, route(from, move));
    }
  }
});

test("条件1: まっすぐ20マスのルートに、8秒以内に着く", options, async () => {
  const bot = await join();
  await build(bot, []);
  const path = route([0, 0, 0], "e20");
  const from = Date.now();
  const walk = start(bot, path);
  await assertArrived(walk, path);
  const elapsed = (await walk.outcome).at - from;
  assert.ok(elapsed <= 8_000, `${elapsed}ミリ秒かかった`);
});

test("条件2: 1か2マスごとに曲がる、幅1マスの通路を通り抜ける", options, async () => {
  const bot = await join();
  const path = route([0, 0, 0], "e2 n e n2 w2 n w n2 e2 n");
  await build(bot, corridor([0, 0, 0], path));
  await arrives(bot, path);
});

test("条件3: 出発のマスの中心から0.25ブロックずれていても、幅1マスの通路に入る", options, async () => {
  const bot = await join();
  await build(bot, [
    [[1, 6], [0, 2], [-6, 1], "stone"],
    [-1, [0, 2], [-6, -1], "stone"],
    [[1, 6], [0, 2], 0, "air"],
  ]);
  for (const move of ["e5", "n5"]) {
    for (const offset of [
      [0.25, 0.5],
      [0.75, 0.5],
      [0.5, 0.25],
      [0.5, 0.75],
    ] as [number, number][]) {
      await stand(bot, [0, 0, 0], offset);
      await arrives(bot, route([0, 0, 0], move));
    }
  }
});

const terrains: [name: string, fills: Fill[], from: Cell, moves: string][] = [
  ...(
    [
      ["上る", [0, 0, 0], "e5+1 e2"],
      ["下りる", [7, 5, 0], "w2 w5-1 w"],
    ] as [string, Cell, string][]
  ).map(([name, from, moves]): [string, Fill[], Cell, string] => [
    `5段続く階段を${name}`,
    [
      ...[1, 2, 3, 4].map((height): Fill => [height, [0, height - 1], [-1, 1], "stone"]),
      [[5, 8], [0, 4], [-1, 1], "stone"],
    ],
    from,
    moves,
  ]),
  ...(
    [
      ["上る", [0, 0, 0], "e e+1 e e+1 e"],
      ["下りる", [5, 2, 0], "w w-1 w w-1 w"],
    ] as [string, Cell, string][]
  ).map(([name, from, moves]): [string, Fill[], Cell, string] => [
    `ハーフブロックの階段を${name}`,
    [
      [1, 0, [-1, 1], "stone_slab"],
      [[2, 3], 0, [-1, 1], "stone"],
      [3, 1, [-1, 1], "stone_slab"],
      [[4, 6], [0, 1], [-1, 1], "stone"],
    ],
    from,
    moves,
  ]),
  ["カーペットの上を歩く", [[[1, 3], 0, [-1, 1], "white_carpet"]], [0, 0, 0], "e5"],
  ["耕地の上を歩く", [[[1, 3], -1, [-1, 1], "farmland[moisture=7]"]], [0, 0, 0], "e-1 e2 e+1 e"],
  ["1段上った直後に曲がる", [[2, 0, [-3, 0], "stone"]], [0, 0, 0], "e e+1 n2"],
];
for (const [name, fills, from, moves] of terrains) {
  test(`条件4: ${name}`, options, async () => {
    const bot = await join();
    await build(bot, fills, from);
    await arrives(bot, route(from, moves));
  });
}

/** x=2を南北に横切る、高さ1.5ブロックの柵。東西の隣に、高さ1ブロックの足場がある。 */
const fenceWithSteps = (block: string): Fill[] => [
  [2, 0, [-2, 2], block],
  [1, 0, 0, "stone"],
  [3, 0, 0, "stone"],
];
const CLOSED_GATE = "oak_fence_gate[facing=east,open=false]";
for (const block of ["oak_fence", "cobblestone_wall", CLOSED_GATE]) {
  // 条件24の「ゲートの1つ上のマスにすると、越えて着く」も、フェンスゲートのこのテストで確かめる。
  test(`条件5、24: 隣に足場がある${block}の上を越える`, options, async () => {
    const bot = await join();
    await build(bot, fenceWithSteps(block));
    await arrives(bot, route([0, 0, 0], "e+1 e2 e-1 e"));
  });
}

for (const drop of [2, 5, 22]) {
  test(`条件6: 幅1マスの足場から${drop}段下り、stepsのマスに着地する`, options, async () => {
    const bot = await join();
    const from: Cell = [0, drop, 0];
    for (const after of ["", " n2"]) {
      await build(bot, [[[0, 2], [0, drop - 1], 0, "stone"]], from);
      const path = route(from, `e2 e-${drop}${after}`);
      const walk = start(bot, path);
      // 満腹だと体力はすぐに回復するので、最も減ったときの値を見る。
      let health = 20;
      let landed: PathPosition | undefined;
      while (!walk.done()) {
        const at = await position();
        if (at.y < F + STILL) landed ??= at;
        health = Math.min(health, parseFloat(await data(NAME, "Health")));
      }
      await assertArrived(walk, path);
      assert.equal(Math.floor((landed ?? (await position())).x), 3, `着地した列が違う: ${show(landed)}`);
      assert.ok(health > 0, "死亡した");
      if (drop > 2) assert.ok(health < 20, "体力が減っていない");
    }
  });
}

for (const depth of [1, 3]) {
  const water: Fill = [[2, 5], [-depth, -1], [-1, 1], "water"];
  test(`条件7: 深さ${depth}の水を渡り、水面と同じ高さの岸に上がる`, options, async () => {
    const bot = await join();
    await build(bot, [water]);
    await arrives(bot, route([0, 0, 0], "e e-1 e3 e+1 e"));
  });

  test(`条件7: 最後のマスが、深さ${depth}の水面のとき`, options, async () => {
    const bot = await join();
    await build(bot, [water]);
    const value = await returnValue(start(bot, route([0, 0, 0], "e e-1 e2")));
    const at = await position();
    assert.equal(value, "Arrived");
    assert.deepEqual([Math.floor(at.x), Math.floor(at.z)], [4, 0], `列が違う: ${show(at)}`);
  });
}

for (const block of ["oak_door", "oak_fence_gate"] as const) {
  for (const [side, door, outside, enter, exit] of [
    ["east", [2, 0, 0], [5, 0, 0], "w5", "e5"],
    ["north", [0, 0, -2], [0, 0, -5], "s5", "n5"],
  ] as [Direction, Cell, Cell, string, string][]) {
    test(`条件8: ${side}側の開いた${block}を通って、家に入り、出る`, options, async () => {
      const bot = await join();
      const [x, , z] = door;
      await build(
        bot,
        [
          [[-2, 2], [0, 2], [-2, 2], "stone"],
          [[-1, 1], [0, 2], [-1, 1], "air"],
          [x, [0, 1], z, "air"],
          ...opening(door, block, true, side),
        ],
        outside,
      );
      await arrives(bot, route(outside, enter));
      await arrives(bot, route([0, 0, 0], exit));
      assert.ok(await isOpen(door, block, true), "扉が閉じた");
    });
  }
}

const BY_HAND = /手で.*開けられない/s;
for (const block of ["oak_door", "oak_fence_gate", "iron_door"] as const) {
  test(`条件9: 閉じた${block}の手前で止まり、開けてから残りを渡すと着く`, options, async () => {
    const bot = await join();
    const door: Cell = [3, 0, 0];
    await build(bot, wallWithOpening(3, block, false));
    const walk = start(bot, route([0, 0, 0], "e5"));
    const { reason } = await assertStopped(walk, "door", { cell: [2, 0, 0], says: [new RegExp(block)] });
    assertMentions(reason, door, "扉");
    assert.equal(BY_HAND.test(reason), block === "iron_door", `手で開けられるかどうかの説明が違う: ${reason}`);
    assert.ok(await isOpen(door, block, false), "扉が開いた");

    await setOpen(door, block, true);
    await synced(bot);
    await arrives(bot, route([2, 0, 0], "e3"));
  });
}

/** 壁のうち、体をさえぎるどのブロックを書くかは決めない。 */
function assertMentionsWall(reason: string, x: number): void {
  const written = [0, 1, 2].some((y) => mentions(reason, [x, F + y, 0]));
  assert.ok(written, `理由の文に、x=${x}の壁の座標がない: ${reason}`);
}

test("条件10: 高さ3ブロックの壁の手前で止まる", options, async () => {
  const bot = await join();
  await build(bot, [[4, [0, 2], [-3, 3], "stone"]]);
  const walk = start(bot, route([0, 0, 0], "e6"));
  const { reason } = await assertStopped(walk, "blocked", { cell: [3, 0, 0], says: [/stone/, EAST] });
  assertMentionsWall(reason, 4);
});

/** ボットが歩き始めるまで待ち、x=9の地形を変える。変え終わったときに、まだ3マス以上手前にいることを確かめる。 */
async function changeAhead(walk: Walk, change: () => Promise<void>): Promise<void> {
  await walkUntil(walk, ({ x }) => x > 1.5);
  await change();
  const { x } = await position();
  assert.ok(x < 7, `準備の失敗: 地形を変える前に、近づきすぎた: ${x}`);
}

test("条件10: 歩き始めたあとに、先に壁を置いても、手前で止まる", options, async () => {
  const bot = await join();
  await build(bot, []);
  const walk = start(bot, route([0, 0, 0], "e12"));
  await changeAhead(walk, () => fill([9, [0, 2], [-3, 3], "stone"]));
  const { reason } = await assertStopped(walk, "blocked", { cell: [8, 0, 0], says: [/stone/, EAST] });
  assertMentionsWall(reason, 9);
});

test("条件10: 歩き始めたあとに、先の開いた扉を閉じると、手前で止まる", options, async () => {
  const bot = await join();
  await build(bot, wallWithOpening(9, "oak_door", true));
  const walk = start(bot, route([0, 0, 0], "e12"));
  await changeAhead(walk, () => setOpen([9, 0, 0], "oak_door", false));
  const { reason } = await assertStopped(walk, "door", { cell: [8, 0, 0], says: [/oak_door/] });
  assertMentions(reason, [9, 0, 0], "扉");
  assert.ok(await isOpen([9, 0, 0], "oak_door", false), "扉が開いた");
});

/** 「地形が変わった」の理由の文に、stepsのマスと、いまの地形で足が入るマスのyがあることを確かめる。 */
function assertMentionsChange(reason: string, step: Cell, depth: number): void {
  assertMentions(reason, step, "stepsのマス");
  assert.ok(mentions(reason, [F - depth]), `理由の文に、いまの地形のy（${F - depth}）がない: ${reason}`);
}

test("条件11: 歩き始めたあとに、先の足場を深さ3ブロックまで消すと、手前で止まる", options, async () => {
  const bot = await join();
  await build(bot, []);
  const walk = start(bot, route([0, 0, 0], "e12"));
  await changeAhead(walk, () => fill([9, [-3, -1], 0, "air"]));
  const { reason } = await assertStopped(walk, "changed", { cell: [8, 0, 0], says: [EAST] });
  assertMentionsChange(reason, [9, 0, 0], 3);
});

for (const depth of [1, 3]) {
  test(`条件11: 呼ぶ前に、途中の足場を深さ${depth}ブロックまで消しておくと、手前で止まる`, options, async () => {
    const bot = await join();
    await build(bot, [[4, [-depth, -1], 0, "air"]]);
    const walk = start(bot, route([0, 0, 0], "e6"));
    const { reason } = await assertStopped(walk, "changed", { cell: [3, 0, 0], says: [EAST] });
    assertMentionsChange(reason, [4, 0, 0], depth);
  });
}

test("条件11: 歩き始めたあとに、先の足場を溶岩に替えると、手前で止まる", options, async () => {
  const bot = await join();
  await build(bot, []);
  const walk = start(bot, route([0, 0, 0], "e12"));
  await changeAhead(walk, () => fill([9, -1, 0, "lava"]));
  await assertStopped(walk, "blocked", { cell: [8, 0, 0], says: [/溶岩|lava/, EAST] });
});

test("条件11: ルートから3マス離れた場所を変えても、止まらずに着く", options, async () => {
  const bot = await join();
  await build(bot, []);
  const path = route([0, 0, 0], "e12");
  const walk = start(bot, path);
  await changeAhead(walk, async () => {
    await fill([[0, 12], [0, 2], 3, "stone"]);
    await fill([[0, 12], [-3, -1], -3, "air"]);
  });
  await assertArrived(walk, path);
});

test("条件12: 動かないエンティティにさえぎられると、4秒以内に止まる", options, async () => {
  const bot = await join();
  await build(bot, []);
  await run(`summon minecraft:shulker 4 ${F} 0 {NoAI:1b,Silent:1b}`, /Summoned/);
  await waitFor("shulkerが届かない", () => Object.values(bot.entities).some(({ name }) => name === "shulker"));
  const walk = start(bot, route([0, 0, 0], "e8"));
  let last = await position();
  let movedAt = Date.now();
  while (!walk.done()) {
    const at = await position();
    if (Math.hypot(at.x - last.x, at.y - last.y, at.z - last.z) > STILL) {
      last = at;
      movedAt = Date.now();
    }
  }
  await assertStopped(walk, "stuck", { cell: [3, 0, 0], centered: false, says: [EAST] });
  const waited = (await walk.outcome).at - movedAt;
  assert.ok(waited <= 4_000, `位置が変わらなくなってから、${waited}ミリ秒かかった`);
});

test("条件13: 歩いている途中にtpでルートの外へ動かすと、移った先で止まる", options, async () => {
  const bot = await join();
  await build(bot, []);
  const walk = start(bot, route([0, 0, 0], "e12"));
  await walkUntil(walk, ({ x }) => x > 3);
  await run(`tp ${NAME} 4.5 ${F} 3.5`, /Teleported/);
  await assertStopped(walk, "off", { cell: [4, 0, 3], centered: false });
});

test("条件13: 歩いている途中に足元のブロックを消すと、落ちた先で止まる", options, async () => {
  const bot = await join();
  await build(bot, []);
  const walk = start(bot, route([0, 0, 0], "e12"));
  const { x } = await walkUntil(walk, (at) => at.x > 3);
  const column = Math.floor(x);
  // 命令が届くまでに進む分を見込んで、前後のマスもまとめて消す。次のマスが変わったことに、先に気づいてもよい。
  await fill([[column - 1, column + 3], [-3, -1], 0, "air"]);
  const { at } = await assertStopped(walk, ["off", "changed"], { centered: false });
  const [landed, y, z] = cellOf(at);
  assert.deepEqual([y, z], [-3, 0], `落ちた先にいない: ${show(at)}`);
  assert.ok(landed >= column - 1 && landed <= column + 3, `落ちた先にいない: ${show(at)}`);
});

test("条件14: 閉じた扉の板に触れない向きでも、手前で止まる", options, async () => {
  const bot = await join();
  await build(bot, wallWithOpening(3, "oak_door", false, "north"));
  const walk = start(bot, route([0, 0, 0], "e5"));
  const { reason } = await assertStopped(walk, "door", { cell: [2, 0, 0], says: [/oak_door/] });
  assertMentions(reason, [3, 0, 0], "扉");
  assert.ok(await isOpen([3, 0, 0], "oak_door", false), "扉が開いた");
});

/** 東へ、2段の階段、2段の下り、x=6の扉、水が続く通路。壁があるので、ほかのルートはない。 */
const course = (open: boolean): Fill[] => [
  [[-1, 12], [0, 5], [-1, 1], "stone"],
  [[0, 12], [0, 5], 0, "air"],
  [1, 0, 0, "stone"],
  [[2, 3], [0, 1], 0, "stone"],
  [6, [2, 5], 0, "stone"],
  ...opening([6, 0, 0], "oak_door", open, "east"),
  [[8, 9], -1, 0, "water"],
];
const COURSE_END: Cell = [11, 0, 0];

function find(bot: Bot, [x, y, z]: Cell) {
  const found = findPath(bot, x, F + y, z);
  assert.ok(found.found, `準備の失敗: ルートが返らない: ${found.found || found.reason}`);
  return found;
}

test("条件15: findPathが返したlegsとstepsをそのまま渡すと、目的地に着く", options, async () => {
  const bot = await join();
  await build(bot, course(true));
  const found = find(bot, COURSE_END);
  assert.equal(found.length, 11);
  assert.equal(found.maxDrop, 2);
  assert.deepEqual(found.steps.at(-1), { x: 11, y: F, z: 0, action: null });
  await arrives(bot, found);
});

test("条件15: 扉が閉じていると手前で止まり、開けてからfindPathを呼び直すと着く", options, async () => {
  const bot = await join();
  await build(bot, course(false));
  const first = find(bot, COURSE_END);
  const closed = first.steps.filter(({ action }) => action === "open-door");
  assert.deepEqual(closed, [{ x: 6, y: F, z: 0, action: "open-door" }]);
  const { reason } = await assertStopped(start(bot, first), "door", { cell: [5, 0, 0] });
  assertMentions(reason, [6, 0, 0], "扉");

  await setOpen([6, 0, 0], "oak_door", true);
  await synced(bot);
  await arrives(bot, find(bot, COURSE_END));
});

test("条件16: 空のlegsとstepsを渡すと、動かずにArrivedが返る", options, async () => {
  const bot = await join();
  await build(bot, []);
  const before = await position();
  assert.equal(await returnValue(start(bot, { legs: [], steps: [] })), "Arrived");
  assertSame(await position(), before, "動いた");
  await assertStill(before);
});

test("条件17: 正しくない引数はエラーになり、動かない", options, async () => {
  const bot = await join();
  await build(bot, []);
  const before = await position();
  const { legs, steps } = route([0, 0, 0], "e3 n2");
  const withLeg = (leg: unknown) => ({ legs: [...legs.slice(0, 1), leg], steps });
  const withStep = (step: unknown) => ({ legs, steps: [...steps.slice(0, 4), step] });
  const last = steps.at(-1);
  const invalid: [name: string, args: { legs: unknown; steps: unknown }][] = [
    ...["northeast", "North", "up", "", "toString", undefined].map(
      (direction): [string, { legs: unknown; steps: unknown }] => [
        `向きが${direction}`,
        withLeg({ direction, steps: 2 }),
      ],
    ),
    ...[0, -1, 1.5, Number.NaN, "2"].map((count): [string, { legs: unknown; steps: unknown }] => [
      `マス数が${show(count)}（${count}）`,
      withLeg({ direction: "north", steps: count }),
    ]),
    ["先頭の区間の向きがnortheast", { legs: [{ direction: "northeast", steps: 3 }, ...legs.slice(1)], steps }],
    ...[undefined, null, "east", { direction: "east", steps: 5 }].map(
      (value): [string, { legs: unknown; steps: unknown }] => [`legsが${show(value)}`, { legs: value, steps }],
    ),
    ...[undefined, null, "3", { x: 1, y: F, z: 0 }].map((value): [string, { legs: unknown; steps: unknown }] => [
      `stepsが${show(value)}`,
      { legs, steps: value },
    ]),
    ...(["x", "y", "z"] as const).flatMap((axis) =>
      [1.5, Number.NaN].map((value): [string, { legs: unknown; steps: unknown }] => [
        `最後の${axis}が${value}`,
        withStep({ ...last, [axis]: value }),
      ]),
    ),
    ["stepsが1つ少ない", { legs, steps: steps.slice(0, -1) }],
    ["stepsが1つ多い", { legs, steps: [...steps, { x: 3, y: F, z: -3 }] }],
    ["最後のマスの向きが、legsと合わない", withStep({ x: 4, y: F, z: -1 })],
    ["最後のマスが、2マス離れている", withStep({ x: 3, y: F, z: -3 })],
    ["legsの最後の向きが、stepsと逆", withLeg({ direction: "south", steps: 2 })],
    ["legsだけが空", { legs: [], steps }],
    ["stepsだけが空", { legs, steps: [] }],
  ];
  for (const [name, args] of invalid) {
    assertError(await start(bot, args as Route).outcome, /legs|steps|direction/, name);
  }
  assert.deepEqual(pressed(bot), []);
  await assertStill(before);
});

test("条件18: 歩いている途中で死亡すると、1秒以内にエラーになり、復活した場所から動かない", options, async () => {
  const bot = await join();
  await build(bot, []);
  const walk = start(bot, route([0, 0, 0], "e20"));
  await walkUntil(walk, ({ x }) => x > 3);
  await run(`kill ${NAME}`, /^Killed/);
  const killed = Date.now();
  const outcome = await walk.outcome;
  assertError(outcome, /死/);
  assert.ok(outcome.at - killed <= ERROR_LIMIT_MS, `${outcome.at - killed}ミリ秒かかった`);
  await waitFor("復活する", async () => parseFloat(await data(NAME, "Health")) > 0);
  const respawned = await position();
  await waitFor("着地する", async () => {
    const at = await position();
    assert.ok(
      Math.hypot(at.x - respawned.x, at.z - respawned.z) < STILL,
      `着地までに横へ動いた: ${show(respawned)} → ${show(at)}`,
    );
    return Math.abs(at.y - F) < STILL;
  });
  const landed = await position();
  assert.ok(Math.hypot(landed.x - START.x, landed.z - START.z) < 1, `復活した場所から動いた: ${show(landed)}`);
  await sleep(1_500);
  await assertStill(landed);
});

test("条件18: 歩いている途中で切断されると、1秒以内にエラーになり、そのあと呼んでもエラーになる", options, async () => {
  const bot = await join();
  await build(bot, []);
  const walk = start(bot, route([0, 0, 0], "e20"));
  await walkUntil(walk, ({ x }) => x > 3);
  await run(`kick ${NAME}`, /^Kicked/);
  const kicked = Date.now();
  const outcome = await walk.outcome;
  assertError(outcome, /切断/);
  assert.ok(outcome.at - kicked <= ERROR_LIMIT_MS, `${outcome.at - kicked}ミリ秒かかった`);
  // 処理されないエラーは、テストランナーがこのテストの失敗にする。歩き終わるはずの時刻を過ぎるまで待つ。
  await sleep(5_000);

  const again = await start(bot, route([0, 0, 0], "e5")).outcome;
  assertError(again, /切断/);
  assertError(again, /join/);
});

test("条件18: 死亡していて復活していないボットに呼ぶと、エラーになる", options, async () => {
  const bot = await join(NAME, { respawn: false });
  const dead = died(bot);
  await run(`kill ${NAME}`, /^Killed/);
  await dead;
  assertError(await start(bot, route([0, 0, 0], "e5")).outcome, /死/);
});

test("条件19: 前進の操作中のボットに呼ぶとエラーになり、同じ向きに歩き続ける", options, async () => {
  const bot = await join();
  await build(bot, []);
  await bot.look(0, 0, true);
  bot.setControlState("forward", true);
  await waitFor("歩き始めない", async () => (await position()).z < -0.5);
  const from = await position();
  const [x, , z] = cellOf(from);
  assertError(await start(bot, route([x, 0, z], "e5")).outcome, /止め/);
  assert.deepEqual(pressed(bot), ["forward"]);
  await sleep(1_000);
  const to = await position();
  assert.ok(from.z - to.z > 3.5, `北に歩き続けていない: ${show(from)} → ${show(to)}`);
  assert.ok(Math.abs(to.x - from.x) < STILL, `横にずれた: ${show(from)} → ${show(to)}`);
});

test("条件19: 歩いている途中にもう一度呼ぶと、2回目だけがエラーになり、1回目は最後のマスに着く", options, async () => {
  const bot = await join();
  await build(bot, []);
  const path = route([0, 0, 0], "e6 n4");
  const walk = start(bot, path);
  const at = await walkUntil(walk, ({ x }) => x > 2);
  assertError(await start(bot, route(cellOf(at), "s5")).outcome, /./);
  assert.equal(walk.done(), undefined, "1回目が終わった");
  await assertArrived(walk, path);
});

test("条件20: 2体に別のルートを同時に歩かせると、それぞれの最後のマスに着く", options, async () => {
  await resetWorld(rcon);
  const first = await join();
  const second = await join(`${NAME}B`);
  await stand(first, [0, 0, 0]);
  await stand(second, [-10, 0, 10]);
  const paths = [route([0, 0, 0], "e6 n4"), route([-10, 0, 10], "s5 w7")] as const;
  const walks = [start(first, paths[0]), start(second, paths[1])] as const;
  await Promise.all([assertArrived(walks[0], paths[0]), assertArrived(walks[1], paths[1], second.username)]);
});

type Ending = {
  name: string;
  fills?: Fill[];
  path: Route;
  /** 歩いている途中に行うこと */
  during?: (bot: Bot) => Promise<unknown>;
  ends: (outcome: Outcome) => void;
};
const returned = (pattern: RegExp) => (outcome: Outcome) => {
  if ("error" in outcome) throw outcome.error;
  assert.match(outcome.value, pattern);
};
const endings: Ending[] = [
  { name: "到着", path: route([0, 0, 0], "e5"), ends: returned(/^Arrived$/) },
  {
    name: "途中で止まる",
    fills: [[4, [0, 2], 0, "stone"]],
    path: route([0, 0, 0], "e6"),
    ends: returned(CAUSES.blocked),
  },
  {
    name: "引数のエラー",
    path: { ...route([0, 0, 0], "e5"), legs: [] },
    ends: (outcome) => assertError(outcome, /legs|steps/),
  },
  {
    name: "死亡",
    path: route([0, 0, 0], "e20"),
    during: async (bot) => {
      const dead = died(bot);
      await run(`kill ${NAME}`, /^Killed/);
      await dead;
    },
    ends: (outcome) => assertError(outcome, /死/),
  },
  {
    name: "切断",
    path: route([0, 0, 0], "e20"),
    during: async (bot) => {
      const closed = ended(bot);
      await run(`kick ${NAME}`, /^Kicked/);
      await closed;
    },
    ends: (outcome) => assertError(outcome, /切断/),
  },
];
for (const { name, fills = [], path, during, ends: check } of endings) {
  test(`条件21: ${name}で終わると、操作が解除され、イベントの処理が残らない`, options, async () => {
    const bot = await join();
    await build(bot, fills);
    const emitters = { bot, client: bot._client, world: bot.world } as unknown as Record<string, EventEmitter>;
    const count = () =>
      new Map(
        Object.entries(emitters).flatMap(([owner, emitter]) =>
          emitter.eventNames().map((event) => [`${owner}の${String(event)}`, emitter.listenerCount(event)] as const),
        ),
      );
    const before = count();
    const walk = start(bot, path);
    if (during) {
      await walkUntil(walk, ({ x }) => x > 2);
      await during(bot);
    }
    check(await walk.outcome);
    // 同じイベントを待つテストの処理が、外れるのを待つ。
    await sleep(100);
    assert.deepEqual(pressed(bot), []);
    // 切断すると、mineflayer自身の処理が減る。増えたものだけを、残っているとみなす。
    const left = [...count()].filter(([event, listeners]) => listeners > (before.get(event) ?? 0));
    assert.deepEqual(left, [], "イベントの処理が残っている");
  });
}

test("条件22: 出発のマスから1マス離れていると、歩き始めずに、理由が返る", options, async () => {
  const bot = await join();
  await build(bot, []);
  for (const from of [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 0, 1],
  ] as Cell[]) {
    const before = await position();
    const walk = start(bot, route(from, "e5"));
    const { reason, at } = await assertStopped(walk, "start", { cell: [0, 0, 0], says: [/find_?path/i] });
    assert.ok(mentions(reason, [from[0], from[2]]), `理由の文に、出発の列(${from[0]}, ${from[2]})がない: ${reason}`);
    assertSame(at, before, "動いた");
  }
});

test("条件23: 途中の耕地が土に替わっていても、止まらずに着く", options, async () => {
  const bot = await join();
  await build(bot, [[[1, 4], -1, 0, "farmland[moisture=7]"]]);
  await fill([[2, 3], -1, 0, "dirt"]);
  await synced(bot);
  await arrives(bot, route([0, 0, 0], "e-1 e3 e+1 e"));
});

test("条件24: stepsのyが閉じたフェンスゲートのマスなら、手前で止まる", options, async () => {
  const bot = await join();
  await build(bot, fenceWithSteps(CLOSED_GATE));
  const walk = start(bot, route([0, 0, 0], "e+1 e-1 e+1 e-1"));
  const { reason } = await assertStopped(walk, "door", { cell: [1, 1, 0], says: [/oak_fence_gate/] });
  assertMentions(reason, [2, 0, 0], "フェンスゲート");
  assert.ok(await isOpen([2, 0, 0], "oak_fence_gate", false), "フェンスゲートが開いた");
});
