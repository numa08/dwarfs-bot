import type { Bot } from "mineflayer";
import { z } from "zod";

export type Enchantment = {
  /** `minecraft:`を除いたエンチャント名。例: "silk_touch" */
  name: string;
  level: number;
};

export type InventoryItem = {
  /** アイテムが入っているスロットの番号。9〜44 */
  index: number;
  /** `minecraft:`を除いたアイテム名。例: "iron_pickaxe" */
  name: string;
  /** このスロットの個数。ほかのスロットにある同じアイテムは含めない */
  count: number;
  /** 今、右手に持っていればtrue */
  held: boolean;
  /** 壊れるまでの残りの耐久値。耐久値のないアイテムはnull */
  remainingDurability: number | null;
  /** 付いているエンチャント。なければ空の配列 */
  enchantments: Enchantment[];
};

export function getInventory(_bot: Bot): InventoryItem[] {
  throw new Error("未実装");
}

export const getInventoryTool = {
  name: "get_inventory",
  description:
    "ボットの持ち物を、スロットごとに返す。同じ名前のアイテムも、スロットが違えば別々に返る。indexはスロットの番号で、9〜35がホットバー以外、36〜44がホットバーである。空のスロットは返らない。indexは、拾う、使う、持ち替えるなどすると変わることがある。番号を使う直前に、もう一度呼ぶ。heldがtrueのものを、今右手に持っている。1つもなければ、手は空である。remainingDurabilityは壊れるまでの残りの耐久値で、nullは耐久値がないことを表す。enchantmentsは、付いているエンチャントの名前とレベルである。エンチャントの本では、本に入っているものを表す。身につけている防具と、左手の持ち物は含まない。get_stateで読める。",
  args: z.object({}),
  run: (bot: Bot) => getInventory(bot),
};
