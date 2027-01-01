// packages/bot-tools/find-entities/GOAL.mdの合格条件を確かめる。先に pnpm server start を実行しておく。
// テスト名の「条件N」は、合格条件の番号を表す。
import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { connectTestRcon, loadTestServer } from "@dwarfs-bot/test-server/connection";
import type { Rcon } from "@dwarfs-bot/test-server/rcon";
import { ARENA, resetPlayer, resetWorld, START } from "@dwarfs-bot/test-server/reset";
import mineflayer, { type Bot } from "mineflayer";
import { type Direction, type FoundEntity, findEntities } from "../src/tool.ts";

const NAME = "FindEntTest";
const OTHER = "FindEntOther";
/** RCONで何かを変えてから、結果に反映されるまで待つ時間。 */
const MATCH_LIMIT_MS = 1_000;
/** エンティティが消えるまでと、参加や復活のあとにエンティティが届くまで待つ時間。 */
const SLOW_LIMIT_MS = 5_000;
/** テストの準備が終わるまで待つ時間。 */
const SETUP_LIMIT_MS = 10_000;
/** 参加した直後のkillでは、ボットが死亡しないことがある。 */
const AFTER_JOIN_MS = 1_000;
const options = { timeout: 60_000 };

/** 地面に立つボットの足元の高さ。 */
const FEET = START.y;

/** マスの座標。xは東、zは南が正。ボットは初めx=0、z=0のマスにいる。 */
type Cell = [x: number, y: number, z: number];
type Options = { maxDistance?: number; maxCount?: number };
/** sinceは待ち時間の起点。reviveは、復活がボットに届くまでの間、死亡中のエラーを許す。 */
type Wait = { since?: number; limitMs?: number; revive?: boolean };

let rcon: Rcon;
let bot: Bot;
let bots: Bot[] = [];
let summoned = 0;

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
afterEach(async () => {
  for (const joined of bots) await leave(joined);
});

async function join(
  username = NAME,
  extra: { respawn?: boolean } = {},
  at: { x: number; y: number; z: number } = START,
): Promise<Bot> {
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
  await resetPlayer(rcon, username, at);
  // サーバーは、地形を送っていないチャンクのエンティティを送らないので、テストに使う範囲の地形を受け取るまで待つ。
  await waitFor("地形を受け取れない", () => {
    for (let x = ARENA.min >> 4; x <= ARENA.max >> 4; x++) {
      for (let z = ARENA.min >> 4; z <= ARENA.max >> 4; z++) if (!joined.world.getColumn(x, z)) return false;
    }
    return true;
  });
  return joined;
}

