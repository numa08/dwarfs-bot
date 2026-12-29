// packages/bot-tools/look-around/GOAL.mdの合格条件を確かめる。
// 先に pnpm server start を実行しておく。
import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { connectTestRcon, loadTestServer } from "@dwarfs-bot/test-server/connection";
import type { Rcon } from "@dwarfs-bot/test-server/rcon";
import { ARENA, resetPlayer, resetWorld, START } from "@dwarfs-bot/test-server/reset";
import mineflayer, { type Bot } from "mineflayer";
import { lookAround, MAP_LEGEND, type Surroundings } from "../src/look-around.ts";
import { lookAroundTool } from "../src/tool.ts";

const NAME = "LookTest";
/** 地形を変えてから、lookAroundの結果に反映されるまで待つ時間。 */
const MATCH_LIMIT_MS = 1_000;
/** RCONで行った準備が、サーバーに反映されるまで待つ時間。 */
const SETUP_LIMIT_MS = 10_000;
const options = { timeout: 40_000 };

/** 地図の端までのマス数。 */
const RADIUS = 8;
/** 地面のブロックの高さと、その上に立つボットの足元の高さ。 */
const GROUND = ARENA.ground;
const FEET = START.y;

const COLUMNS = "- W8 W7 W6 W5 W4 W3 W2 W1 0 E1 E2 E3 E4 E5 E6 E7 E8";
const ROWS = "N8 N7 N6 N5 N4 N3 N2 N1 0 S1 S2 S3 S4 S5 S6 S7 S8".split(" ");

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
  await resetPlayer(rcon, NAME);
});
afterEach(async () => {
  if (bot && !bot._client.ended) bot._client.socket.destroy();
  await waitFor(`${NAME}がlistからいなくならない`, async () => !(await rcon.send("list")).includes(NAME));
});

async function join(): Promise<Bot> {
  const server = loadTestServer();
  const joined = mineflayer.createBot({
    host: server.host,
    port: server.gamePort,
    username: NAME,
    auth: "offline",
    version: "26.1",
  });
  await new Promise<void>((resolve, reject) => {
    joined.once("spawn", resolve);
    joined.once("error", reject);
    joined.once("end", (reason) => reject(new Error(`参加できずに切断された: ${reason}`)));
  });
  await joined.waitForChunksToLoad();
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
  const reply = await rcon.send(command);
  assert.match(reply, expected, `準備の失敗: ${command}`);
}

/** xは東、zは南が正。ボットは初めx=0、z=0のマスにいるので、地図の位置と同じ数になる。 */
type Range = number | [from: number, to: number];
const ends = (range: Range): [number, number] => (typeof range === "number" ? [range, range] : range);

async function fill(x: Range, y: Range, z: Range, block: string): Promise<void> {
  const [x0, x1] = ends(x);
  const [y0, y1] = ends(y);
  const [z0, z1] = ends(z);
  await run(`fill ${x0} ${y0} ${z0} ${x1} ${y1} ${z1} minecraft:${block}`, /filled/);
}

type Cell = { height: string; block: string };
type Area = [x: Range, z: Range, height: string, block: string];

/** 期待する地図を、全体の地面と、違うものを置いた範囲から作る。後に書いた範囲が優先する。 */
function expectCells(areas: Area[], ground: [height: string, block: string] = [".", "grass_block"]): Cell[][] {
  const cells = ROWS.map(() => ROWS.map((): Cell => ({ height: ground[0], block: ground[1] })));
  for (const [x, z, height, block] of areas) {
    const [x0, x1] = ends(x);
    const [z0, z1] = ends(z);
    for (let row = z0; row <= z1; row++) {
      for (let column = x0; column <= x1; column++) setCell(cells, column, row, { height, block });
    }
  }
  setCell(cells, 0, 0, { height: "@", block: "@" });
  return cells;
}

function setCell(cells: Cell[][], x: number, z: number, cell: Cell): void {
  const row = cells[z + RADIUS];
  assert.ok(row && x + RADIUS in row, `テストの誤り: 地図の外を指定した: ${x}, ${z}`);
  row[x + RADIUS] = cell;
}

