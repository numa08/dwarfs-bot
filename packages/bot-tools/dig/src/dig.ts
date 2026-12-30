import type { Bot } from "mineflayer";

export type DigResult = {
  /** 掘っているブロックの名前。`minecraft:`を除いたもの。例: "stone" */
  block: string;
  /** 掘り終わったか。サーバーが、そのブロックがなくなったと知らせたときだけtrue */
  done: boolean;
  /** 掘り終わるまでの残りの秒数。小数第1位まで。掘り終わっていれば0 */
  remainingSeconds: number;
  /** 今の道具で掘ると、素材が落ちる見込みか。ガラスのように、もともと落ちないブロックはfalse */
  drops: boolean;
};

export async function dig(_bot: Bot, _x: number, _y: number, _z: number): Promise<DigResult> {
  throw new Error("未実装");
}