async function leave(leaving: Bot): Promise<void> {
  bots = bots.filter((joined) => joined !== leaving);
  if (!leaving._client.ended) leaving._client.socket.destroy();
  const { username } = leaving;
  await waitFor(`${username}がlistからいなくならない`, async () => !(await rcon.send("list")).includes(username));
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

/** エンティティを指定した位置に置き、RCONでそれだけを指すセレクターを返す。 */
async function summonAt(type: string, at: Cell, nbt: string): Promise<string> {
  const tag = `find_entities_${++summoned}`;
  await run(`summon minecraft:${type} ${at.join(" ")} {Tags:["${tag}"],${nbt}}`, /^Summoned new/);
  return `@e[tag=${tag},limit=1]`;
}

const center = ([x, y, z]: Cell): Cell => [x + 0.5, y, z + 0.5];
const summonMob = (type: string, cell: Cell, nbt = "") => summonAt(type, center(cell), `NoAI:1b,${nbt}`);
const summonItem = (item: string, cell: Cell, count = 1) =>
  summonAt("item", center(cell), `Item:{id:"minecraft:${item}",count:${count}},PickupDelay:32767s`);

/** 牛を順に置き、同じ順序でセレクターを返す。 */
async function summonCows(cells: Cell[]): Promise<string[]> {
  const cows: string[] = [];
  for (const cell of cells) cows.push(await summonMob("cow", cell));
  return cows;
}

async function data(target: string, key: string): Promise<string> {
  const reply = await rcon.send(`data get entity ${target} ${key}`);
  const value = /entity data: (.*)$/s.exec(reply)?.[1];
  assert.ok(value !== undefined, `RCONで${target}の${key}を読めなかった: ${reply}`);
  return value;
}

const numbers = async (target: string, key: string) =>
  ((await data(target, key)).match(/-?\d+(\.\d+)?(E-?\d+)?/g) ?? []).map(Number);

/** RCONで読んだ位置から求めた、プレイヤーかエンティティのマス。 */
async function cellOf(target: string): Promise<Cell> {
  const [x, y, z] = await numbers(target, "Pos");
  assert.ok(x !== undefined && y !== undefined && z !== undefined, "RCONの位置を読み取れなかった");
  return [Math.floor(x), Math.floor(y), Math.floor(z)];
}

const tp = (target: string, [x, y, z]: Cell, rotation = "") =>
  run(`tp ${target} ${x} ${y} ${z} ${rotation}`.trim(), /^Teleported/);

/** ボットをRCONのtpで移し、ボットに届くまで待つ。 */
async function teleportBot(at: Cell, rotation = ""): Promise<void> {
  await tp(NAME, at, rotation);
  await waitFor("tpした位置がボットに届かない", () => isNear(bot.entity.position, at));
}

const isNear = (p: { x: number; y: number; z: number }, [x, y, z]: Cell) =>
  Math.hypot(p.x - x, p.y - y, p.z - z) < 0.01;

const DIRECTIONS: Direction[] = ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"];

/** 仕様の「距離と方向」と「順序と件数」の決まりで、返るはずの結果を作る。 */
function expectedFrom([bx, by, bz]: Cell, name: string, cells: Cell[]): FoundEntity[] {
  return cells
    .map(([x, y, z]) => {
      const [dx, dy, dz] = [x - bx, y - by, z - bz];
      const turn = Math.round(Math.atan2(dx, -dz) / (Math.PI / 4));
      const direction = dx === 0 && dz === 0 ? null : (DIRECTIONS[(turn + 8) % 8] as Direction);
      const square = dx * dx + dy * dy + dz * dz;
      return { square, entity: { name, x, y, z, distance: Math.round(Math.sqrt(square) * 10) / 10, direction } };
    })
    .sort(
      (a, b) => a.square - b.square || a.entity.x - b.entity.x || a.entity.y - b.entity.y || a.entity.z - b.entity.z,
    )
    .map(({ entity }) => entity);
}

/** 期待した結果になるまで待つ。省略すると、最長1秒待つ。 */
async function assertResult(
  name: string,
  limits: Options | undefined,
  expected: FoundEntity[],
  { since = Date.now(), limitMs = MATCH_LIMIT_MS, revive = false }: Wait = {},
): Promise<void> {
  for (;;) {
    const late = Date.now() - since > limitMs;
    let result: FoundEntity[] | undefined;
    try {
      result = findEntities(bot, name, limits);
    } catch (err) {
      if (late || !revive || !(err instanceof Error) || !err.message.includes("死亡")) throw err;
    }
    if (result && isDeepStrictEqual(result, expected)) return;
    if (late) {
      assert.deepEqual(result, expected, `${name} ${JSON.stringify(limits)}の結果が、${limitMs}ミリ秒待っても違う`);
    }
    await sleep(20);
  }
}

/** 指定したエンティティだけが、RCONで読んだ位置から求めたとおりに返ることを確かめる。 */
async function assertFound(
  name: string,
  limits: Options | undefined,
  targets: string[],
  wait: Wait = {},
): Promise<void> {
  const since = wait.since ?? Date.now();
  const cells: Cell[] = [];
  for (const target of targets) cells.push(await cellOf(target));
  await assertResult(name, limits, expectedFrom(await cellOf(NAME), name, cells), { ...wait, since });
}

/** 待たずに1回だけ呼び、何も返らないことを確かめる。別のエンティティが返ることを確かめてから使う。 */
function assertNone(...names: string[]): void {
  for (const name of names) assert.deepEqual(findEntities(bot, name), [], `名前: "${name}"`);
}

/** findEntitiesが投げたエラーの文を返す。 */
function errorOf(name: string, limits?: Options): string {
  let error: unknown;
  try {
    findEntities(bot, name, limits);
  } catch (err) {
    error = err;
  }
  assert.ok(error instanceof Error, `${JSON.stringify(limits)}で、エラーにならなかった`);
  assert.match(error.message, /[ぁ-ん]/, `日本語のエラーではない: ${error.message}`);
  return error.message;
}

test("条件1: 牛3頭と豚1頭が、それぞれの名前だけで、マス、距離、方向とともに近い順に返る", options, async () => {
  const cows = await summonCows([
    [-8, FEET + 1, 9],
    [3, FEET, 4],
    [0, FEET, -7],
  ]);
  const pig = await summonMob("pig", [-5, FEET, 2]);
  await assertResult("cow", undefined, [
    { name: "cow", x: 3, y: FEET, z: 4, distance: 5, direction: "southeast" },
    { name: "cow", x: 0, y: FEET, z: -7, distance: 7, direction: "north" },
    { name: "cow", x: -8, y: FEET + 1, z: 9, distance: 12.1, direction: "southwest" },
  ]);
  await assertResult("pig", undefined, [{ name: "pig", x: -5, y: FEET, z: 2, distance: 5.4, direction: "west" }]);
  await assertFound("cow", undefined, cows);
  await assertFound("pig", undefined, [pig]);
});

test("条件2: 8方向と、方向の境目の近くにいる牛の方向が返る", options, async () => {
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
  ];
  const cows = await summonCows(cases.map(([x, z]): Cell => [x, FEET, z]));
  await assertFound("cow", { maxCount: 100 }, cows);
  const found = findEntities(bot, "cow", { maxCount: 100 });
  for (const [x, z, direction] of cases) {
    assert.equal(found.find((cow) => cow.x === x && cow.z === z)?.direction, direction, `x=${x} z=${z}`);
  }
});

