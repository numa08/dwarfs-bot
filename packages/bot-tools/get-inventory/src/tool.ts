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

const MAIN_START = 9;
const HOTBAR_START = 36;
const HOTBAR_END = 44;

type SlotItem = NonNullable<Bot["inventory"]["slots"][number]>;
type EnchantmentComponent = { data?: { enchantments?: { id: number; level: number }[] } };

/** サーバーから受け取り済みの持ち物を、待たずに返す。切断されたボットではエラーを投げる。 */
export function getInventory(bot: Bot): InventoryItem[] {
  // mineflayerは切断後も最後の持ち物を残すため、そのまま返すとまだ参加中と誤解される。
  if (bot._client.ended) {
    throw new Error("ボットはサーバーから切断されているため、持ち物を読めません。もう一度joinしてから呼んでください。");
  }

  const { slots } = bot.inventory;
  const heldIndex = HOTBAR_START + bot.quickBarSlot;
  const items: InventoryItem[] = [];

  for (let index = MAIN_START; index <= HOTBAR_END; index++) {
    const item = slots[index];
    if (!item) continue;
    items.push({
      index,
      name: item.name,
      count: item.count,
      held: index === heldIndex,
      remainingDurability: remainingDurability(item),
      enchantments: readEnchantments(bot, item),
    });
  }

  return items;
}

function remainingDurability(item: SlotItem): number | null {
  // 型定義上はnumberだが、耐久値のないアイテムでは実行時にundefinedになる。
  if (typeof item.maxDurability !== "number") return null;
  return item.maxDurability - (item.durabilityUsed ?? 0);
}

function readEnchantments(bot: Bot, item: SlotItem): Enchantment[] {
  // prismarine-itemのenchantsはstored_enchantmentsを読まないため、componentMapから直接読む。
  const components = (item as { componentMap?: Map<string, EnchantmentComponent> }).componentMap;
  const key = item.name === "enchanted_book" ? "stored_enchantments" : "enchantments";
  const list = components?.get(key)?.data?.enchantments ?? [];
  const enchantments: Enchantment[] = [];
  for (const { id, level } of list) {
    const name = bot.registry.enchantments[id]?.name;
    if (name !== undefined) enchantments.push({ name, level });
  }
  return enchantments;
}

export const getInventoryTool = {
  name: "get_inventory",
  description:
    "ボットの持ち物を、スロットごとに返す。同じ名前のアイテムも、スロットが違えば別々に返る。indexはスロットの番号で、9〜35がホットバー以外、36〜44がホットバーである。空のスロットは返らない。indexは、拾う、使う、持ち替えるなどすると変わることがある。番号を使う直前に、もう一度呼ぶ。heldがtrueのものを、今右手に持っている。1つもなければ、手は空である。remainingDurabilityは壊れるまでの残りの耐久値で、nullは耐久値がないことを表す。enchantmentsは、付いているエンチャントの名前とレベルである。エンチャントの本では、本に入っているものを表す。身につけている防具と、左手の持ち物は含まない。get_stateで読める。",
  args: z.object({}),
  run: (bot: Bot) => getInventory(bot),
};
