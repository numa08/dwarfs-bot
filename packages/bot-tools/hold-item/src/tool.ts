import type { Bot } from "mineflayer";
import { z } from "zod";
import { type HeldItem, holdItem } from "./hold-item.ts";

export { type HeldItem, holdItem };

const error = ({ input }: { input?: unknown }) =>
  `indexには、get_inventoryが返すインデックスのうち、9〜44の整数を渡してください。渡された値: ${input}`;

export const holdItemTool = {
  name: "hold_item",
  description:
    "持ち物にあるアイテムを、右手に持つ。digは、右手に持っている道具で掘る。indexには、get_inventoryが返すインデックスを渡す。名前では指定できない。同じ名前のものが複数あるときは、一覧を見て選ぶ。指定できるのは9から44で、9から35がメイン、36から44がホットバーである。身につけている防具と、左手の持ち物は指定できない。スロットが空なら、エラーになる。すでに持っているものを指定すると、そのまま成功する。メインのアイテムを持つと、ホットバーの1つのスロットと中身が入れ替わり、インデックスがずれる。続けて別のアイテムを指定する前に、get_inventoryで一覧を読み直す。countは手に持っているスロットだけの個数である。remainingDurabilityは壊れるまでの残りの耐久値で、nullは耐久値がないことを表す。",
  args: z.object({
    index: z
      .int({ error })
      .min(9, { error })
      .max(44, { error })
      .describe("手に持つアイテムの、get_inventoryが返すインデックス。9〜44の整数。"),
  }),
  run: (bot: Bot, { index }: { index: number }) => holdItem(bot, index),
};