test("条件2: 真上とボットと同じマスでは、方向がnullになる", options, async () => {
  await summonMob("cow", [0, FEET + 6, 0]);
  await summonMob("pig", [0, FEET, 0]);
  await assertResult("cow", undefined, [{ name: "cow", x: 0, y: FEET + 6, z: 0, distance: 6, direction: null }]);
  await assertResult("pig", undefined, [{ name: "pig", x: 0, y: FEET, z: 0, distance: 0, direction: null }]);
});

test("条件3: 負で小数を含む位置でも決まりどおりになり、同じマスの中で動いても変わらない", options, async () => {
  const cow = await summonMob("cow", [5, FEET, 5]);
  // ボットのマスは x=-4、z=-9、牛のマスは x=-9、z=-6。
  const expected: FoundEntity[] = [{ name: "cow", x: -9, y: FEET, z: -6, distance: 5.8, direction: "southwest" }];
  const moveCow = async (at: Cell) => {
    await tp(cow, at);
    // 動く前と結果が同じになるので、届いたことを確かめてから調べる。
    await waitFor("tpした牛の位置がボットに届かない", () =>
      Object.values(bot.entities).some((entity) => isNear(entity.position, at)),
    );
  };
  const check = async () => {
    assert.deepEqual(await cellOf(NAME), [-4, FEET, -9], "準備の失敗: ボットのマスが違う");
    assert.deepEqual(await cellOf(cow), [-9, FEET, -6], "準備の失敗: 牛のマスが違う");
    await assertResult("cow", undefined, expected);
  };
  await teleportBot([-3.3, FEET, -8.3]);
  await moveCow([-8.2, FEET, -5.2]);
  await check();
  for (const [x, z] of [
    [-3.8, -8.8],
    [-3.2, -8.7],
  ] as const) {
    await teleportBot([x, FEET, z]);
    await check();
  }
  for (const at of [
    [-8.8, FEET, -5.8],
    [-8.3, FEET + 0.7, -5.7],
  ] as Cell[]) {
    await moveCow(at);
    await check();
  }
});

