import type { Bot } from "mineflayer";
import { z } from "zod";
import { DIRECTIONS, type Direction, MAX_SECONDS, walk } from "./walk.ts";

const directionError = `directionに、向きを次のどれかで渡してください: ${DIRECTIONS.join("、")}。`;
const secondsError = `secondsに、歩く秒数を0以上${MAX_SECONDS}以下の数で渡してください。`;

export const walkTool = {
  name: "walk",
  description:
    "指定した向きへ、指定した秒数だけ歩き始める。呼ぶとすぐに戻り、歩き終わるのを待たない。平らな場所では、1秒に約4.3ブロック進む。歩いている途中でもう一度呼ぶと、新しい向きと秒数に置き換わる。1ブロックの段差は自動で上る。壁、水、溶岩、崖は避けない。進んだかどうかは返さないので、位置を読んで確かめること。",
  args: z.object({
    direction: z
      .enum(DIRECTIONS, { error: directionError })
      .describe("歩く向き。northは-z、eastは+xの向き。斜めは45度の向き。"),
    seconds: z
      .number({ error: secondsError })
      .min(0, { error: secondsError })
      .max(MAX_SECONDS, { error: secondsError })
      .describe(`歩く秒数。0〜${MAX_SECONDS}で、小数も使える。0を渡すと、すぐに止まる。`),
  }),
  run: (bot: Bot, { direction, seconds }: { direction: Direction; seconds: number }) => walk(bot, direction, seconds),
};
