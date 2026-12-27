// tests/part-test.test.ts と、そこから使う定義ファイルに共通の処理。
import fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { Bot } from "mineflayer";
import type { Rcon } from "../../src/rcon.ts";

export type Position = { x: number; y: number; z: number };

/** GOAL.mdの「使い方」に書かれた、定義ファイルの形。 */
export type Definition = {
  name: string;
  timeoutMs: number;
  starts: Position[];
  setup?(rcon: Rcon): Promise<void>;
  run(bot: Bot, signal: AbortSignal): Promise<unknown>;
  judge(rcon: Rcon): Promise<string | null>;
};

export type PlayerState = { health: string; inventory: string; position: number[] };

export type Evidence = { event: string; at: number; [key: string]: unknown };

/** 定義ファイルの中で起きたことを書くファイルの場所を、子プロセスへ渡す環境変数。 */
export const EVIDENCE_ENV = "PART_TEST_EVIDENCE";

export const HOME: Position = { x: 0.5, y: -60, z: 0.5 };
export const EAST: Position = { x: 12.5, y: -60, z: 0.5 };
export const SOUTH: Position = { x: 0.5, y: -60, z: 12.5 };

/** 定義ファイルの中で起きたことを、時刻とともに残す。 */
export function note(event: string, data: Record<string, unknown> = {}): void {
  const file = process.env[EVIDENCE_ENV];
  if (!file) throw new Error(`環境変数${EVIDENCE_ENV}がない`);
  fs.appendFileSync(file, `${JSON.stringify({ event, at: Date.now(), ...data })}\n`);
}

export function readEvidence(file = process.env[EVIDENCE_ENV] ?? ""): Evidence[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** RCONは失敗しても文章を返すだけなので、わざと起こす操作が効いたかを返答で確かめる。 */
export async function must(rcon: Rcon, command: string, expected: RegExp): Promise<string> {
  const reply = await rcon.send(command);
  if (!expected.test(reply)) throw new Error(`テストの準備に失敗した: ${command} => ${reply}`);
  return reply;
}

// runの中では、死亡も切断もボットの操作で起こし、RCONには接続しない。
// サーバーは2つの接続から同時にコマンドが来ると返答を混ぜることがあり、道具が受け取る返答も壊してしまうため。

/** dieで使う、即死するポーションを持たせる。setupで呼ぶ。 */
export async function giveDeadlyPotion(rcon: Rcon): Promise<void> {
  const effect = "{id:instant_damage,amplifier:10,duration:1}";
  await must(
    rcon,
    `item replace entity @a weapon.mainhand with splash_potion[potion_contents={custom_effects:[${effect}]}]`,
    /Replaced/,
  );
}

function waitFor(bot: Bot, event: "death" | "end"): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`テストの準備に失敗した: ${event}が起きない`)), 3000);
    bot.once(event, () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** 持っているポーションを足元に投げて死亡する。 */
export async function die(bot: Bot): Promise<void> {
  // setupで持たせた直後は、まだボットに伝わっていないことがある。
  for (let i = 0; i < 40 && bot.heldItem?.name !== "splash_potion"; i++) await sleep(50);
  const died = waitFor(bot, "death");
  await bot.look(0, -Math.PI / 2, true);
  bot.activateItem();
  await died;
  note("died");
}

export async function leave(bot: Bot): Promise<void> {
  const left = waitFor(bot, "end");
  bot.quit();
  await left;
  note("left");
}

/** 切断してからサーバーの一覧から消えるまで少し遅れるので、消えるのを待つ。 */
export async function waitUntilNoPlayer(rcon: Rcon): Promise<void> {
  for (let i = 0; i < 50; i++) {
    if (/There are 0 /.test(await rcon.send("list"))) return;
    await sleep(100);
  }
  throw new Error("プレイヤーがサーバーに残っている");
}

/** 同期処理でイベントループを止める。道具からは、この間に起きたことが同時に起きたように見える。 */
export function blockUntil(time: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, time - Date.now()));
}

export async function isPlayerNear(rcon: Rcon, { x, y, z }: Position): Promise<boolean> {
  return /Test passed/.test(await rcon.send(`execute positioned ${x} ${y} ${z} if entity @a[distance=..3]`));
}

/** signalの中断を待ち、中断を知らせた時刻を残す。 */
export function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      note("aborted");
      resolve();
    };
    if (signal.aborted) done();
    else signal.addEventListener("abort", done, { once: true });
  });
}

/** 散らかす前と後を比べるための、ワールドの状態。 */
export async function worldState(rcon: Rcon): Promise<Record<string, string>> {
  const state: Record<string, string> = {};
  for (const command of [
    "execute if block 3 -60 3 minecraft:air",
    "execute if block 5 -61 5 minecraft:grass_block",
    "execute if entity @e[type=!minecraft:player]",
    "time query day",
  ]) {
    // giveは拾う演出のためにアイテムを一瞬出すので、Mobやアイテムの数は比べず、有無だけを比べる。
    state[command] = (await rcon.send(command)).replace(/\. Count: \d+$/, "");
  }
  return state;
}

export async function messUpWorld(rcon: Rcon): Promise<void> {
  await must(rcon, "setblock 3 -60 3 minecraft:oak_planks", /Changed the block/);
  await must(rcon, "setblock 5 -61 5 minecraft:stone", /Changed the block/);
  await must(rcon, "summon minecraft:pig 6 -60 6", /Summoned/);
  await must(rcon, "time set 14000", /14000/);
}

export async function playerState(rcon: Rcon): Promise<PlayerState> {
  const get = async (key: string) => {
    const reply = await rcon.send(`data get entity @a[limit=1] ${key}`);
    return /entity data: (.*)$/s.exec(reply)?.[1] ?? reply;
  };
  return {
    health: await get("Health"),
    inventory: await get("Inventory"),
    position: ((await get("Pos")).match(/-?\d+(\.\d+)?/g) ?? []).map(Number),
  };
}
