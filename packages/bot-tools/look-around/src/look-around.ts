import type { Bot } from "mineflayer";

export type Surroundings = {
  /** 足が水か溶岩に入っているか、空中にいて真下が水か溶岩なら、その種類。それ以外はnull */
  inLiquid: "water" | "lava" | null;
  /** 高さの地図。18行で、最初の行は列の見出し */
  height: string[];
  /** ブロックの種類の地図。形はheightと同じ */
  block: string[];
  /** blockの記号とブロック名の対応。名前は`minecraft:`を除いたもの。例: { G: "grass_block" } */
  blocks: Record<string, string>;
};

/** 地図の向きと記号の説明。LLMへの説明文に、そのまま入れて使う */
export const MAP_LEGEND: string = "未実装";

/** ボットを中央に置いた17×17マスの地図を、受け取り済みの地形から作る。切断されたボットではエラーを投げる。 */
export function lookAround(_bot: Bot): Surroundings {
  throw new Error("未実装");
}
