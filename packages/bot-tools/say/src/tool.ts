import type { Bot } from "mineflayer";
import { z } from "zod";
import { say } from "./say.ts";

export const sayTool = {
  name: "say",
  description: "ゲーム内のチャットで発言する。",
  args: z.object({
    text: z
      .string({ error: "textに、発言する文章を文字列で渡してください。" })
      .describe("発言する文章。改行と256文字ごとに分けて送る。「/」で始まるコマンドは送れない。"),
  }),
  run: (bot: Bot, { text }: { text: string }) => say(bot, text),
};