/** 見出しを確かめて外し、17×17の記号にする。 */
function parseMap(name: string, lines: string[]): string[][] {
  assert.equal(lines.length, ROWS.length + 1, `${name}の行数`);
  assert.equal(lines[0], COLUMNS, `${name}の列の見出し`);
  return lines.slice(1).map((line, i) => {
    const [label, ...symbols] = line.split(" ");
    assert.equal(label, ROWS[i], `${name}の行の見出し`);
    assert.equal(symbols.length, ROWS.length, `${name}の${label}の行のマスの数`);
    return symbols;
  });
}

/** blockの記号を、blocksで名前に直す。地図だけに使う記号は、そのまま残す。 */
function readCells({ height, block, blocks }: Surroundings): Cell[][] {
  const symbols = parseMap("block", block);
  return parseMap("height", height).map((row, z) =>
    row.map((value, x) => {
      const symbol = symbols[z]?.[x] ?? "";
      if (["@", "?", "_"].includes(symbol)) return { height: value, block: symbol };
      const name = blocks[symbol];
      assert.ok(name, `blocksに${symbol}がない`);
      return { height: value, block: name };
    }),
  );
}

/** 違うマスだけを並べる。全体を比べた結果は長く、どこが違うのか読めないため。 */
function differences(actual: Cell[][], expected: Cell[][]): string[] {
  return expected.flatMap((row, z) =>
    row.flatMap((want, x) => {
      const got = actual[z]?.[x];
      if (isDeepStrictEqual(got, want)) return [];
      const place = `x=${x - RADIUS} z=${z - RADIUS}`;
      return [`${place}: ${got?.height} ${got?.block}（期待は ${want.height} ${want.block}）`];
    }),
  );
}

/** 地形の変化が届いて、期待した地図になるまで待つ。 */
async function assertMap(expected: Cell[][]): Promise<Surroundings> {
  const deadline = Date.now() + MATCH_LIMIT_MS;
  while (true) {
    const result = lookAround(bot);
    const different = differences(readCells(result), expected);
    if (different.length === 0) return result;
    if (Date.now() > deadline) assert.fail(`1秒待っても、地図が期待と違う:\n${different.join("\n")}`);
    await sleep(20);
  }
}

test("条件1: 平地では、見出しとボットのほかは、すべて同じ記号になる", options, async () => {
  await assertMap(expectCells([]));
  const flat = (symbol: string) => [
    COLUMNS,
    ...ROWS.map((label) => {
      const row = ROWS.map(() => symbol);
      if (label === "0") row[RADIUS] = "@";
      return [label, ...row].join(" ");
    }),
  ];
  assert.deepEqual(lookAround(bot), {
    inLiquid: null,
    height: flat("."),
    block: flat("G"),
    blocks: { G: "grass_block" },
  });
});

test("条件2: 置いた向きと距離のマスに出る。8方向の間にあるマスにも出る", options, async () => {
  await fill(0, FEET, -5, "stone");
  await fill(3, [FEET, FEET + 1], 0, "dirt");
  await fill(0, [FEET, FEET + 2], 8, "sandstone");
  await fill(-7, [FEET, FEET + 3], 0, "oak_planks");
  await fill(3, [FEET, FEET + 4], -7, "bricks");
  await fill(-2, [FEET, FEET + 5], 5, "glass");
  await assertMap(
    expectCells([
      [0, -5, "1", "stone"],
      [3, 0, "2", "dirt"],
      [0, 8, "3", "sandstone"],
      [-7, 0, "4", "oak_planks"],
      [3, -7, "5", "bricks"],
      [-2, 5, "6", "glass"],
    ]),
  );
});

