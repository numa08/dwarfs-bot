// 接続できないときに使う。setup、run、judgeのどれかが呼ばれたら、証拠が残る。
import { type Definition, HOME, note } from "./support.ts";

export default {
  name: "接続できないとき",
  timeoutMs: 2000,
  starts: [HOME],
  async setup() {
    note("setup");
  },
  async run() {
    note("run");
  },
  async judge() {
    note("judge");
    return null;
  },
} satisfies Definition;
