// 目的は達成しているのに、戻り値では失敗と言い、ボットのイベントでは死亡したと言うパーツ。
import { type Definition, HOME, note } from "./support.ts";

export default {
  name: "ボットの言うことが事実と違う",
  timeoutMs: 5000,
  starts: [HOME],
  async run(bot) {
    note("run");
    bot.emit("death");
    return { ok: false };
  },
  async judge() {
    return null;
  },
} satisfies Definition;
