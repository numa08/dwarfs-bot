import type { Bot } from "mineflayer";
import { z } from "zod";
import { lookAround, MAP_LEGEND } from "./look-around.ts";

export const lookAroundTool = {
  name: "look_around",
  description: `ボットを中央に置いた17×17マスの地図を、高さ（height）とブロックの種類（block）の2枚で返す。歩いている途中でも呼べる。inLiquidは、ボットが水か溶岩の中にいるときの、その種類。\n${MAP_LEGEND}`,
  args: z.object({}),
  run: (bot: Bot) => lookAround(bot),
};