test("条件3と15: 高い所は1〜9と#になり、上の面のブロックが出る。#では足元の高さのブロックが出る", options, async () => {
  await fill(2, FEET, -4, "stone");
  for (const [x, blocks] of [
    [4, 2],
    [6, 9],
  ] as const) {
    await fill(x, [FEET, FEET + blocks - 2], -4, "dirt");
    await fill(x, FEET + blocks - 1, -4, "stone");
  }
  await fill(8, FEET, -4, "stone");
  await fill(8, [FEET + 1, FEET + 9], -4, "dirt");
  await assertMap(
    expectCells([
      [2, -4, "1", "stone"],
      [4, -4, "2", "stone"],
      [6, -4, "9", "stone"],
      [8, -4, "#", "stone"],
    ]),
  );
});

test("条件3: 低い所はa〜iとvになる。底がないマスの種類は_になる", options, async () => {
  const feet = FEET + 10;
  await fill([-RADIUS, RADIUS], feet - 1, [-RADIUS, RADIUS], "stone");
  await resetPlayer(rcon, NAME, { ...START, y: feet });
  for (const [x, depth] of [
    [2, 1],
    [4, 2],
    [6, 9],
  ] as const) {
    await fill(x, feet - 1, 3, "air");
    await fill(x, feet - depth - 1, 3, "dirt");
  }
  await fill([7, 8], feet - 1, 3, "air");
  const bottom = GROUND - 3;
  await fill(8, [bottom, GROUND], 3, "air");
  try {
    await assertMap(
      expectCells(
        [
          [2, 3, "a", "dirt"],
          [4, 3, "b", "dirt"],
          [6, 3, "i", "dirt"],
          [7, 3, "v", "grass_block"],
          [8, 3, "v", "_"],
        ],
        [".", "stone"],
      ),
    );
  } finally {
    // resetWorldは、いちばん下の岩盤を戻さない。
    await fill(8, bottom, 3, "bedrock");
  }
});

test("条件4: 1ブロックに満たない段差、フェンス、ドア、頭の高さのブロックの高さ", options, async () => {
  await fill(-6, FEET, -3, "stone_slab");
  await fill(-4, FEET, -3, "stone");
  await fill(-4, FEET + 1, -3, "stone_slab");
  await fill(-2, FEET, -3, "oak_fence");
  for (const [x, open] of [
    [2, false],
    [4, true],
  ] as const) {
    await fill(x, FEET, -3, `oak_door[half=lower,open=${open}]`);
    await fill(x, FEET + 1, -3, `oak_door[half=upper,open=${open}]`);
  }
  await fill(6, FEET + 1, -3, "stone");
  await fill(-6, FEET, 3, "white_carpet");
  await fill(-4, GROUND, 3, "farmland[moisture=7]");
  await assertMap(
    expectCells([
      [-6, -3, "1", "stone_slab"],
      // 1.5ブロックは、ジャンプしても上れない。
      [-4, -3, "2", "stone_slab"],
      [-2, -3, "2", "oak_fence"],
      [2, -3, "2", "oak_door"],
      [4, -3, "2", "oak_door"],
      [6, -3, "2", "stone"],
      [-6, 3, ".", "white_carpet"],
      [-4, 3, ".", "farmland"],
    ]),
  );
});

test("条件5: 木の葉の下は地面として扱われ、幹は葉を含めた高さになる", options, async () => {
  await fill([3, 5], FEET + 3, [3, 5], "oak_leaves[persistent=true]");
  await fill(4, [FEET, FEET + 2], 4, "oak_log");
  await assertMap(expectCells([[4, 4, "4", "oak_leaves"]]));
});

test("条件6と15: 水は~、溶岩は!になり、低い所にある水も~になる", options, async () => {
  await fill([-6, -4], GROUND, [-2, 2], "water");
  await fill([4, 6], GROUND, [-2, 2], "lava");
  await fill([-1, 1], [GROUND - 1, GROUND], [5, 6], "air");
  await fill([-1, 1], GROUND - 2, [5, 6], "water");
  await assertMap(
    expectCells([
      [[-6, -4], [-2, 2], "~", "water"],
      [[4, 6], [-2, 2], "!", "lava"],
      [[-1, 1], [5, 6], "~", "water"],
    ]),
  );
});

