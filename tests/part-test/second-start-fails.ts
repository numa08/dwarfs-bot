// 3つの開始位置のうち、2つ目だけで達成できないパーツ。
import { type Definition, EAST, HOME, isPlayerNear, SOUTH } from "./support.ts";

export default {
  name: "2つ目の開始位置だけ失敗する",
  timeoutMs: 5000,
  starts: [HOME, EAST, SOUTH],
  async run() {},
  async judge(rcon) {
    return (await isPlayerNear(rcon, EAST)) ? "この位置では達成できない" : null;
  },
} satisfies Definition;
