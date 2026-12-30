import type { Bot } from "mineflayer";
import { z } from "zod";
import { dig } from "./dig.ts";

const coordinate = (name: string) => {
  const error = `${name}に、掘るブロックの座標を整数で渡してください。`;
  return z.int({ error }).describe(`掘るブロックの${name}座標。整数。`);
};

export const digTool = {
  name: "dig",
  description:
    "目から4.5ブロック以内の、ほかのブロックに隠れていないブロックを、手に持っている道具で掘る。最大5秒待って戻る。doneがfalseなら、まだ掘り続けている。同じ座標でもう一度呼ぶと、続きを待つ。次に呼ぶまでに掘り終わっていると、掘れるブロックがないというエラーになる。歩きながらでも掘れる。目から5.5ブロックを超えて離れると、掘るのをやめる。別の座標で呼ぶと、前のブロックを掘るのをやめ、進み具合は失われる。dropsがfalseなら、掘っても素材は落ちない。落ちた素材は、近くまで歩くと拾える。座標は整数で渡す。ブロックの座標は、その中の位置の小数を、負の数でも小さいほうへ切り捨てたものである。",
  args: z.object({ x: coordinate("x"), y: coordinate("y"), z: coordinate("z") }),
  run: (bot: Bot, { x, y, z }: { x: number; y: number; z: number }) => dig(bot, x, y, z),
};