test("条件7: 壁の向こう側にある水も出る", options, async () => {
  await fill(3, [FEET, FEET + 2], [-RADIUS, RADIUS], "stone");
  await fill(5, GROUND, [-1, 1], "water");
  await assertMap(
    expectCells([
      [3, [-RADIUS, RADIUS], "3", "stone"],
      [5, [-1, 1], "~", "water"],
    ]),
  );
});

test("条件8: 平地で跳んでいる間も、立っているときと同じ結果になる", options, async () => {
  await fill(3, [FEET, FEET + 1], 2, "stone");
  const standing = await assertMap(expectCells([[3, 2, "2", "stone"]]));

  let highest: number = FEET;
  bot.setControlState("jump", true);
  for (let i = 0; i < 40; i++) {
    await sleep(50);
    highest = Math.max(highest, bot.entity.position.y);
    assert.deepEqual(lookAround(bot), standing, `足の高さが${bot.entity.position.y}のとき`);
  }
  bot.clearControlStates();
  assert.ok(highest > FEET + 1, `跳んでいない: ${highest}`);
});

test("条件9: 水の中と水の上では、水面を足元の高さとして扱い、浮き沈みで結果が変わらない", options, async () => {
  await fill([-3, 3], [GROUND - 1, GROUND], [-3, 3], "water");
  await waitFor("ボットが水に入らない", () => bot.entity.position.y < FEET - 0.5);
  const floating = await assertMap(expectCells([[[-3, 3], [-3, 3], "~", "water"]]));
  assert.equal(floating.inLiquid, "water");

  const heights: number[] = [];
  bot.setControlState("jump", true);
  for (let i = 0; i < 40; i++) {
    await sleep(50);
    heights.push(bot.entity.position.y);
    assert.deepEqual(lookAround(bot), floating, `足の高さが${bot.entity.position.y}のとき`);
  }
  bot.clearControlStates();
  assert.ok(Math.max(...heights) - Math.min(...heights) > 0.1, "浮き沈みしていない");

  // 水面より上から落ちている間も、同じ結果になる。
  await run(`tp ${NAME} ${START.x} ${FEET + 4} ${START.z}`, /^Teleported/);
  await waitFor("ボットが水の上に移らない", () => bot.entity.position.y > FEET + 1);
  let above = 0;
  while (bot.entity.position.y > FEET) {
    assert.deepEqual(lookAround(bot), floating, `足の高さが${bot.entity.position.y}のとき`);
    above++;
    await sleep(20);
  }
  assert.ok(above >= 3, `空中で読んだ回数が足りない: ${above}`);
});

test("条件10: 歩いている途中に呼ぶと、その時点でボットがいるマスが中央になる", options, async () => {
  const pillar = { x: 9, z: 3 };
  await fill(pillar.x, [FEET, FEET + 1], pillar.z, "stone");
  await waitFor("柱が届かない", () => bot.blockAt(bot.entity.position.offset(9, 1, 3))?.name === "stone");

  await bot.look(-Math.PI / 2, 0, true); // 東
  bot.setControlState("forward", true);
  const visited = new Set<number>();
  while (visited.size < 5) {
    const x = Math.floor(bot.entity.position.x);
    const z = Math.floor(bot.entity.position.z);
    const cells = readCells(lookAround(bot));
    const inside = pillar.x - x <= RADIUS;
    const expected = expectCells(inside ? [[pillar.x - x, pillar.z - z, "2", "stone"]] : []);
    assert.deepEqual(differences(cells, expected), [], `ボットがx=${x}のとき`);
    visited.add(x);
    await sleep(30);
  }
  bot.clearControlStates();
  const reply = await rcon.send(`data get entity ${NAME} Pos[0]`);
  assert.ok(Number.parseFloat(reply.split("data: ")[1] ?? "") >= 3, `サーバーの側で歩いていない: ${reply}`);
});

