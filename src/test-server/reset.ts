// テスト用サーバーのワールドとプレイヤーを、毎回同じ状態に戻す。
import { setTimeout as sleep } from "node:timers/promises";
import type { Rcon } from "../rcon.ts";

/** テストに使う範囲。ワールドの境界で囲むので、ボットはこの外に出られず、外のブロックも壊せない。 */
export const ARENA = { min: -48, max: 47, ground: -61, top: -29 } as const;
export const START = { x: 0.5, y: ARENA.ground + 1, z: 0.5 } as const;

const FULL = 20;
const MAX_FILL_BLOCKS = 32_768;
const PLAYER_RESET_TIMEOUT_MS = 15_000;

/** RCONは失敗しても文章を返すだけなので、期待した返答かどうかを確かめる。 */
async function run(rcon: Rcon, command: string, expected: RegExp): Promise<string> {
  const reply = await rcon.send(command);
  if (!expected.test(reply)) throw new Error(`RCONのコマンドが失敗した: ${command} => ${reply}`);
  return reply;
}

/** 起動した直後に1回だけ行う設定。 */
export async function setUpWorld(rcon: Rcon): Promise<void> {
  for (const rule of [
    "advance_time",
    "advance_weather",
    "spawn_mobs",
    "spawn_wandering_traders",
    "spawn_patrols",
    "spawn_phantoms",
  ]) {
    await run(rcon, `gamerule ${rule} false`, /is now set to: false/);
  }
  // 草が広がって置いた土が草ブロックに変わるなど、自然な変化でテストが落ちないようにする。
  await run(rcon, "gamerule random_tick_speed 0", /is now set to: 0/);
  await run(rcon, "gamerule respawn_radius 0", /is now set to: 0/);
  await run(rcon, `setworldspawn 0 ${START.y} 0`, /Set the world spawn point/);
  const { min, max } = ARENA;
  await run(rcon, `forceload add ${min} ${min} ${max} ${max}`, /force loaded/);
  // 境界の中心は初めから原点にある。
  await run(rcon, `worldborder set ${max - min + 1}`, /Set the world border/);
  await resetWorld(rcon);
}

/** 地形、落ちているアイテム、Mob、時刻、天気を戻す。変わっていたブロックの数を返す。 */
export async function resetWorld(rcon: Rcon): Promise<number> {
  const { min, max, ground, top } = ARENA;
  let changed = 0;
  const fill = async (from: number, to: number, block: string) => {
    const layers = Math.floor(MAX_FILL_BLOCKS / (max - min + 1) ** 2);
    for (let y = to; y >= from; y -= layers) {
      const low = Math.max(from, y - layers + 1);
      const reply = await run(rcon, `fill ${min} ${low} ${min} ${max} ${y} ${max} ${block}`, /filled/);
      changed += Number(/filled (\d+)/.exec(reply)?.[1] ?? 0);
    }
  };
  await fill(ground + 1, top, "minecraft:air");
  await fill(ground, ground, "minecraft:grass_block");
  await fill(ground - 2, ground - 1, "minecraft:dirt");
  // ブロックが消えたときに落ちるアイテムも消すため、地形のあとに行う。
  await removeEntities(rcon);
  await run(rcon, "time set 1000", /1000 tick/);
  await run(rcon, "weather clear", /Set the weather to clear/);
  return changed;
}

/** 消したMobがアイテムを落とすので、何も残らなくなるまで繰り返す。 */
async function removeEntities(rcon: Rcon): Promise<void> {
  for (let i = 0; i < 30; i++) {
    const reply = await run(rcon, "kill @e[type=!minecraft:player]", /Killed|No entity was found/);
    if (/No entity/.test(reply)) return;
    await sleep(100);
  }
  throw new Error("アイテムやMobを消しきれなかった");
}

/** 位置、体力、空腹、持ち物、経験値、効果を戻し、戻ったことを確かめる。ボットが接続している間に呼ぶ。 */
export async function resetPlayer(
  rcon: Rcon,
  name: string,
  at: { x: number; y: number; z: number } = START,
): Promise<void> {
  const deadline = Date.now() + PLAYER_RESET_TIMEOUT_MS;
  let problem = "";
  do {
    // 死亡中は1回では戻らないので、戻るまで繰り返す。
    if (problem.startsWith("Fire")) await extinguish(rcon, name);
    for (const command of [
      `gamemode survival ${name}`,
      `spawnpoint ${name} ${Math.floor(at.x)} ${Math.floor(at.y)} ${Math.floor(at.z)}`,
      `tp ${name} ${at.x} ${at.y} ${at.z} 0 0`,
      `effect clear ${name}`,
      `clear ${name}`,
      `xp set ${name} 0 levels`,
      `xp set ${name} 0 points`,
      `effect give ${name} minecraft:instant_health 1 10`,
      `effect give ${name} minecraft:saturation 1 20`,
    ]) {
      await rcon.send(command);
    }
    await sleep(150);
    problem = await playerProblem(rcon, name, at);
    if (!problem) return;
    await sleep(350);
  } while (Date.now() < deadline);
  throw new Error(`${name}を元の状態に戻せなかった: ${problem}`);
}

/** 溶岩の火は自然に消えるまで15秒かかるので、範囲の上端に置いた水に入れて消す。 */
async function extinguish(rcon: Rcon, name: string): Promise<void> {
  const water = `0 ${ARENA.top} 0`;
  await rcon.send(`setblock ${water} minecraft:water`);
  await rcon.send(`tp ${name} 0.5 ${ARENA.top} 0.5`);
  await sleep(150);
  await rcon.send(`setblock ${water} minecraft:air`);
}

async function playerProblem(rcon: Rcon, name: string, at: { x: number; y: number; z: number }): Promise<string> {
  const get = async (key: string) => {
    const reply = await rcon.send(`data get entity ${name} ${key}`);
    return /entity data: (.*)$/s.exec(reply)?.[1] ?? reply;
  };
  const checks: [string, (value: string) => boolean][] = [
    ["Health", (v) => parseFloat(v) === FULL],
    ["foodLevel", (v) => parseInt(v, 10) === FULL],
    ["foodSaturationLevel", (v) => parseFloat(v) === FULL],
    ["Air", (v) => parseInt(v, 10) === 300],
    ["Fire", (v) => parseInt(v, 10) <= 0],
    ["Inventory", (v) => v === "[]"],
    ["XpLevel", (v) => parseInt(v, 10) === 0],
    [
      "Pos",
      (v) => {
        const pos = v.match(/-?\d+(\.\d+)?/g)?.map(Number) ?? [];
        return (
          pos.length === 3 && [at.x, at.y, at.z].every((want, i) => Math.abs(want - (pos[i] ?? Number.NaN)) < 0.01)
        );
      },
    ],
  ];
  for (const [key, ok] of checks) {
    const value = await get(key);
    if (!ok(value)) return `${key}が${value}`;
  }
  return "";
}
