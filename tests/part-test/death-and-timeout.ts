// 死亡した直後にイベントループを止め、上限を過ぎてから戻す。道具は、死亡と時間切れに同時に気づくことになる。
import { aborted, blockUntil, type Definition, die, giveDeadlyPotion, HOME } from "./support.ts";

const timeoutMs = 2000;

export default {
  name: "死亡と時間切れ",
  timeoutMs,
  starts: [HOME],
  setup: giveDeadlyPotion,
  async run(bot, signal) {
    const start = Date.now();
    await die(bot);
    blockUntil(start + timeoutMs + 200);
    await aborted(signal);
  },
  async judge() {
    return null;
  },
} satisfies Definition;
