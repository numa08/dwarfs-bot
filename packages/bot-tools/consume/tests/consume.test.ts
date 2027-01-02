// packages/bot-tools/consume/GOAL.mdの合格条件を確かめる。先に pnpm server start を実行しておく。
// テスト名の「条件N」は、合格条件の番号を表す。
import assert from "node:assert/strict";
import type { EventEmitter } from "node:events";
import { after, afterEach, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { connectTestRcon, loadTestServer, type TestServer } from "@dwarfs-bot/test-server/connection";
import type { Rcon } from "@dwarfs-bot/test-server/rcon";
import { resetPlayer, resetWorld } from "@dwarfs-bot/test-server/reset";
import mineflayer, { type Bot } from "mineflayer";
import { consume } from "../src/tool.ts";

const NAME = "ConsumeTest";
/** 参加した直後のkillでは、ボットが死亡しないことがある。 */
const AFTER_JOIN_MS = 1_000;
/** テストの準備が終わるまで待つ時間。 */
const SETUP_LIMIT_MS = 15_000;
/** 戻ったあとに続いた操作があれば、サーバーに届くまで待つ時間。 */
const SETTLE_MS = 300;
/** 仕様の「途中」。呼んでからの時間。 */
const MIDWAY_MS = 500;
/** 時間切れのエラーになるまでの時間。Node.jsのタイマーは、わずかに早く動くことがあるので、下限を10ミリ秒ゆるめる。 */
const TIMEOUT_RANGE_MS = [2_490, 3_500] as const;
/** 手が空、満腹、死亡、切断のエラーになるまでの時間。 */
const PROMPT_LIMIT_MS = 1_000;
/** 重ねて呼んだときのエラーになるまでの時間。 */
const OVERLAP_LIMIT_MS = 500;
/** ボットのインベントリで、ホットバーの左端のインデックス。 */
const HOTBAR = 36;
const HUNGRY = 10;
const FULL = 20;
const BREAD_FOOD = 5;
const options = { timeout: 90_000 };

/** ホットバーのスロット（0〜8）ごとの、`item replace`に渡すアイテムと個数。例: "stone 20" */
type Items = Record<number, string>;
/** RCONで読んだアイテム。 */
type Item = { id: string; count: number; components?: Record<string, unknown> };
type Snapshot = {
  selected: Item | undefined;
  /** 選んでいるホットバーのスロット。0〜8 */
  selectedSlot: number;
  inventory: (Item & { Slot: number })[];
  foodLevel: number;
};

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

const foodLevel = async () => (await data("foodLevel")) as number;
const activeEffects = async () => (((await data("active_effects")) ?? []) as { id: string }[]).map(({ id }) => id);

async function snapshot(): Promise<Snapshot> {
  return {
    selected: (await data("SelectedItem")) as Item | undefined,
    foodLevel: await foodLevel(),
    selectedSlot: (await data("SelectedItemSlot")) as number,
    inventory: (await data("Inventory")) as Snapshot["inventory"],
  };
}

type JoinOptions = { respawn?: boolean };

/** 参加するだけで、体力や持ち物は前に退出したときのままにする。 */
async function connect(extra: JoinOptions = {}): Promise<Bot> {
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

/** 参加し、体力と持ち物を決まった状態にして、原点に立たせる。満腹になっている。 */
async function joinFull(extra: JoinOptions = {}): Promise<Bot> {
  const bot = await connect(extra);
  await resetWorld(rcon);
  await resetPlayer(rcon, NAME);
  await waitFor("満腹にならない", async () => bot.food === FULL && (await foodLevel()) === FULL);
  return bot;
}

async function joinHungry(extra: JoinOptions = {}): Promise<Bot> {
  const bot = await joinFull(extra);
  await starve(bot);
  return bot;
}

/** 空腹度を10以下にし、ボットに届くまで待つ。 */
async function starve(bot: Bot): Promise<void> {
  await run(`effect give ${NAME} minecraft:hunger 60 255`, /^Applied effect/);
  await waitFor("空腹度が減らない", async () => (await foodLevel()) <= HUNGRY);
  await run(`effect clear ${NAME}`, /^Removed every effect/);
  await sleep(SETTLE_MS);
  await waitFor("空腹度がボットに届かない", async () => bot.food === (await foodLevel()));
}

/** 持ち物がボットに届き、RCONで読んだ値と同じになるまで待つ。 */
async function waitUntilSynced(bot: Bot, selectedSlot: number): Promise<Snapshot> {
  await waitFor("持ち物がボットに届かない", async () => {
    const current = await snapshot();
    if (current.selectedSlot !== selectedSlot || bot.quickBarSlot !== selectedSlot) return false;
    for (let slot = 0; slot < 9; slot++) {
      const local = bot.inventory.slots[HOTBAR + slot];
      const remote = current.inventory.find((item) => item.Slot === slot);
      if (local?.name !== remote?.id.replace("minecraft:", "") || local?.count !== remote?.count) return false;
    }
    return true;
  });
  // 待っている間に読んだ値は、項目ごとに読む間に変わっていることがあるので、読み直す。
  return snapshot();
}

const replaceItem = (slot: number, item: string) =>
  run(`item replace entity ${NAME} hotbar.${slot} with minecraft:${item}`, /^Replaced a slot/);

/** 持ち物を指定したものだけにし、ホットバーのスロットを選ぶ。 */
async function give(bot: Bot, items: Items, selectedSlot: number): Promise<Snapshot> {
  await rcon.send(`clear ${NAME}`);
  for (const [slot, item] of Object.entries(items)) await replaceItem(Number(slot), item);
  // 死亡したまま退出して参加し直すと、選んでいるスロットがサーバーとずれ、同じスロットを選んでも送られないことがある。
  bot.setQuickBarSlot((selectedSlot + 1) % 9);
  bot.setQuickBarSlot(selectedSlot);
  const given = await waitUntilSynced(bot, selectedSlot);
  assert.deepEqual(given.inventory.map(({ Slot }) => String(Slot)).sort(), Object.keys(items), "準備の失敗: 持ち物");
  return given;
}

type Outcome = { error: Error | undefined; calledAt: number; endedAt: number };

/** consumeを呼ぶ。失敗しても拒否されないPromiseにして、あとから結果を調べられるようにする。 */
async function start(bot: Bot): Promise<Outcome> {
  const calledAt = performance.now();
  try {
    await consume(bot);
    return { error: undefined, calledAt, endedAt: performance.now() };
  } catch (error) {
    const endedAt = performance.now();
    assert.ok(error instanceof Error, "Errorではないものが投げられた");
    // 仮の関数のエラーを、仕様のエラーとみなさない。
    if (error.message === "未実装") throw error;
    return { error, calledAt, endedAt };
  }
}

/** consumeを呼び、途中になるまで待つ。outcomeは、終わったときの結果になる。 */
async function startMidway(bot: Bot): Promise<{ outcome: Promise<Outcome> }> {
  const outcome = start(bot);
  const early = await Promise.race([outcome, sleep(MIDWAY_MS)]);
  assert.ok(!early, `途中になる前に終わった: ${early?.error?.message ?? "成功"}`);
  return { outcome };
}

async function succeeded(outcome: Promise<Outcome>): Promise<void> {
  const { error } = await outcome;
  assert.equal(error, undefined, `成功しなかった: ${error?.message}`);
}

/** エラーになり、文がすべてのパターンに合うことを確かめる。かかった時間は、sinceから数える。 */
async function failed(
  outcome: Promise<Outcome>,
  patterns: RegExp[],
  limitMs: number,
  since?: number,
): Promise<{ message: string; ms: number }> {
  const { error, calledAt, endedAt } = await outcome;
  assert.ok(error, "エラーにならずに成功した");
  for (const pattern of patterns) assert.match(error.message, pattern);
  const ms = endedAt - (since ?? calledAt);
  assert.ok(ms <= limitMs, `エラーになるまでに${ms}ミリ秒かかった`);
  return { message: error.message, ms };
}

async function timedOut(outcome: Promise<Outcome>, item: string): Promise<void> {
  const [min, max] = TIMEOUT_RANGE_MS;
  const patterns = [/確かめられ/, /食べも飲みも/, /持ち替え/, /遅/, new RegExp(item)];
  const { ms } = await failed(outcome, patterns, max);
  assert.ok(ms >= min, `2.5秒を待たずに、${ms}ミリ秒でエラーになった`);
}

const failedByDeath = (outcome: Promise<Outcome>, since?: number) => failed(outcome, [/死亡/], PROMPT_LIMIT_MS, since);

async function failedByDisconnect(outcome: Promise<Outcome>, since?: number): Promise<void> {
  const { message } = await failed(outcome, [/切断/, /join/], PROMPT_LIMIT_MS, since);
  assert.ok(!message.includes(server.host), "エラーの文に、接続先のアドレスがある");
  assert.ok(!message.includes(String(server.gamePort)), "エラーの文に、接続先のポートがある");
}

/** 死亡させ、コマンドを送る直前の時刻を返す。 */
async function kill(bot: Bot): Promise<number> {
  const died = new Promise<void>((resolve) => bot.once("death", () => resolve()));
  const since = performance.now();
  await run(`kill ${NAME}`, /^Killed/);
  await died;
  return since;
}

/** 切断させ、コマンドを送る直前の時刻を返す。 */
async function kick(bot: Bot): Promise<number> {
  const ended = new Promise<void>((resolve) => bot.once("end", () => resolve()));
  const since = performance.now();
  await run(`kick ${NAME}`, /^Kicked/);
  await ended;
  return since;
}

test("条件1: パンを食べると、1個減って空腹度が5増え、最後の1個を食べると手が空になる", options, async () => {
  const bot = await joinHungry();
  const given = await give(bot, { 2: "bread 2" }, 2);
  assert.equal(await consume(bot), undefined, "何かを返した");
  const once = await snapshot();
  assert.deepEqual(once.selected, { id: "minecraft:bread", count: 1 });
  assert.equal(once.foodLevel, given.foodLevel + BREAD_FOOD);
  await succeeded(start(bot));
  assert.equal((await snapshot()).selected, undefined, "手が空になっていない");
});

test("条件2: 満腹でも、ポーションを飲むと効果がつき、牛乳を飲むと効果が消える", options, async () => {
  const bot = await joinFull();
  await give(bot, { 2: 'potion[potion_contents={potion:"minecraft:swiftness"}]' }, 2);
  await succeeded(start(bot));
  assert.deepEqual(await activeEffects(), ["minecraft:speed"]);
  assert.deepEqual((await snapshot()).selected, { id: "minecraft:glass_bottle", count: 1 });

  const given = await give(bot, { 2: "milk_bucket" }, 2);
  assert.equal(given.foodLevel, FULL, "準備の失敗: 満腹ではない");
  assert.deepEqual(await activeEffects(), ["minecraft:speed"], "準備の失敗: 牛乳を飲む前に、効果が消えた");
  await succeeded(start(bot));
  assert.deepEqual(await activeEffects(), []);
  assert.deepEqual((await snapshot()).selected, { id: "minecraft:bucket", count: 1 });
});

test("条件3: 腐った肉も食べる", options, async () => {
  const bot = await joinHungry();
  await give(bot, { 2: "rotten_flesh 2" }, 2);
  await succeeded(start(bot));
  assert.deepEqual((await snapshot()).selected, { id: "minecraft:rotten_flesh", count: 1 });
});

test("条件4: 途中でほかのスロットに石が入っても、食べ終わってから成功する", options, async () => {
  const bot = await joinHungry();
  const given = await give(bot, { 2: "bread 2" }, 2);
  const { outcome } = await startMidway(bot);
  await replaceItem(5, "stone");
  await succeeded(outcome);
  const after = await snapshot();
  assert.deepEqual(after.selected, { id: "minecraft:bread", count: 1 });
  assert.ok(after.foodLevel > given.foodLevel, "空腹度が増えていない");
});

test("条件5: 途中で石に持ち替えると、時間切れになり、パンは減らず、石を持ったままになる", options, async () => {
  const bot = await joinHungry();
  const given = await give(bot, { 2: "bread 2", 5: "stone" }, 2);
  const { outcome } = await startMidway(bot);
  bot.setQuickBarSlot(5);
  await timedOut(outcome, "bread");
  const expected = { ...given, selected: { id: "minecraft:stone", count: 1 }, selectedSlot: 5 };
  assert.deepEqual(await snapshot(), expected);
  await sleep(SETTLE_MS);
  assert.deepEqual(await snapshot(), expected, "戻ったあとに変わった");
});

const POSITIONS = { 左端: 0, 中央: 4, 右端: 8 };
const NEIGHBORS = { 空: undefined, パン: "bread 3", 石: "stone" };
for (const [position, slot] of Object.entries(POSITIONS)) {
  for (const [neighbor, item] of Object.entries(NEIGHBORS)) {
    test(
      `条件6: サーバーが遅いと、食べるのをやめて時間切れになる（${position}、隣は${neighbor}）`,
      options,
      async () => {
        const bot = await joinHungry();
        const next = (slot + 1) % 9;
        const given = await give(bot, item ? { [slot]: "bread 3", [next]: item } : { [slot]: "bread 3" }, slot);
        try {
          await run("tick rate 5", /tick rate to 5/);
          await timedOut(start(bot), "bread");
          const returnedAt = performance.now();
          assert.deepEqual(await snapshot(), given, "戻った直後に変わっている");
          await sleep(8_000 - (performance.now() - returnedAt));
          assert.deepEqual(await snapshot(), given, "戻ったあとに変わった");
        } finally {
          await run("tick rate 20", /tick rate to 20/);
        }
        await succeeded(start(bot));
        const after = await snapshot();
        assert.deepEqual(after.selected, { id: "minecraft:bread", count: 2 });
        assert.equal(after.selectedSlot, slot);
      },
    );
  }
}

test("条件7: 弓を持って呼ぶと、時間切れになり、矢は飛ばない", options, async () => {
  const bot = await joinHungry();
  const given = await give(bot, { 2: "bow", 5: "arrow 5" }, 2);
  await timedOut(start(bot), "bow");
  // 切り替えがサーバーに届いた直後と、しばらくあとの両方で、矢がないことを確かめる。
  for (const wait of [0, SETTLE_MS]) {
    await sleep(wait);
    assert.match(await rcon.send("execute if entity @e[type=minecraft:arrow]"), /^Test failed/, "矢が飛んだ");
    assert.deepEqual(await snapshot(), given);
  }
});

test("条件8: 石を持って呼ぶと、時間切れになり、石は減らない", options, async () => {
  const bot = await joinHungry();
  const given = await give(bot, { 2: "stone 3" }, 2);
  await timedOut(start(bot), "stone");
  assert.deepEqual(await snapshot(), given);
});

test("条件8: エンダーパールを持って呼ぶと、投げられるが、時間切れになる", options, async () => {
  const bot = await joinHungry();
  await give(bot, { 2: "ender_pearl 3" }, 2);
  await timedOut(start(bot), "ender_pearl");
  assert.deepEqual((await snapshot()).selected, { id: "minecraft:ender_pearl", count: 2 });
});

for (const [state, join] of [
  ["空腹", joinHungry],
  ["満腹", joinFull],
] as const) {
  test(`条件9: ${state}のときに何も持たずに呼ぶと、手が空だと伝えるエラーになる`, options, async () => {
    const bot = await join();
    const given = await give(bot, { 5: "bread 2" }, 2);
    const { message } = await failed(start(bot), [/手に何も持って/], PROMPT_LIMIT_MS);
    assert.doesNotMatch(message, /満腹/);
    await sleep(SETTLE_MS);
    assert.deepEqual(await snapshot(), given);
  });
}

test("条件10: 満腹のときにパンを持って呼ぶと、満腹のエラーになり、食べない", options, async () => {
  const bot = await joinFull();
  const given = await give(bot, { 2: "bread 2" }, 2);
  await failed(start(bot), [/満腹/, /bread/], PROMPT_LIMIT_MS);
  await sleep(3_000);
  assert.deepEqual(await snapshot(), given);
});

test("条件11: 途中でもう一度呼ぶと、あとの呼び出しだけがエラーになる", options, async () => {
  const bot = await joinHungry();
  await give(bot, { 2: "bread 3" }, 2);
  const { outcome } = await startMidway(bot);
  await failed(start(bot), [/途中/, /bread/], OVERLAP_LIMIT_MS);
  await succeeded(outcome);
  assert.deepEqual((await snapshot()).selected, { id: "minecraft:bread", count: 2 });
  await succeeded(start(bot));
  assert.deepEqual((await snapshot()).selected, { id: "minecraft:bread", count: 1 });
});

test("条件12: 途中で死亡しても、死亡したまま呼んでもエラーになり、復活すると食べられる", options, async () => {
  const bot = await joinHungry({ respawn: false });
  try {
    await run("gamerule keep_inventory true", /is now set to: true/);
    const given = await give(bot, { 2: "bread 3" }, 2);
    const { outcome } = await startMidway(bot);
    await failedByDeath(outcome, await kill(bot));
    assert.deepEqual((await snapshot()).selected, given.selected, "途中で死亡したら、パンの個数が変わった");
    await failedByDeath(start(bot));
    await sleep(SETTLE_MS);
    assert.deepEqual((await snapshot()).selected, given.selected, "死亡したまま呼んだら、パンの個数が変わった");

    bot.respawn();
    await waitFor("復活しない", async () => bot.health > 0 && ((await data("Health")) as number) > 0);
    await starve(bot);
    await waitUntilSynced(bot, 2);
    await succeeded(start(bot));
    assert.deepEqual((await snapshot()).selected, { id: "minecraft:bread", count: 2 });
  } finally {
    await run("gamerule keep_inventory false", /is now set to: false/);
  }
});

test("条件13: 途中で切断されても、切断されたまま呼んでもエラーになり、パンは減らない", options, async () => {
  const bot = await joinHungry();
  const given = await give(bot, { 2: "bread 3" }, 2);
  const { outcome } = await startMidway(bot);
  await failedByDisconnect(outcome, await kick(bot));
  await failedByDisconnect(start(bot));
  await waitUntilGone();
  await connect();
  const { selected, foodLevel: food } = await snapshot();
  assert.deepEqual({ selected, food }, { selected: given.selected, food: given.foodLevel });
});

/** consumeを呼んで終わらせる処理。hotbarの2にパン、5に石がある。 */
const endings: Record<string, { slot: number; finish: (bot: Bot) => Promise<unknown> }> = {
  成功: { slot: 2, finish: (bot) => succeeded(start(bot)) },
  時間切れ: { slot: 5, finish: (bot) => timedOut(start(bot), "stone") },
  重ねて呼んだとき: {
    slot: 2,
    finish: async (bot) => {
      const { outcome } = await startMidway(bot);
      await failed(start(bot), [/途中/], OVERLAP_LIMIT_MS);
      await succeeded(outcome);
    },
  },
  死亡: {
    slot: 2,
    finish: async (bot) => {
      const { outcome } = await startMidway(bot);
      await failedByDeath(outcome, await kill(bot));
    },
  },
  切断: {
    slot: 2,
    finish: async (bot) => {
      const { outcome } = await startMidway(bot);
      await failedByDisconnect(outcome, await kick(bot));
    },
  },
};
for (const [name, { slot, finish }] of Object.entries(endings)) {
  test(`条件14: ${name}で終わると、イベントの処理が残らず、処理されないエラーも出ない`, options, async () => {
    const bot = await joinHungry({ respawn: false });
    await give(bot, { 2: "bread 3", 5: "stone" }, slot);
    const emitters = [bot, bot._client, bot.inventory] as unknown as EventEmitter[];
    const listeners = () =>
      emitters.flatMap((emitter) =>
        emitter.eventNames().flatMap((event) => emitter.rawListeners(event).map((listener) => ({ event, listener }))),
      );
    type Listeners = ReturnType<typeof listeners>;
    /** aにあってbにないイベントの名前。 */
    const missing = (a: Listeners, b: Listeners) =>
      a.filter((x) => !b.some((y) => x.event === y.event && x.listener === y.listener)).map(({ event }) => event);
    const existing = listeners();
    await finish(bot);
    const left = listeners();
    assert.deepEqual(missing(left, existing), [], "consumeが足したイベントの処理が残っている");
    // 切断されると、mineflayerとテストの処理は減ることがある。
    if (!bot._client.ended) assert.deepEqual(missing(existing, left), [], "もとからあるイベントの処理が減った");
    // 処理されないエラーは、テストランナーがこのテストの失敗にする。
    await sleep(3_000);
    assert.deepEqual(missing(listeners(), existing), [], "終わったあとに、イベントの処理が増えた");
  });
}
