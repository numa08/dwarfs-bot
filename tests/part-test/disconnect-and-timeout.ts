// 切断した直後にイベントループを止め、上限を過ぎてから戻す。道具は、切断と時間切れに同時に気づくことになる。
import { aborted, blockUntil, type Definition, HOME, keepRcon, leave } from "./support.ts";

const timeoutMs = 2000;

export default {
  name: "切断と時間切れ",
  timeoutMs,
  starts: [HOME],
  setup: keepRcon,
  async run(_ctx, signal) {
    const start = Date.now();
    await leave();
    blockUntil(start + timeoutMs + 200);
    await aborted(signal);
  },
  async judge() {
    return null;
  },
} satisfies Definition;
