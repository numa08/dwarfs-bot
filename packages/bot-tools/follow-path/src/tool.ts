import type { Bot } from "mineflayer";
import { z } from "zod";

const DIRECTIONS = ["north", "east", "south", "west"] as const;

export type PathLeg = {
  direction: (typeof DIRECTIONS)[number];
  /** その向きに続けて進むマス数。1以上の整数 */
  steps: number;
};

/** 通るマス。足が入るマスの座標で、どれも整数 */
export type PathPosition = { x: number; y: number; z: number };

/** ルートの最後のマスまで歩けた */
export type Arrived = "Arrived";

/**
 * 到着したらArrived。途中で止まったら、その理由を書いた日本語の文。
 *
 * 仮の関数。実装を別のファイルに書くときも、followPathと上の型は、このファイルからexportし続ける。
 * テストとpackage.jsonのexportsが、このファイルを指しているためである。
 */
export async function followPath(_bot: Bot, _legs: PathLeg[], _steps: PathPosition[]): Promise<Arrived | string> {
  throw new Error("followPathは未実装");
}

const legsError = "legsに、find_pathが返したlegsを、そのまま配列で渡してください。";
const directionError = `legsのdirectionに、向きを次のどれかで渡してください: ${DIRECTIONS.join("、")}。`;
const countError = "legsのstepsに、進むマス数を1以上の整数で渡してください。";
const stepsError = "stepsに、find_pathが返したstepsを、そのまま配列で渡してください。";

const coordinate = (name: string) => {
  const error = `stepsの${name}に、通るマスの座標を整数で渡してください。`;
  return z.int({ error }).describe(`足が入るマスの${name}座標。整数。`);
};

export const followPathTool = {
  name: "follow_path",
  description: [
    "find_pathが返したlegsとstepsを渡すと、そのとおりに歩き、着くか、進めなくなるまで待って戻る。",
    "着くとArrivedが返る。途中で止まると、代わりに、止まった理由と、いまいるマスの座標を書いた文が返る。迂回や、ルートの探し直しはしない。",
    "1回の移動が5分を超えるルートを渡してはならない。5分を超えると、ボットはワールドから退出させられる。平らな場所では1秒に約4マス進み、水の中などでは遅くなる。長いルートは、legsとstepsを同じ所で区切り、何回かに分けて渡す。",
    "ルートは、いまいるマスから始まっている必要がある。find_pathを呼んだあとに動いたなら、find_pathを呼び直す。",
    "扉は開けない。閉じた扉の手前で止まり、理由の文で扉の座標を伝える。扉を開けたあとは、find_pathを呼び直すか、いまのマスから残りのlegsとstepsを渡すと、続きを歩ける。",
    "ルートにある水と、ダメージを受ける高さの下りも、そのまま通る。体力は調べない。下りの大きさは、find_pathのmaxDropで分かる。",
    "水のマスで止まると、そのあと沈む。",
    "walkで歩いている途中に呼ぶと、エラーになる。",
  ].join("\n"),
  args: z.object({
    legs: z
      .array(
        z.object({
          direction: z.enum(DIRECTIONS, { error: directionError }).describe("進む向き。northは-z、eastは+xの向き。"),
          steps: z
            .int({ error: countError })
            .min(1, { error: countError })
            .describe("その向きに続けて進むマス数。1以上の整数。"),
        }),
        { error: legsError },
      )
      .describe("find_pathが返したlegs。stepsと同じ範囲を表すもの。"),
    steps: z
      .array(z.object({ x: coordinate("x"), y: coordinate("y"), z: coordinate("z") }), { error: stepsError })
      .describe("find_pathが返したsteps。通るマスを順に並べたもので、出発のマスは含まず、最後が目的地。"),
  }),
  run: (bot: Bot, { legs, steps }: { legs: PathLeg[]; steps: PathPosition[] }) => followPath(bot, legs, steps),
};
