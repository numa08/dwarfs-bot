// signalを無視して、いつまでも動き続けるパーツ。
import { setTimeout as sleep } from "node:timers/promises";
import { type Definition, HOME, note } from "./support.ts";

export default {
  name: "signalを無視する",
  timeoutMs: 2000,
  starts: [HOME],
  async run(bot) {
    note("run");
    for (;;) {
      bot.setControlState("jump", true);
      await sleep(100);
    }
  },
  async judge() {
    return null;
  },
} satisfies Definition;
