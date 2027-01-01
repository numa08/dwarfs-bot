import type { Bot } from "mineflayer";
import { z } from "zod";

export type HeldItem = {
  /** 手に持っているアイテムの名前。`minecraft:`を除いたもの。例: "iron_pickaxe" */
  item: string;
  /** 手に持っているスロットの個数。ほかのスロットにある同じアイテムは含めない */
  count: number;
  /** 壊れるまでの残りの耐久値。耐久値のないアイテムはnull */
  remainingDurability: number | null;
};

export function holdItem(_bot: Bot, _index: number): Promise<HeldItem> {
  throw new Error("未実装");
}

const error = ({ input }: { input?: unknown }) =>
  `indexには、getInventoryが返すインデックスのうち、9〜44の整数を渡してください。渡された値: ${input}`;

export const holdItemTool = {
  name: "hold_item",
  description:
    "持ち物にあるアイテムを、右手に持つ。digは、右手に持っている道具で掘る。indexには、getInventoryが返すインデックスを渡す。名前では指定できない。同じ名前のものが複数あるときは、一覧を見て選ぶ。指定できるのは9から44で、9から35がメイン、36から44がホットバーである。身につけている防具と、左手の持ち物は指定できない。スロットが空なら、エラーになる。すでに持っているものを指定すると、そのまま成功する。メインのアイテムを持つと、ホットバーの1つのスロットと中身が入れ替わり、インデックスがずれる。続けて別のアイテムを指定する前に、getInventoryで一覧を読み直す。countは手に持っているスロットだけの個数である。remainingDurabilityは壊れるまでの残りの耐久値で、nullは耐久値がないことを表す。",
  args: z.object({
    index: z
      .int({ error })
      .min(9, { error })
      .max(44, { error })
      .describe("手に持つアイテムの、getInventoryが返すインデックス。9〜44の整数。"),
  }),
  run: (bot: Bot, { index }: { index: number }) => holdItem(bot, index),
};
