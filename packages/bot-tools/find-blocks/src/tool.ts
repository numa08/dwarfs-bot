import type { Bot } from "mineflayer";
import { z } from "zod";

export type Direction = "north" | "northeast" | "east" | "southeast" | "south" | "southwest" | "west" | "northwest";

export type FoundBlock = {
  /** ブロック名。`minecraft:`を除いたもの。例: "oak_log" */
  name: string;
  /** ブロックの座標。整数。2マスを使うブロックでは、代表のマスの座標 */
  x: number;
  y: number;
  z: number;
  /** ボットのマスからの直線距離（ブロック）。小数第1位まで */
  distance: number;
  /** ボットから見た水平の方向。真上、真下、ボットと同じマスならnull */
  direction: Direction | null;
};

export function findBlocks(
  _bot: Bot,
  _name: string,
  _options: { maxDistance?: number; maxCount?: number } = {},
): FoundBlock[] {
  throw new Error("未実装");
}

const DISTANCE_ERROR = "maxDistanceには、1〜64の数を渡してください。";
const COUNT_ERROR = "maxCountには、1〜100の整数を渡してください。";

export const findBlocksTool = {
  name: "find_blocks",
  description:
    "指定した名前のブロックをボットの周りから探し、座標、距離、方向を近い順に返す。ボットは動かない。名前は、oak_logやred_bedのように、minecraft:を付けずに渡す。完全に一致するものだけを探す。空の配列は、範囲内の受け取り済みの地形に、その名前のブロックがないことを表す。名前が間違っているときも、空の配列になる。maxDistanceは探す距離の上限で、1〜64の数。省略すると32。maxCountは返す件数の上限で、1〜100の整数。省略すると10。壁の向こうや地中のブロックも返る。そこまで行けるか、見えるかは調べていない。ベッド、扉、2つつながったチェストなど、2マスを使うブロックは、1つにつき1件返る。座標は、扉なら下、ベッドとチェストなら西か北のマスを表す。片方のマスだけが範囲内のときは、距離がmaxDistanceを1ブロックまで超えることがある。距離は、上下の差も含む直線距離である。方向は水平の方向で、nullは真上、真下、ボットと同じマスを表す。",
  args: z.object({
    name: z
      .string({ error: "nameに、探すブロックの名前を文字列で渡してください。" })
      .describe("探すブロックの名前。minecraft:を付けない。例: oak_log"),
    maxDistance: z
      .number({ error: DISTANCE_ERROR })
      .min(1, { error: DISTANCE_ERROR })
      .max(64, { error: DISTANCE_ERROR })
      .optional()
      .describe("探す距離の上限。1〜64の数。小数も使える。省略すると32。"),
    maxCount: z
      .int({ error: COUNT_ERROR })
      .min(1, { error: COUNT_ERROR })
      .max(100, { error: COUNT_ERROR })
      .optional()
      .describe("返す件数の上限。1〜100の整数。省略すると10。"),
  }),
  run: (bot: Bot, { name, ...options }: { name: string; maxDistance?: number; maxCount?: number }) =>
    findBlocks(bot, name, options),
};