test("条件4: 落ちているアイテムは、アイテム名で、まとまりにつき1件返る", options, async () => {
  const errors: unknown[] = [];
  // アイテムの情報が届く前に呼んでも、エラーにならないことを確かめる。
  bot.on("entitySpawn", () => {
    try {
      findEntities(bot, "diamond");
    } catch (err) {
      errors.push(err);
    }
  });
  const emerald = await summonItem("emerald", [4, FEET, 1]);
  const diamonds = [await summonItem("diamond", [5, FEET, 0], 5), await summonItem("diamond", [-4, FEET, -6])];
  await assertFound("emerald", undefined, [emerald]);
  await assertFound("diamond", undefined, diamonds);
  assert.match(await data(diamonds[0] as string, "Item"), /count: 5/, "準備の失敗: 5個のまとまりではない");
  assertNone("item");
  assert.deepEqual(errors, [], "エンティティが届いた瞬間に呼ぶと、エラーになる");
});

test("条件5: 別のボットはプレイヤー名だけで返り、ボット自身は返らない", options, async () => {
  await join(OTHER, {}, { x: 6.5, y: FEET, z: -3.5 });
  await assertFound(OTHER, undefined, [OTHER], { limitMs: SLOW_LIMIT_MS });
  assertNone(OTHER.toLowerCase(), OTHER.toUpperCase(), "player", NAME);
});

test("条件6: 防具立てとボートが、種類の名前で返る", options, async () => {
  const stand = await summonAt("armor_stand", center([3, FEET, -2]), "");
  const boat = await summonAt("oak_boat", center([-4, FEET, 5]), "");
  await assertFound("armor_stand", undefined, [stand]);
  await assertFound("oak_boat", undefined, [boat]);
});

test("条件7: 着火したTNTと落ちているTNTは、どちらもtntで返る", options, async () => {
  const primed = await summonAt("tnt", center([6, FEET, 0]), "fuse:32767s");
  const dropped = await summonItem("tnt", [-3, FEET, 4]);
  await assertFound("tnt", undefined, [primed, dropped]);
});

test("条件8: 名前を付けた牛は、cowで返り、付けた名前では返らない", options, async () => {
  const cows = [
    await summonMob("cow", [4, FEET, 0], 'CustomName:"Hanako",CustomNameVisible:1b'),
    await summonMob("cow", [0, FEET, 6], 'CustomName:"pig",CustomNameVisible:1b'),
  ];
  assert.match(await data(cows[0] as string, "CustomName"), /Hanako/, "準備の失敗: 名前が付いていない");
  await assertFound("cow", undefined, cows);
  assertNone("Hanako", "pig");
});

test("条件9: maxDistanceの範囲に、ちょうどの距離の牛が入り、少し遠い牛は入らない", options, async () => {
  const [south, north] = (await summonCows([
    [0, FEET, 32],
    [1, FEET, -32],
  ])) as [string, string];
  await assertFound("cow", { maxDistance: 33 }, [south, north]);
  await assertFound("cow", undefined, [south]);
});

test("条件9: 東へ64の位置の牛が、maxDistanceに64を渡すと返る", options, async () => {
  await teleportBot([-40.5, FEET, 0.5]);
  const cow = await summonMob("cow", [23, FEET, 0]);
  assert.deepEqual(await cellOf(NAME), [-41, FEET, 0], "準備の失敗: ボットのマスが違う");
  await assertResult("cow", { maxDistance: 64 }, [
    { name: "cow", x: 23, y: FEET, z: 0, distance: 64, direction: "east" },
  ]);
  await assertFound("cow", { maxDistance: 64 }, [cow]);
  assert.deepEqual(findEntities(bot, "cow", { maxDistance: 63.9 }), []);
});

test("条件10: maxCountを省略すると近い10件、渡すとその件数まで返る", options, async () => {
  // 遠いほうから置く。
  const cows = await summonCows(Array.from({ length: 12 }, (_, i): Cell => [i % 2 ? 14 - i : i - 14, FEET, 3]));
  const near = cows.toReversed();
  await assertFound("cow", { maxCount: 100 }, near);
  await assertFound("cow", undefined, near.slice(0, 10));
  await assertFound("cow", { maxCount: 3 }, near.slice(0, 3));
});

