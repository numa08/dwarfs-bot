import type { Bot } from "mineflayer";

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

/** 指定した向きへ、指定した秒数だけ歩き始め、歩き終わるのを待たずに戻る。0秒なら、すぐに止まる。 */
export function walk(_bot: Bot, _direction: Direction, _seconds: number): void {
  throw new Error("未実装");
}
