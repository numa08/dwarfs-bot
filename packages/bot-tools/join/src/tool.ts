import { z } from "zod";
import { join } from "./join.ts";

export const joinTool = {
  name: "join",
  description: "ボットをMinecraftのワールドに参加させる。",
  args: z.object({
    bot_id: z
      .string({ error: "bot_idに、自分に割り当てられたボットの名前を文字列で渡してください。" })
      .describe(
        "自分に割り当てられたボットの名前。分からなければ、推測せずに依頼した人に確かめる。大文字と小文字を区別する。",
      ),
  }),
  run: (server: { host: string; port: number }, { bot_id }: { bot_id: string }) =>
    join({ ...server, username: bot_id }),
};
