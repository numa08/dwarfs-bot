// 何もしていないのに「成功した」と返すパーツ。
import { type Definition, HOME, must } from "./support.ts";

export default {
  name: "成功したと言うだけ",
  timeoutMs: 5000,
  starts: [HOME],
  async setup(rcon) {
    await must(rcon, "setblock 1 -60 0 minecraft:sand", /Changed the block/);
  },
  async run() {
    return { ok: true, message: "成功した" };
  },
  async judge(rcon) {
    return /Test passed/.test(await rcon.send("execute if block 1 -60 0 minecraft:air")) ? null : "砂を拾えない";
  },
} satisfies Definition;
