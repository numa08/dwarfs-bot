import type { Bot } from "mineflayer";

export type ItemCount = {
  /** `minecraft:`を除いたアイテム名。例: "stone" */
  name: string;
  count: number;
};

export type BotState = {
  /** 死亡していて、まだ復活していなければtrue */
  dead: boolean;
  position: { x: number; y: number; z: number };
  /** 0〜20。20で満タン */
  health: number;
  /** 0〜20。20で満腹 */
  food: number;
  /** 防具と左手を除く持ち物。同じ名前のアイテムは個数を合計する */
  items: ItemCount[];
  /** 身につけている防具のアイテム名。なければnull */
  armor: { head: string | null; chest: string | null; legs: string | null; feet: string | null };
  /** 左手の持ち物。なければnull */
  offHand: ItemCount | null;
};

/** サーバーから受け取り済みのボットの状態を、待たずに返す。切断されたボットではエラーを投げる。 */
export function getState(bot: Bot): BotState {
  // mineflayerは切断後も最後の値を残すので、そのまま返すと、まだワールドにいるように見える。
  if (bot._client.ended) {
    throw new Error("ボットはサーバーから切断されているため、状態を読めない。もう一度joinしてから呼ぶこと。");
  }

  const { slots } = bot.inventory;
  const { x, y, z } = bot.entity.position;
  const offHand = slots[45];
  return {
    // bot.isAliveは、ディメンションを移動しただけでもfalseになる。
    dead: bot.health <= 0,
    position: { x: floorTo2(x), y: floorTo2(y), z: floorTo2(z) },
    health: Math.round(bot.health * 10) / 10,
    food: bot.food,
    items: sumByName(slots.slice(9, 45)),
    armor: {
      head: slots[5]?.name ?? null,
      chest: slots[6]?.name ?? null,
      legs: slots[7]?.name ?? null,
      feet: slots[8]?.name ?? null,
    },
    offHand: offHand ? { name: offHand.name, count: offHand.count } : null,
  };
}

/** 四捨五入すると、9.999が10になり、隣のブロックにいるように見える。 */
function floorTo2(value: number): number {
  // Math.floor(value * 100)では、4.35 * 100が434.99…になる計算誤差で、4.35が4.34になる。
  const rounded = Math.round(value * 100);
  return rounded / 100 <= value ? rounded / 100 : (rounded - 1) / 100;
}

function sumByName(slots: Bot["inventory"]["slots"]): ItemCount[] {
  const totals = new Map<string, number>();
  for (const item of slots) {
    if (item) totals.set(item.name, (totals.get(item.name) ?? 0) + item.count);
  }
  return [...totals].map(([name, count]) => ({ name, count }));
}
