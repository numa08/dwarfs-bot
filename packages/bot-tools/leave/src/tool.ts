import type { Bot } from "mineflayer";
import { z } from "zod";
import { leave } from "./leave.ts";

export const leaveTool = {
  name: "leave",
  description: "ボットをワールドから退出させる。",
  args: z.object({}),
  run: (bot: Bot) => leave(bot),
};
