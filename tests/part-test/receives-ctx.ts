// runが受け取ったものを調べて返すパーツ。
import { findLeak } from "../ctx/support.ts";
import { captureBot } from "./capture-bot.ts";
import { type Definition, HOME } from "./support.ts";

const toolBot = captureBot();

export default {
  name: "runが受け取るもの",
  timeoutMs: 10_000,
  starts: [HOME],
  async run(ctx, signal) {
    return {
      position: ctx.position(),
      attack: (await ctx.attack(0)).ok,
      leak: findLeak(ctx, toolBot()),
      signal: signal instanceof AbortSignal,
    };
  },
  async judge() {
    return null;
  },
} satisfies Definition;
