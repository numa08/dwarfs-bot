import type { Bot } from "mineflayer";

/** ゲーム内のチャットで発言する。発言できない文章では、何も発言せずにエラーを投げる。 */
export async function say(_bot: Bot, _text: string): Promise<void> {
  throw new Error("未実装");
}
