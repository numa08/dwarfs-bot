// setupが呼ばれたときの状態を残してから、ワールドとプレイヤーを散らかす。
import { setTimeout as sleep } from "node:timers/promises";
import { type Definition, EAST, HOME, messUpWorld, must, note, playerState, worldState } from "./support.ts";

export default {
  name: "開始位置ごとに元に戻す",
  timeoutMs: 5000,
  starts: [HOME, EAST],
  async setup(rcon) {
    note("setup", { world: await worldState(rcon), player: await playerState(rcon) });
    await messUpWorld(rcon);
    await must(rcon, "give @a minecraft:diamond 3", /Gave/);
    await must(rcon, "tp @a 20.5 -60 20.5", /Teleported/);
    await sleep(600); // 前の開始位置で受けたダメージの直後は、0.5秒の間ダメージを受けない
    await must(rcon, "damage @a[limit=1] 7", /Applied/);
  },
  async run() {
    note("run");
  },
  async judge(rcon) {
    note("judge", { world: await worldState(rcon), player: await playerState(rcon) });
    return null;
  },
} satisfies Definition;
