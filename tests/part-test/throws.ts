// 目的は達成しているのに、例外で終わるパーツ。
import { type Definition, HOME } from "./support.ts";

export default {
  name: "例外で終わる",
  timeoutMs: 5000,
  starts: [HOME],
  async run() {
    throw new Error("わざと投げた例外");
  },
  async judge() {
    return null;
  },
} satisfies Definition;
