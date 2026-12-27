// パーツが終わって少したってから、達成がサーバーに反映される場合をまねる。
// bot.digの遅れは毎回違うので、パーツが終わってからの時間で決めて、毎回同じように遅らせる。
import { type Definition, HOME, note, readEvidence } from "./support.ts";

const DELAY_MS = 300;

export default {
  name: "反映が遅れる",
  timeoutMs: 5000,
  starts: [HOME],
  async run() {
    note("run-end");
  },
  async judge() {
    const end = readEvidence().find(({ event }) => event === "run-end");
    return end && Date.now() - end.at >= DELAY_MS ? null : "まだ反映されていない";
  },
} satisfies Definition;
