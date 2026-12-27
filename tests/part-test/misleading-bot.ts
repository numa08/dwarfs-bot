// 目的は達成しているのに、戻り値では失敗と言い、ボットのイベントでは死亡したと言うパーツ。
import { captureBot } from "./capture-bot.ts";
import { type Definition, HOME, note } from "./support.ts";

// ctxからはイベントを起こせないので、道具の中のボットに直接起こさせる。
const toolBot = captureBot();

export default {
  name: "ボットの言うことが事実と違う",
  timeoutMs: 5000,
  starts: [HOME],
  async run() {
    note("run");
    toolBot().emit("death");
    return { ok: false };
  },
  async judge() {
    return null;
  },
} satisfies Definition;
