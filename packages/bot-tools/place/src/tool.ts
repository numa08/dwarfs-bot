import type { Bot } from "mineflayer";
import { z } from "zod";

export type PlaceResult = {
  /** 置いたブロックの名前。`minecraft:`を除いたもの。例: "dirt" */
  block: string;
  /** 置いた座標 */
  x: number;
  y: number;
  z: number;
  /** 持ち物に残っている、置いたものと同じアイテムの個数。手に持っている分だけでなく、ほかの欄の分も含む */
  remaining: number;
};

export async function place(_bot: Bot, _x: number, _y: number, _z: number): Promise<PlaceResult> {
  throw new Error("未実装");
}

const coordinate = (name: string) => {
  const error = `${name}に、ブロックを置く場所の座標を整数で渡してください。`;
  return z.int({ error }).describe(`ブロックを置く場所の${name}座標。整数。`);
};

export const placeTool = {
  name: "place",
  description:
    "今手に持っているブロックを、指定した座標に1つ置く。持ち替えはしない。手に何も持っていないか、道具や食べ物など置けないものを持っていると、エラーになる。座標は、置く場所の座標で、整数で渡す。付ける相手のブロックの座標ではない。ブロックの座標は、その中の位置の小数を、負の数でも小さいほうへ切り捨てたものである。置く場所は、空いているか、水や草のように置き換わるもので、隣にブロックが必要である。空中には置けない。隣のブロックの、置く場所に向いた面が、目から4.5ブロック以内に見える必要がある。ボット自身や、ほかのプレイヤー、モブがいる場所には、当たり判定のあるブロックを置けない。歩きながらでも置ける。結果のblockは、置かれたブロックの名前で、手に持っていたアイテムと違う名前になることがある。たとえば、壁に付けたtorchはwall_torchになる。砂や砂利は、下に支えがなければ、置いたあとに落ちる。結果のremainingは、持ち物に残っている同じアイテムの個数で、手に持っていない分も含む。手に持っていた分を使い切ると、remainingが1以上でも手は空になる。",
  args: z.object({ x: coordinate("x"), y: coordinate("y"), z: coordinate("z") }),
  run: (bot: Bot, { x, y, z }: { x: number; y: number; z: number }) => place(bot, x, y, z),
};
