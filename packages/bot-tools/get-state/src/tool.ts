import type { Bot } from "mineflayer";
import { z } from "zod";
import { getState } from "./get-state.ts";

export const getStateTool = {
  name: "get_state",
  description:
    "ボットの状態を返す。死亡中か（dead）、位置（position）、体力（health、0〜20）、空腹度（food、0〜20で20が満腹）、持ち物（items）、防具（armor）、左手の持ち物（offHand）が分かる。",
  args: z.object({}),
  run: (bot: Bot) => getState(bot),
};