test("条件11: 同じ距離の牛は、x、y、zの順に比べて小さいほうから返る", options, async () => {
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
  const cows = (await summonCows(cells.toReversed())).toReversed();
  await assertFound("cow", { maxCount: 100 }, cows);
  const order = findEntities(bot, "cow", { maxCount: 100 }).map(({ x, y, z }) => [x, y, z]);
  assert.deepEqual(order, cells);
  for (const maxCount of [1, 4, 8]) await assertFound("cow", { maxCount }, cows.slice(0, maxCount));
});

test("条件11: 丸めると同じ距離になる牛は、丸める前の距離が近いほうから返る", options, async () => {
  await summonCows([
    [-20, FEET, 1],
    [0, FEET, 20],
  ]);
  await assertResult("cow", undefined, [
    { name: "cow", x: 0, y: FEET, z: 20, distance: 20, direction: "south" },
    { name: "cow", x: -20, y: FEET, z: 1, distance: 20, direction: "west" },
  ]);
});

test("条件11: 同じマスに2頭いると、同じ内容の2件が返る", options, async () => {
  await summonAt("cow", [4.3, FEET, 2.3], "NoAI:1b");
  await summonAt("cow", [4.7, FEET, 2.6], "NoAI:1b");
  const cow: FoundEntity = { name: "cow", x: 4, y: FEET, z: 2, distance: 4.5, direction: "southeast" };
  await assertResult("cow", undefined, [cow, cow]);
});

test("条件12: 石で完全に囲んだ牛と、透明の効果をかけた別のボットも返る", options, async () => {
  await run(`fill 4 ${FEET} -1 6 ${FEET + 3} 1 minecraft:stone hollow`, /filled/);
  const cow = await summonMob("cow", [5, FEET + 1, 0]);
  await assertFound("cow", undefined, [cow]);

  await join(OTHER, {}, { x: -5.5, y: FEET, z: 3.5 });
  await run(`effect give ${OTHER} minecraft:invisibility infinite`, /^Applied effect/);
  // 透明になったことがボットに届くまで待つ。届く前だけ返る実装を、合格にしないためである。
  await sleep(MATCH_LIMIT_MS);
  assert.match(await data(OTHER, "active_effects"), /invisibility/, "準備の失敗: 透明になっていない");
  await assertFound(OTHER, undefined, [OTHER], { limitMs: SLOW_LIMIT_MS });
});

test("条件13: 一致するエンティティがない名前では、近くに牛がいても空の配列が返る", options, async () => {
  const cow = await summonMob("cow", [3, FEET, 0]);
  await assertFound("cow", undefined, [cow]);
  assertNone("pig", "no_such_mob", "constructor", "co", "Cow", "minecraft:cow", "");
});

test(
  "条件14: 動いた牛と別のボットは1秒以内に新しいマスで返り、いなくなると5秒以内に返らなくなる",
  options,
  async () => {
    const other = await join(OTHER, {}, { x: -5.5, y: FEET, z: 3.5 });
    const [moving, staying] = (await summonCows([
      [4, FEET, 0],
      [0, FEET, 9],
    ])) as [string, string];
    await assertFound("cow", undefined, [moving, staying]);
    await assertFound(OTHER, undefined, [OTHER], { limitMs: SLOW_LIMIT_MS });

    await tp(moving, center([-7, FEET, -6]));
    await assertFound("cow", undefined, [moving, staying], { since: Date.now() });
    await tp(OTHER, center([8, FEET, -2]));
    await assertFound(OTHER, undefined, [OTHER], { since: Date.now() });
    assert.deepEqual(await cellOf(moving), [-7, FEET, -6], "準備の失敗: 牛が動いていない");
    assert.deepEqual(await cellOf(OTHER), [8, FEET, -2], "準備の失敗: 別のボットが動いていない");

    await run(`kill ${moving}`, /^Killed/);
    await assertFound("cow", undefined, [staying], { since: Date.now(), limitMs: SLOW_LIMIT_MS });
    await leave(other);
    await assertResult(OTHER, undefined, [], { limitMs: SLOW_LIMIT_MS });
    await assertFound("cow", undefined, [staying]);
  },
);

