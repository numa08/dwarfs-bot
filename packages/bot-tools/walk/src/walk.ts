import type { Bot } from "mineflayer";
import { shouldJump } from "./jump.ts";

export const DIRECTIONS = [
  "north",
  "northeast",
  "east",
  "southeast",
  "south",
  "southwest",
  "west",
  "northwest",
] as const;
export type Direction = (typeof DIRECTIONS)[number];

/** 1回の呼び出しで歩ける最長の秒数。 */
export const MAX_SECONDS = 10;

/** 歩いているボットと、その歩行をやめる関数。 */
const walking = new WeakMap<Bot, () => void>();

/** 指定した向きへ、指定した秒数だけ歩き始め、歩き終わるのを待たずに戻る。0秒なら、すぐに止まる。 */
export function walk(bot: Bot, direction: Direction, seconds: number): void {
  if (!DIRECTIONS.includes(direction)) {
    throw new Error(
      `directionが正しくない: ${direction}。次のどれかを渡して、もう一度呼ぶこと: ${DIRECTIONS.join("、")}。`,
    );
  }
  if (typeof seconds !== "number" || !(seconds >= 0 && seconds <= MAX_SECONDS)) {
    throw new Error(`secondsが正しくない: ${seconds}。0以上${MAX_SECONDS}以下の数を渡して、もう一度呼ぶこと。`);
  }
  if (bot._client.ended) {
    throw new Error("ボットはサーバーから切断されているため、歩けない。もう一度joinしてから呼ぶこと。");
  }
  // bot.isAliveは、ディメンションを移動しただけでもfalseになる。
  if (bot.health <= 0) {
    throw new Error("ボットは死亡しているため、歩けない。復活を待ってから呼ぶこと。");
  }

  walking.get(bot)?.();
  // mineflayerのyawは、北が0で、反時計回りに増える。
  const yaw = (-DIRECTIONS.indexOf(direction) * Math.PI) / 4;
  void bot.look(yaw, 0, true);
  if (seconds > 0) start(bot, yaw, seconds);
}

function start(bot: Bot, yaw: number, seconds: number): void {
  const onTick = () => bot.setControlState("jump", shouldJump(bot, yaw));
  // deathイベントは、ディメンションを移動した直後の死亡では出ない。
  const onHealth = () => {
    if (bot.health <= 0) stop();
  };
  const stop = () => {
    clearTimeout(timer);
    bot.removeListener("physicsTick", onTick);
    bot.removeListener("health", onHealth);
    bot.removeListener("end", stop);
    walking.delete(bot);
    bot.setControlState("forward", false);
    bot.setControlState("jump", false);
    // 跳ぶ操作を解除しても、mineflayerに予約が残っていると、次のtickで跳ぶ。
    (bot as Bot & { jumpQueued: boolean }).jumpQueued = false;
  };
  const timer = setTimeout(stop, seconds * 1_000);
  bot.on("physicsTick", onTick);
  bot.on("health", onHealth);
  bot.on("end", stop);
  walking.set(bot, stop);
  bot.setControlState("forward", true);
}
