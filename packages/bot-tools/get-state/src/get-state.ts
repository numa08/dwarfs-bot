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
export function getState(_bot: Bot): BotState {
  throw new Error("未実装");
}
