// 目的は達成しているのに、中断を知らされるまで終わらないパーツ。
import { aborted, type Definition, HOME, note } from "./support.ts";

export default {
  name: "時間切れ",
  timeoutMs: 2000,
  starts: [HOME],
  async run(_ctx, signal) {
    note("run");
    await aborted(signal);
  },
  async judge() {
    return null;
  },
} satisfies Definition;
