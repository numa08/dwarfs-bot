import type { Bot } from "mineflayer";
import { z } from "zod";

export type Direction = "north" | "northeast" | "east" | "southeast" | "south" | "southwest" | "west" | "northwest";

export type FoundEntity = {
  /** 一致した名前。引数のnameと同じ文字列。例: "cow" */
  name: string;
  /** エンティティがいるマスの座標。整数 */
  x: number;
  y: number;
  z: number;
  /** ボットのマスからの直線距離（ブロック）。小数第1位まで */
  distance: number;
  /** ボットから見た水平の方向。真上、真下、ボットと同じマスならnull */
  direction: Direction | null;
};

export function findEntities(
  _bot: Bot,
  _name: string,
  _options: { maxDistance?: number; maxCount?: number } = {},
): FoundEntity[] {
  throw new Error("未実装");
}

const DISTANCE_ERROR = "maxDistanceには、1〜64の数を渡してください。";
const COUNT_ERROR = "maxCountには、1〜100の整数を渡してください。";

export const findEntitiesTool = {
  name: "find_entities",
  description:
    "指定した名前のエンティティ（プレイヤー、モブ、落ちているアイテムなど）をボットの周りから探し、いるマスの座標、距離、方向を近い順に返す。ボットは動かない。プレイヤーはプレイヤー名、落ちているアイテムはdiamondのようなアイテム名、モブなどはcowのような種類の名前で探す。minecraft:は付けない。大文字と小文字も含めて、完全に一致するものだけを探す。itemやplayerと渡しても、落ちているアイテムやプレイヤーの一覧にはならない。同じ名前のアイテムとエンティティがあるときは、両方が返り、区別は付かない。空の配列は、範囲内の受け取り済みのエンティティに、その名前のものがないことを表す。名前が間違っているときも、空の配列になる。参加や復活の直後は、まだ届いていないだけのことがある。maxDistanceは探す距離の上限で、1〜64の数。省略すると32。maxCountは返す件数の上限で、1〜100の整数。省略すると10。壁の向こうや地中にいるものも返る。そこまで行けるか、見えるかは調べていない。座標、距離、方向は、呼んだ瞬間のものである。モブやプレイヤーは移動するため、座標はすぐ古くなる。今の位置を知るには、もう一度呼ぶ。同じ名前の個体が複数いると、前に見つけたのと同じ個体かどうかは区別できない。落ちているアイテムは、まとまりごとに1件返る。個数は分からない。距離は、上下の差も含む直線距離である。方向は水平の方向で、nullは真上、真下、ボットと同じマスを表す。",
  args: z.object({
    name: z
      .string({ error: "nameに、探すエンティティの名前を文字列で渡してください。" })
      .describe(
        "探すエンティティの名前。プレイヤー名、アイテム名（例: diamond）、種類の名前（例: cow）のどれか。minecraft:を付けない。",
      ),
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
    findEntities(bot, name, options),
};
