import type { Bot } from "mineflayer";
import { z } from "zod";
import { type UseDoorResult, useDoor } from "./use-door.ts";

export { type UseDoorResult, useDoor };

const coordinate = (name: string) => {
  const error = `${name}に、扉かフェンスゲートの座標を整数で渡してください。`;
  return z.int({ error }).describe(`扉かフェンスゲートの${name}座標。整数。`);
};

export const useDoorTool = {
  name: "use_door",
  description: [
    "目から4.5ブロック以内の、ほかのブロックに隠れていない扉かフェンスゲートを、1つ開けるか閉める。",
    "openは、trueで開け、falseで閉め、省略すると今と逆にする。すでに指定した状態なら、何もせずに成功する。",
    "座標は整数で渡す。扉は、上下どちらの半分の座標でもよい。返る座標は、扉なら下半分のものである。",
    "木の扉、銅の扉、フェンスゲートを開閉できる。鉄の扉とトラップドアは開閉できない。",
    "両開きの扉は、指定した1枚だけが動く。",
    "歩きながらでも使える。",
  ].join("\n"),
  args: z.object({
    x: coordinate("x"),
    y: coordinate("y"),
    z: coordinate("z"),
    open: z
      .boolean({ error: "openには、開けるならtrue、閉めるならfalseを渡してください。省略すると、今と逆にします。" })
      .optional()
      .describe("trueで開け、falseで閉める。省略すると今と逆にする。"),
  }),
  run: (bot: Bot, { x, y, z, open }: { x: number; y: number; z: number; open?: boolean | undefined }) =>
    useDoor(bot, x, y, z, open),
};
