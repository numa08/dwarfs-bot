import type { Bot } from "mineflayer";
import { z } from "zod";

export type CraftResult = {
  /** 作ったアイテムの名前。`minecraft:`を除いたもの。例: "stick" */
  item: string;
  /** 実際に作った個数。頼んだ個数より多いことがある */
  count: number;
};

/** 持ち物にある材料から、指定されたアイテムをボットに作らせる。 */
export function craft(_bot: Bot, _item: string, _count: number, _ingredients: string[]): Promise<CraftResult> {
  throw new Error("未実装");
}

const countError = ({ input }: { input?: unknown }) =>
  `countには、ほしい完成品の個数を、1以上の整数で渡してください。渡された値: ${input}`;
const ingredientsError = "ingredientsには、使う材料の名前の一覧を、文字列の配列で渡してください。";

export const craftTool = {
  name: "craft",
  description:
    '持ち物の材料から、アイテムを作る。countは作る回数ではなく、ほしい完成品の個数である。1回で複数できるものは、頼んだ個数より多くできることがある。結果のcountは、実際に作った個数である。ingredientsには、使う材料の名前を過不足なく渡す。同じ材料を何個使うときも、名前は1回だけ書く。例: 木のツルハシは["oak_planks", "stick"]。材料が違っていれば、何も作らず、そのアイテムのレシピをエラーで伝える。足りない中間の材料は、自動では作らない。3×3が必要なものは、目から4.5ブロック以内の一番近い作業台を、自動で使う。なければエラーになる。しゃがんでいると使えない。作業台を使うときは、そちらを向く。歩いている途中に呼ぶと、進む方向が変わる。持ち物に空きが足りないと、作らずにエラーになる。一度に作れるのは64回までである。3×3は1回に約0.6秒かかるので、64回で約40秒になる。作っている間にholdItemを呼ぶと、両方が失敗することがある。左手の持ち物は、材料に使わない。同じ名前の材料が複数あるとき、どれを使うかは選べない。途中で失敗すると、エラーが返るまで20秒から40秒ほどかかる。すでにできた分は持ち物に残り、その個数をエラーで伝える。',
  args: z.object({
    item: z
      .string({ error: "itemには、作るアイテムの名前を文字列で渡してください。" })
      .describe("作るアイテムの名前。minecraft:は付けない。例: stick"),
    count: z.int({ error: countError }).min(1, { error: countError }).describe("ほしい完成品の個数。1以上の整数。"),
    ingredients: z
      .array(z.string({ error: ingredientsError }), { error: ingredientsError })
      .describe(
        '使う材料の名前の一覧。過不足なく、1つの名前は1回だけ書く。順番は問わない。例: ["oak_planks", "stick"]',
      ),
  }),
  run: (bot: Bot, { item, count, ingredients }: { item: string; count: number; ingredients: string[] }) =>
    craft(bot, item, count, ingredients),
};
