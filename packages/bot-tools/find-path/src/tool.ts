import type { Bot } from "mineflayer";
import { z } from "zod";

export type PathStep = {
  /** 足が入るマスの座標。整数 */
  x: number;
  y: number;
  z: number;
  /** このマスに入る前に必要な操作。閉じた扉かフェンスゲートを開けるなら"open-door"。なければnull */
  action: "open-door" | null;
};

export type PathLeg = {
  direction: "north" | "east" | "south" | "west";
  /** その向きに続けて進むマス数 */
  steps: number;
};

export type FindPathResult =
  | {
      found: true;
      /** 通るマス。出発のマスは含まず、最後が目的地 */
      steps: PathStep[];
      /** stepsを、同じ向きに続く区間ごとにまとめたもの */
      legs: PathLeg[];
      /** 道のりの長さ（マス数）。stepsの要素の数と同じ */
      length: number;
      /** 1回で下りる段数のうち、一番大きいもの。下りがなければ0 */
      maxDrop: number;
    }
  | { found: false; reason: string };

/**
 * 仮の関数。実装を別のファイルに書くときも、findPathと上の型は、このファイルからexportし続ける。
 * テストとpackage.jsonのexportsが、このファイルを指しているためである。
 */
export function findPath(
  _bot: Bot,
  _x: number,
  _y: number,
  _z: number,
  _options: { maxDistance?: number } = {},
): FindPathResult {
  throw new Error("findPathは未実装");
}

const MIN_DISTANCE = 1;
const MAX_DISTANCE = 128;
const DEFAULT_DISTANCE = 64;

const coordinate = (name: string) => {
  const error = `${name}に、目的地の座標を整数で渡してください。`;
  return z.int({ error }).describe(`目的地に立ったときに足が入るマスの${name}座標。整数。`);
};
const distanceError = `maxDistanceに、直線距離の上限を${MIN_DISTANCE}以上${MAX_DISTANCE}以下の数で渡してください。`;

export const findPathTool = {
  name: "find_path",
  description: [
    "現在地から目的地まで歩いて行けるルートを探して返す。ボットは動かない。",
    "目的地は、立ったときに足が入るマスの整数の座標で渡す。普通の地面なら、地面のブロックの1つ上である。ブロックの中や空中を渡すと、ルートは返らない。",
    "actionがopen-doorのマスは、入る前に扉かフェンスゲートを開ける必要がある。",
    "maxDropは、1回で下りる段数のうち一番大きいもの。1以下なら、段差の点では同じ道を戻れる。ただし、水面より0.2ブロックを超えて高い岸から水に入ったときは、同じ場所からは上がれない。2以上なら、同じ場所からは上って戻れない。4以上なら、落下のダメージを受けることがある。落ちる先が水なら、段数は水面まで数えるが、ダメージはない。22より大きくなることはない。ただし、この上限は、下りるたびに体力が満タンであることを前提にしている。体力が減っているときや、ダメージのある下りが何回もあるときは、死亡することがある。ボットの体力と、ルート全体で受けるダメージの合計は調べない。",
    "ルートは水を通ることがある。地形を掘ったり、ブロックを置いたりして通るルートは探さない。装備の効果は考えない。",
    `maxDistanceは、目的地までの直線距離の上限で、${MIN_DISTANCE}〜${MAX_DISTANCE}。省略すると${DEFAULT_DISTANCE}。`,
  ].join("\n"),
  args: z.object({
    x: coordinate("x"),
    y: coordinate("y"),
    z: coordinate("z"),
    maxDistance: z
      .number({ error: distanceError })
      .min(MIN_DISTANCE, { error: distanceError })
      .max(MAX_DISTANCE, { error: distanceError })
      .optional()
      .describe(`目的地までの直線距離の上限。${MIN_DISTANCE}〜${MAX_DISTANCE}。省略すると${DEFAULT_DISTANCE}。`),
  }),
  run: (bot: Bot, { x, y, z, maxDistance }: { x: number; y: number; z: number; maxDistance?: number | undefined }) =>
    findPath(bot, x, y, z, maxDistance === undefined ? {} : { maxDistance }),
};