test("条件15: 続けて2回呼ぶと、JSONの文字列が完全に一致する", options, async () => {
  const cows = await summonCows([
    [4, FEET, 3],
    [-4, FEET, 3],
    [0, FEET, -8],
  ]);
  await assertFound("cow", undefined, cows);
  assert.equal(JSON.stringify(findEntities(bot, "cow")), JSON.stringify(findEntities(bot, "cow")));
});

test("条件16: maxDistanceとmaxCountが範囲の外なら、使える範囲を書いたエラーになる", options, async () => {
  const cow = await summonMob("cow", [1, FEET, 0]);
  for (const maxDistance of [0, 64.1, Number.NaN]) {
    assert.match(errorOf("cow", { maxDistance }), /(?<![\d.])1\D+64(?![\d.])/, `maxDistance: ${maxDistance}`);
  }
  for (const maxCount of [0, 101, 1.5]) {
    assert.match(errorOf("cow", { maxCount }), /(?<![\d.])1\D+100(?![\d.])/, `maxCount: ${maxCount}`);
  }
  for (const limits of [{ maxDistance: 1 }, { maxDistance: 64 }, { maxCount: 1 }, { maxCount: 100 }]) {
    await assertFound("cow", limits, [cow]);
  }
});

test("条件17: 死亡中はエラーになり、復活すると、近くの牛が5秒以内に返る", options, async () => {
  await leave(bot);
  bot = await join(NAME, { respawn: false });
  await sleep(AFTER_JOIN_MS);
  const cow = await summonMob("cow", [4, FEET, 3]);
  await assertFound("cow", undefined, [cow]);

  const died = new Promise<void>((resolve) => bot.once("death", () => resolve()));
  await run(`kill ${NAME}`, /^Killed/);
  await died;
  const assertDeadError = async () => {
    assert.deepEqual(await numbers(NAME, "Health"), [0], "準備の失敗: 死亡していない");
    const message = errorOf("cow");
    assert.match(message, /死亡/, `死亡していることが書かれていない: ${message}`);
    assert.match(message, /復活/, `復活してから呼び直すことが書かれていない: ${message}`);
  };
  await assertDeadError();
  // 死亡して約1秒たつと、周りのエンティティがボットから消える。そのあともエラーになることを確かめる。
  await sleep(2_000);
  await assertDeadError();

  const since = Date.now();
  bot.respawn();
  await waitFor("ボットが復活しない", async () => (await numbers(NAME, "Health"))[0] === 20);
  await assertFound("cow", undefined, [cow], { since, limitMs: SLOW_LIMIT_MS, revive: true });
});

test("条件18: kickで切断されたボットではエラーになる", options, async () => {
  const cow = await summonMob("cow", [3, FEET, 0]);
  await assertFound("cow", undefined, [cow]);
  const ended = new Promise<void>((resolve) => bot.once("end", () => resolve()));
  await run(`kick ${NAME}`, /^Kicked/);
  await ended;

  const message = errorOf("cow");
  assert.match(message, /切断/, `切断されていることが書かれていない: ${message}`);
  assert.match(message, /join/, `joinし直すことが書かれていない: ${message}`);
  const { host, gamePort } = loadTestServer();
  assert.ok(!message.includes(host) && !message.includes(String(gamePort)), `接続先が書かれている: ${message}`);
});

test("条件19: 呼ぶ前後で、ボットの位置と向きが変わらない", options, async () => {
  const cow = await summonMob("cow", [-6, FEET, -4]);
  await teleportBot([2.3, FEET, 3.7], "30 10");
  await sleep(500);
  const read = async () => ({ position: await numbers(NAME, "Pos"), rotation: await numbers(NAME, "Rotation") });
  const before = await read();
  await assertFound("cow", undefined, [cow]);
  // 動いていれば、サーバーに届くだけの時間を待つ。
  await sleep(500);
  assert.deepEqual(await read(), before);
});
