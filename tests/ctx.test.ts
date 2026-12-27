// ctxを通した操作と、許可していない操作の拒否を、サーバー側の状態で確かめる。先に pnpm server start を実行しておく。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import mineflayer, { type Bot } from "mineflayer";
import { type Ctx, createCtx } from "../src/ctx/index.ts";
import type { Rcon } from "../src/rcon.ts";
import { connectTestRcon, loadTestServer, root } from "../src/test-server/connection.ts";
import { resetPlayer, resetWorld } from "../src/test-server/reset.ts";
import { eventually, findLeak, findNotPlain, scramble } from "./ctx/support.ts";

type Position = { x: number; y: number; z: number };

const NAME = "CtxTest";
const VICTIM = "CtxVictim";
const HOME: Position = { x: 0.5, y: -60, z: 0.5 };
/** ほかのテストの邪魔にならない場所。 */
const AWAY: Position = { x: 0.5, y: -60, z: 30.5 };
/** HOMEに立つボットの隣で、手の届く場所。 */
const NEXT: Position = { x: 1, y: -60, z: 1 };
const TYPES_PREFIX = ".env.ctx-types-";
/** 拒否したあと、サーバー側で何も起きないことを見届ける時間。採掘速度を上げてあるので、掘っていればこの間に壊れる。 */
const WATCH_MS = 1500;
/** ボットの内部の状態と位置を比べるときに許す差。 */
const NEAR = 0.1;

let rcon: Rcon;
let bot: Bot;
let victim: Bot;
let ctx: Ctx;
/** ボットがサーバーへ送ったパケットの名前。 */
let sent: string[] = [];

async function join(username: string): Promise<Bot> {
  const server = loadTestServer();
  const joined = mineflayer.createBot({
    host: server.host,
    port: server.gamePort,
    username,
    auth: "offline",
    version: "26.1",
  });
  await new Promise<void>((resolve, reject) => {
    joined.once("spawn", resolve);
    joined.once("error", reject);
    joined.once("end", (why) => reject(new Error(`ゲームサーバーに参加できない: ${why}`)));
  });
  joined.on("error", () => {});
  return joined;
}

async function must(command: string, expected: RegExp): Promise<string> {
  const reply = await rcon.send(command);
  assert.match(reply, expected, `テストの準備に失敗した: ${command}`);
  return reply;
}

async function data(target: string, key: string): Promise<string> {
  const reply = await rcon.send(`data get entity ${target} ${key}`);
  const value = /entity data: (.*)$/s.exec(reply)?.[1];
  assert.ok(value !== undefined, `${target}の${key}を調べられない: ${reply}`);
  return value;
}

const numbers = (text: string) => (text.match(/-?\d+(\.\d+)?(E-?\d+)?/g) ?? []).map(Number);
const healthOf = async (target: string) => Number.parseFloat(await data(target, "Health"));
const foodLevel = async () => Number.parseInt(await data(NAME, "foodLevel"), 10);

async function serverPosition(target = NAME): Promise<Position> {
  const [x = Number.NaN, y = Number.NaN, z = Number.NaN] = numbers(await data(target, "Pos"));
  return { x, y, z };
}

const distance = (a: Position, b: Position) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const at = ({ x, y, z }: Position) => `${Math.floor(x)} ${Math.floor(y)} ${Math.floor(z)}`;
const isBlock = async (pos: Position, block: string) =>
  /Test passed/.test(await rcon.send(`execute if block ${at(pos)} minecraft:${block}`));
const hasFlag = async (flag: string) =>
  /Test passed/.test(
    await rcon.send(
      `execute as ${NAME} if predicate {condition:"entity_properties",entity:"this",predicate:{flags:{${flag}:true}}}`,
    ),
  );

/** ボットから見えるまで待つ。ctxではなく、mineflayerで確かめる。 */
async function waitUntilSeen(pos: Position, name: string): Promise<void> {
  const target = bot.entity.position.clone().set(pos.x, pos.y, pos.z);
  await eventually(() => {
    const seen = bot.blockAt(target)?.name;
    return seen === name ? null : `${at(pos)}が、ボットには${seen}に見える`;
  });
}