test("条件11: 続けて2回呼ぶと同じ文字列になり、置いたブロックは1秒以内に反映される", options, async () => {
  await fill(-3, GROUND, 4, "water");
  await fill(5, FEET, -2, "stone");
  const before: Area[] = [
    [-3, 4, "~", "water"],
    [5, -2, "1", "stone"],
  ];
  await assertMap(expectCells(before));
  assert.equal(JSON.stringify(lookAround(bot)), JSON.stringify(lookAround(bot)));

  await fill(1, [FEET, FEET + 1], 0, "stone");
  await assertMap(expectCells([...before, [1, 0, "2", "stone"]]));
});

test("条件12: 受け取っていない地形のマスは?になる", options, async () => {
  await assertMap(expectCells([]));
  // 受け取っていない状態を、ボットの側から消して作る。xもzも負のマスだけが、このチャンクに入る。
  bot.world.unloadColumn(-1, -1);
  const missing: Range = [-RADIUS, -1];
  assert.deepEqual(differences(readCells(lookAround(bot)), expectCells([[missing, missing, "?", "?"]])), []);
});

test("条件13: kickで切断されたボットではエラーになる", options, async () => {
  const ended = new Promise<void>((resolve) => bot.once("end", () => resolve()));
  await run(`kick ${NAME}`, /^Kicked/);
  await ended;

  let error: unknown;
  try {
    lookAround(bot);
  } catch (err) {
    error = err;
  }
  assert.ok(error instanceof Error, "切断されたボットで、エラーにならなかった");
  const { message } = error;
  assert.match(message, /切断/, `切断されていることが書かれていない: ${message}`);
  assert.match(message, /join/, `joinし直すことが書かれていない: ${message}`);
  const { host, gamePort } = loadTestServer();
  assert.ok(!message.includes(host) && !message.includes(String(gamePort)), `接続先が書かれている: ${message}`);
});

test("条件14: MAP_LEGENDに記号の説明があり、ツールの説明文に入っている", () => {
  const symbols = ["@", ".", "1", "9", "a", "i", "v", "#", "~", "!", "?", "_", "+"];
  const missing = [...symbols, "N8", "S8", "W8", "E8", "北", "blocks", "1段"].filter((s) => !MAP_LEGEND.includes(s));
  assert.deepEqual(missing, [], "MAP_LEGENDに書かれていない");
  assert.ok(lookAroundTool.description.includes(MAP_LEGEND));
});

test("条件16: 種類の記号は、名前の順に、名前の文字から重ならないように割り当てられる", options, async () => {
  const place = async (names: string[]) => {
    for (const [i, name] of names.entries()) await fill(i - 3, GROUND, -4, name);
    const { blocks } = await assertMap(expectCells(names.map((name, i): Area => [i - 3, -4, ".", name])));
    return blocks;
  };
  assert.deepEqual(await place(["stone", "spruce_planks", "smooth_stone", "sandstone", "sand"]), {
    G: "grass_block",
    S: "sand",
    A: "sandstone",
    M: "smooth_stone",
    P: "spruce_planks",
    T: "stone",
  });
  // tntの文字は、stoneのTとnetherrackのNで使い切られているので、AからZの最初の空きになる。
  assert.deepEqual(await place(["tnt", "stone", "sand", "netherrack", "grass_block"]), {
    G: "grass_block",
    N: "netherrack",
    S: "sand",
    T: "stone",
    A: "tnt",
  });
});

test("条件16: 27種類目からは、まとめて+になる", options, async () => {
  const colors =
    "black blue brown cyan gray green light_blue light_gray lime magenta orange pink purple red white yellow";
  const names = colors.split(" ").flatMap((color) => [`${color}_concrete`, `${color}_wool`]);
  const areas = names.map((name, i): Area => [(i % 16) - 8, i < 16 ? -5 : 5, ".", name]);
  for (const [x, z, , name] of areas) await fill(x, GROUND, z, name);

  const sorted = [...names, "grass_block"].sort();
  const shown = new Set(sorted.slice(0, 26));
  const { blocks } = await assertMap(
    expectCells(areas.map(([x, z, height, name]): Area => [x, z, height, shown.has(name) ? name : "other"])),
  );
  assert.equal(blocks["+"], "other");
  assert.deepEqual(Object.values(blocks).sort(), [...shown, "other"].sort());
});