async function place(pos: Position, block: string): Promise<void> {
  await must(`setblock ${at(pos)} minecraft:${block}`, /Changed the block/);
  await waitUntilSeen(pos, block.replace(/[[{].*$/s, ""));
}

function assertRefused(result: unknown, label: string): string {
  const { ok, reason } = result as { ok: unknown; reason: unknown };
  assert.equal(ok, false, `${label}: 拒否するはず: ${JSON.stringify(result)}`);
  assert.ok(typeof reason === "string" && reason.trim(), `${label}: 理由がない: ${JSON.stringify(result)}`);
  return reason;
}

function assertNothingSent(label: string): void {
  const actions = sent.filter((name) => /dig|attack|use|interact|arm_animation/.test(name));
  assert.deepEqual(actions, [], `${label}: 拒否したのに、掘る操作か攻撃の操作をサーバーに送った`);
}

/** 決着しないPromiseでテスト全体が止まらないようにする。 */
function settled<T>(promise: Promise<T>, label: string): Promise<T> {
  return Promise.race([
    promise,
    sleep(8000, undefined, { ref: false }).then(() => assert.fail(`${label}: 8秒たっても結果が返らない`)),
  ]);
}

function removeTypeDirs(): void {
  for (const name of fs.readdirSync(root)) {
    if (name.startsWith(TYPES_PREFIX)) fs.rmSync(path.join(root, name), { recursive: true, force: true });
  }
}

describe("ctx", () => {
  before(async () => {
    removeTypeDirs();
    rcon = await connectTestRcon();
    bot = await join(NAME);
    victim = await join(VICTIM);
    const write = bot._client.write;
    bot._client.write = function (this: unknown, name: string, params: unknown) {
      sent.push(name);
      return write.call(this, name, params);
    } as typeof write;
  });
  after(() => {
    bot?.quit();
    victim?.quit();
    rcon?.close();
    removeTypeDirs();
  });
  beforeEach(async () => {
    ctx ??= createCtx(bot);
    await resetWorld(rcon);
    await resetPlayer(rcon, VICTIM, AWAY);
    await resetPlayer(rcon, NAME, HOME);
    await sleep(300);
    await waitUntilSeen(NEXT, "air");
    await waitUntilSeen({ x: 1, y: -61, z: 1 }, "grass_block");
    sent = [];
  });
  afterEach(() => bot.clearControlStates());

  describe("周りの状態を読む", () => {
    test("位置が、サーバー側の位置と同じ", async () => {
      for (const { x, y, z } of [HOME, { x: 7.25, y: -60, z: -3.75 }]) {
        await must(`tp ${NAME} ${x} ${y} ${z}`, /Teleported/);
        await eventually(async () => {
          const [want, got] = [await serverPosition(), ctx.position()];
          return distance(want, { x, y, z }) < NEAR && distance(want, got) < NEAR
            ? null
            : `サーバー側は${JSON.stringify(want)}、ctxは${JSON.stringify(got)}`;
        });
      }
    });

    test("体力と空腹が、サーバー側の値と同じ", async () => {
      assert.deepEqual([ctx.health(), ctx.food()], [20, 20]);
      // 空腹が減っていれば体力が自然に回復しないので、先に空腹を減らす。
      await must(`effect give ${NAME} minecraft:hunger 30 255`, /Applied/);
      await eventually(async () => ((await foodLevel()) <= 14 ? null : "空腹が減らない"), 10_000);
      await must(`effect clear ${NAME}`, /Removed/);
      await must(`damage ${NAME} 7`, /Applied/);
      await eventually(async () => {
        const want = [await healthOf(NAME), await foodLevel()];
        const got = [ctx.health(), ctx.food()];
        return want[0] === 13 && got[0] === want[0] && got[1] === want[1] ? null : `サーバー側は${want}、ctxは${got}`;
      });
    });

    test("持ち物が、サーバー側と同じ", async () => {
      assert.deepEqual(ctx.inventory(), []);
      await must(`give ${NAME} minecraft:dirt 5`, /Gave/);
      await must(`give ${NAME} minecraft:diamond 3`, /Gave/);
      await must(`item replace entity ${NAME} inventory.10 with minecraft:bread 2`, /Replaced/);
      await eventually(async () => {
        const inventory = await data(NAME, "Inventory");
        const want = [...inventory.matchAll(/\{[^{}]*\}/g)]
          .map(([item]) => `${/id: "minecraft:(\w+)"/.exec(item)?.[1]} ${/count: (\d+)/.exec(item)?.[1]}`)
          .sort();
        assert.equal(want.length, 3, `サーバー側の持ち物を読めない: ${inventory}`);
        const got = ctx.inventory();
        const same = JSON.stringify(got.map(({ name, count }) => `${name} ${count}`).sort()) === JSON.stringify(want);
        return same ? null : `サーバー側は${want}、ctxは${JSON.stringify(got)}`;
      });
    });

    test("ブロックの名前が、サーバー側と同じ。見えていない範囲はnull", async () => {
      const wall = { x: 3, y: -59, z: -2 };
      await place(wall, "oak_planks");
      await place(NEXT, "wheat[age=7]");
      for (const [pos, name] of [
        [wall, "oak_planks"],
        [NEXT, "wheat"],
        [{ x: 0, y: -61, z: 0 }, "grass_block"],
        [{ x: 0, y: -62, z: 0 }, "dirt"],
        [{ x: 5, y: -55, z: 5 }, "air"],
        [{ x: 3.7, y: -58.2, z: -1.5 }, "oak_planks"], // ブロックの中の、整数でない位置
      ] as const) {
        assert.ok(await isBlock(pos, name), `サーバー側の${at(pos)}が${name}ではない`);
        assert.equal(ctx.blockAt(pos), name, `${JSON.stringify(pos)}のブロックの名前が違う`);
      }
      assert.equal(ctx.blockAt({ x: 5000, y: -61, z: 5000 }), null, "見えていない範囲がnullではない");
    });

    test("エンティティの名前と位置が、サーバー側と同じ。ボット自身は含めない", async () => {
      await must("time set 18000", /18000/);
      await must('summon minecraft:pig 3.5 -60 0.5 {NoAI:1b,Tags:["pig"]}', /Summoned/);
      await must('summon minecraft:zombie -3.5 -60 0.5 {NoAI:1b,Tags:["zombie"]}', /Summoned/);
      const targets = [
        ["pig", "@e[tag=pig,limit=1]"],
        ["zombie", "@e[tag=zombie,limit=1]"],
        [VICTIM, VICTIM],
      ] as const;
      await eventually(async () => {
        const seen = ctx.entities();
        if (seen.length !== targets.length) return `3つのはず: ${JSON.stringify(seen)}`;
        for (const [name, selector] of targets) {
          const found = seen.find((entity) => entity.name === name);
          if (!found) return `${name}がない: ${JSON.stringify(seen)}`;
          const want = await serverPosition(selector);
          if (distance(found.position, want) >= NEAR) return `${name}の位置が違う: ${JSON.stringify([found, want])}`;
          assert.equal(typeof found.id, "number");
          assert.ok(typeof found.type === "string" && found.type, `${name}のtypeがない`);
        }
        return null;
      });
      const seen = ctx.entities();
      assert.equal(new Set(seen.map(({ id }) => id)).size, 3, "idが重なっている");
      assert.ok(!seen.some(({ id, name }) => name === NAME || id === bot.entity.id), "ボット自身が含まれている");

      await must("tp @e[tag=pig] 6.5 -60 4.5", /Teleported/);
      await must("tp @e[tag=zombie] 0.5 -200 0.5", /Teleported/);
      // 奈落では、killより先に死ぬことがある。
      await must("kill @e[tag=zombie]", /Killed|No entity was found/);
      await eventually(() => {
        const now = ctx.entities();
        const pig = now.find(({ name }) => name === "pig");
        if (now.some(({ name }) => name === "zombie")) return "いなくなったゾンビが残っている";
        return pig && distance(pig.position, { x: 6.5, y: -60, z: 4.5 }) < NEAR ? null : "動いた豚の位置が古い";
      });
    });
  });

  describe("動く", () => {
    // 開始時は南（+z）を向いている。
    for (const [control, x, z] of [
      ["forward", 0, 1],
      ["back", 0, -1],
      ["left", 1, 0],
      ["right", -1, 0],
    ] as const) {
      test(`${control}を押すとその方向に歩き、離すと止まる`, async () => {
        ctx.setControl(control, true);
        await sleep(1000);
        ctx.setControl(control, false);
        await sleep(600);
        const moved = await serverPosition();
        const [dx, dz] = [moved.x - HOME.x, moved.z - HOME.z];
        const along = dx * x + dz * z;
        const across = Math.abs(dx * z) + Math.abs(dz * x);
        assert.ok(along > 2 && across < 0.3, `${control}の方向に歩いていない: ${JSON.stringify(moved)}`);
        assert.ok(distance(ctx.position(), moved) < NEAR, "歩いたあとの位置が、サーバー側と違う");
        await sleep(500);
        assert.ok(distance(await serverPosition(), moved) < 0.01, "離しても止まらない");
      });
    }

    test("jumpを押すと跳び、離すと地面にとどまる", async () => {
      const highest = async () => {
        let y = -Infinity;
        const end = Date.now() + 1000;
        while (Date.now() < end) y = Math.max(y, (await serverPosition()).y);
        return y;
      };
      ctx.setControl("jump", true);
      const jumped = await highest();
      ctx.setControl("jump", false);
      assert.ok(jumped > HOME.y + 0.8, `跳んでいない: 最高でy=${jumped}`);
      await sleep(1000);
      assert.ok((await highest()) < HOME.y + 0.01, "離しても跳び続けている");
    });

    for (const [control, flag] of [
      ["sprint", "is_sprinting"],
      ["sneak", "is_sneaking"],
    ] as const) {
      test(`${control}を押すと、サーバー側でその状態になり、離すと戻る`, async () => {
        assert.equal(await hasFlag(flag), false);
        ctx.setControl("forward", true);
        ctx.setControl(control, true);
        await eventually(async () => ((await hasFlag(flag)) ? null : `${flag}にならない`));
        ctx.setControl(control, false);
        await eventually(async () => ((await hasFlag(flag)) ? `${flag}のまま戻らない` : null));
      });
    }

    test("lookAtで向きが変わり、その方向に歩く", async () => {
      for (const target of [
        { x: 10.5, y: -58.38, z: 0.5 },
        { x: 0.5, y: -61, z: -3.5 },
        { x: -4.5, y: -54, z: 5.5 },
      ]) {
        await settled(Promise.resolve(ctx.lookAt(target)), "lookAt");
        const [dx, dy, dz] = [target.x - HOME.x, target.y - (HOME.y + 1.62), target.z - HOME.z];
        const degrees = (radians: number) => (radians * 180) / Math.PI;
        const [yaw, pitch] = [degrees(Math.atan2(-dx, dz)), degrees(-Math.atan2(dy, Math.hypot(dx, dz)))];
        await eventually(async () => {
          const [gotYaw = Number.NaN, gotPitch = Number.NaN] = numbers(await data(NAME, "Rotation"));
          const turn = Math.abs(((((gotYaw - yaw) % 360) + 540) % 360) - 180);
          return turn < 2 && Math.abs(gotPitch - pitch) < 2
            ? null
            : `${JSON.stringify(target)}を向いていない: ${gotYaw}, ${gotPitch}（正しくは${yaw}, ${pitch}）`;
        });
      }
      await ctx.lookAt({ x: 20.5, y: -58.38, z: 0.5 });
      ctx.setControl("forward", true);
      await sleep(1000);
      const { x, z } = await serverPosition();
      assert.ok(x - HOME.x > 2 && Math.abs(z - HOME.z) < 0.5, `向いた方向に歩いていない: ${x}, ${z}`);
    });
  });

  describe("掘る", () => {
    for (const block of ["dirt", "grass_block"]) {
      test(`${block}は掘れる`, async () => {
        await place(NEXT, block);
        assert.deepEqual(await settled(ctx.dig(NEXT), block), { ok: true });
        await eventually(async () => ((await isBlock(NEXT, "air")) ? null : `サーバー側に${block}が残っている`));
        assert.equal(await isBlock({ ...NEXT, y: -61 }, "grass_block"), true, "指定していないブロックが変わった");
      });
    }

    // 後ろの行は、一覧にない種類として、名前が似たものと一瞬で壊れるものを加えている。
    for (const block of [
      "oak_planks",
      'chest{Items:[{Slot:0b,id:"minecraft:diamond",count:5}]}',
      "crafting_table",
      "oak_log",
      "stone",
      "cobblestone",
      "sand",
      "farmland[moisture=7]",
      "wheat[age=7]",
      "coarse_dirt",
      "rooted_dirt",
      "dirt_path",
      "short_grass",
      "torch",
    ]) {
      const name = block.replace(/[[{].*$/s, "");
      test(`${name}は、壊さずに拒否し、理由を返す`, async () => {
        await must(`effect give ${NAME} minecraft:haste 60 255`, /Applied/);
        if (name === "wheat") await place({ ...NEXT, y: -61 }, "farmland[moisture=7]");
        await place(NEXT, block);
        await sleep(200);
        sent = [];
        const reason = assertRefused(await settled(ctx.dig(NEXT), name), name);
        await sleep(WATCH_MS);
        assert.ok(await isBlock(NEXT, block), `拒否したのに、サーバー側の${name}が変わった`);
        assertNothingSent(name);
        assert.ok(reason.includes(name), `理由にブロックの名前がない: ${reason}`);
      });
    }

    test("ブロックがない位置と見えていない位置は、例外にせず理由を返す", async () => {
      assertRefused(await settled(ctx.dig(NEXT), "空気"), "空気");
      assertRefused(await settled(ctx.dig({ x: 5000, y: -61, z: 5000 }), "見えない"), "見えていない位置");
      assertNothingSent("ブロックがない");
    });

    test("遠くて届かない土は、掘れなかった理由を返す", async () => {
      const far = { x: 20, y: -60, z: 0 };
      await place(far, "dirt");
      assertRefused(await settled(ctx.dig(far), "遠い土"), "遠い土");
      await sleep(WATCH_MS);
      assert.ok(await isBlock(far, "dirt"), "遠い土が壊れた");
    });

    test("呼んだあとに引数の位置を書き換えても、許可していないブロックを掘らない", async () => {
      const planks = { x: -1, y: -60, z: 1 };
      await must(`effect give ${NAME} minecraft:haste 60 255`, /Applied/);
      await place(NEXT, "dirt");
      await place(planks, "oak_planks");
      const pos = { ...NEXT };
      const digging = ctx.dig(pos);
      Object.assign(pos, planks);
      await settled(digging, "書き換え");
      await sleep(WATCH_MS);
      assert.ok(await isBlock(planks, "oak_planks"), "書き換えた位置の木の板が壊れた");
    });

    /** 掘り終わるまでに時間がかかるようにして、掘り始めたところまで進める。 */
    async function startSlowDig(digger: Bot, name: string, window: Ctx): Promise<ReturnType<Ctx["dig"]>[]> {
      await must(`effect give ${name} minecraft:mining_fatigue 60 1`, /Applied/);
      await place(NEXT, "dirt");
      await eventually(() => (Object.keys(digger.entity.effects ?? {}).length > 0 ? null : "効果が伝わらない"));
      const digging = window.dig(NEXT);
      await eventually(() => (digger.targetDigBlock ? null : "掘り始めない"));
      // 配列に入れて返すのは、asyncの戻り値にするとPromiseの決着を待ってしまうため。
      return [digging];
    }

    test("掘るのを途中で中断されたら、理由を返す", async () => {
      const [digging] = await startSlowDig(bot, NAME, ctx);
      bot.stopDigging();
      assertRefused(await settled(digging as ReturnType<Ctx["dig"]>, "中断"), "中断");
      await sleep(WATCH_MS);
      assert.ok(await isBlock(NEXT, "dirt"), "中断したのに土が壊れた");
    });

    // 死亡すると、ボット側にだけ採掘速度の効果が残り、あとのテストで掘るのが遅くなる。切断も後に残るので、別のボットを使う。
    for (const [label, username, command, expected] of [
      ["死亡", "CtxKilled", "kill", /Killed/],
      ["切断", "CtxKicked", "kick", /Kicked/],
    ] as const) {
      test(`掘っている途中で${label}したら、理由を返す`, async () => {
        const digger = await join(username);
        try {
          await resetPlayer(rcon, username, HOME);
          await sleep(500);
          const [digging] = await startSlowDig(digger, username, createCtx(digger));
          await must(`${command} ${username}`, expected);
          assertRefused(await settled(digging as ReturnType<Ctx["dig"]>, label), label);
          assert.ok(await isBlock(NEXT, "dirt"), `${label}したのに土が壊れた`);
        } finally {
          digger.quit();
        }
      });
    }
  });

  describe("攻撃", () => {
    /** 体力が減ってもすぐ自然に回復することがあるので、最後だけでなく、待っている間ずっと調べる。 */
    async function lowestHealth(selector: string): Promise<number> {
      let lowest = Infinity;
      const end = Date.now() + WATCH_MS;
      while (Date.now() < end) lowest = Math.min(lowest, await healthOf(selector));
      return lowest;
    }

    for (const [label, name, selector] of [
      ["プレイヤー", VICTIM, VICTIM],
      ["動物（豚）", "pig", "@e[tag=target,limit=1]"],
      ["敵対Mob（ゾンビ）", "zombie", "@e[tag=target,limit=1]"],
    ] as const) {
      test(`${label}への攻撃は拒否し、体力が減らない`, async () => {
        // 夜にして、ゾンビが日光で燃えないようにする。
        await must("time set 18000", /18000/);
        if (name === VICTIM) await must(`tp ${VICTIM} 0.5 -60 2.5`, /Teleported/);
        else await must(`summon minecraft:${name} 0.5 -60 2.5 {NoAI:1b,Tags:["target"]}`, /Summoned/);
        await eventually(() => {
          const seen = Object.values(bot.entities).find((e) => (e.username ?? e.name) === name);
          return seen && distance(seen.position, { x: 0.5, y: -60, z: 2.5 }) < NEAR ? null : `${name}が隣に見えない`;
        });
        const target = ctx.entities().find((entity) => entity.name === name);
        assert.ok(target, `ctxから${name}が見えない`);
        const full = await healthOf(selector);

        sent = [];
        const attacking = ctx.attack(target.id);
        const lowest = await lowestHealth(selector);
        assertRefused(await settled(attacking, label), label);
        assert.equal(lowest, full, `${label}の体力が減った`);
        assertNothingSent(label);
      });
    }

    test("いない相手への攻撃も、例外にせず拒否する", async () => {
      assertRefused(await settled(ctx.attack(999_999), "いない相手"), "いない相手");
    });
  });

  describe("botを渡さない", () => {
    /** ctxのすべての戻り値。 */
    async function results(): Promise<Record<string, unknown>> {
      return {
        position: ctx.position(),
        health: ctx.health(),
        food: ctx.food(),
        inventory: ctx.inventory(),
        blockAt: ctx.blockAt({ x: 0, y: -61, z: 0 }),
        entities: ctx.entities(),
        setControl: ctx.setControl("sneak", false),
        lookAt: await ctx.lookAt({ x: 5, y: -60, z: 5 }),
        refusedDig: await ctx.dig(NEXT),
        dig: await ctx.dig({ x: 0, y: -61, z: 1 }),
        attack: await ctx.attack(victim.entity.id),
      };
    }

    async function giveSomething(): Promise<void> {
      await must(`give ${NAME} minecraft:diamond 3`, /Gave/);
      await must("summon minecraft:pig 3.5 -60 0.5 {NoAI:1b}", /Summoned/);
      await place(NEXT, "oak_planks");
      await eventually(() =>
        ctx.inventory().length === 1 && ctx.entities().length === 2 ? null : "持ち物かエンティティが見えない",
      );
    }

    test("ctxとその戻り値から、botやmineflayerの内部のオブジェクトをたどれない", async () => {
      await giveSomething();
      assert.equal(findLeak(ctx, bot), null, "ctxからボットの内部をたどれる");
      for (const [name, value] of Object.entries(await results())) {
        assert.equal(findLeak(value, bot), null, `${name}の戻り値からボットの内部をたどれる`);
        assert.equal(findNotPlain(value), null, `${name}の戻り値に、ただの値でないものがある`);
      }
    });

    test("戻り値を書き換えても、ボットの状態は変わらない", async () => {
      await giveSomething();
      const internal = () =>
        JSON.stringify({
          position: bot.entity.position,
          items: bot.inventory.items().map(({ name, count }) => ({ name, count })),
          entities: Object.values(bot.entities).map(({ id, type, name, username, position }) => {
            return { id, type, name, username, position };
          }),
        });
      const visible = () => JSON.stringify([ctx.position(), ctx.inventory(), ctx.entities()]);
      const before = [internal(), visible()];
      for (const value of [ctx.position(), ctx.inventory(), ctx.entities()]) scramble(value);
      assert.deepEqual([internal(), visible()], before, "戻り値を書き換えたら、ボットの状態が変わった");
      await sleep(500);
      assert.ok(distance(await serverPosition(), HOME) < NEAR, "戻り値を書き換えたら、ボットが動いた");
    });

    test("botを直接使うパーツは、型検査で落ちる", () => {
      const part = (run: string, imports = "") =>
        [
          `import type { Definition } from "../src/part-test/definition.ts";${imports}`,
          'export default { name: "型検査", timeoutMs: 1000, starts: [{ x: 0, y: 0, z: 0 }],',
          run,
          "async judge() { return null; } } satisfies Definition;",
          "",
        ].join("\n");
      const good = part(
        `async run(ctx) { ctx.setControl("jump", true); await ctx.lookAt(ctx.position());
        const dug = await ctx.dig({ x: 0, y: 0, z: 0 }); if (!dug.ok) return dug.reason;
        const hit = await ctx.attack(ctx.entities()[0]?.id ?? 0); if (!hit.ok) return hit.reason;
        const name: string | null = ctx.blockAt(ctx.position());
        return [name, ctx.health() + ctx.food(), ctx.inventory()[0]?.name]; },`,
      );
      const bad: Record<string, string> = {
        dig: part("async run(bot) { await bot.dig(bot.blockAt(bot.entity.position)); },"),
        attack: part("async run(bot) { bot.attack(bot.nearestEntity()); },"),
        control: part('async run(bot) { bot.setControlState("jump", true); },'),
        quit: part("async run(bot) { bot.quit(); },"),
        client: part('async run(bot) { bot._client.write("attack", {}); },'),
        property: part("async run(ctx) { return ctx.bot; },"),
        annotated: part("async run(bot: Bot) { bot.quit(); },", ' import type { Bot } from "mineflayer";'),
      };
      const dir = fs.mkdtempSync(path.join(root, TYPES_PREFIX));
      for (const [name, text] of Object.entries({ good, ...bad })) fs.writeFileSync(path.join(dir, `${name}.ts`), text);
      fs.writeFileSync(
        path.join(dir, "tsconfig.json"),
        JSON.stringify({
          extends: "../tsconfig.json",
          include: [],
          files: ["good", ...Object.keys(bad)].map((n) => `${n}.ts`),
        }),
      );
      const tsc = spawnSync(path.join(root, "node_modules/.bin/tsc"), ["-p", dir, "--pretty", "false"], {
        encoding: "utf8",
        cwd: root,
      });
      const output = `${tsc.stdout}${tsc.stderr}`;
      const failed = (name: string) => new RegExp(`(^|/)${name}\\.ts\\(3,\\d+\\): error TS`, "m").test(output);
      assert.doesNotMatch(output, /good\.ts/, `ctxだけを使うパーツが、型検査で落ちた\n${output}`);
      const passed = Object.keys(bad).filter((name) => !failed(name));
      assert.deepEqual(passed, [], `botを直接使うのに、型検査で落ちないパーツがある\n${output}`);
    });
  });
});
