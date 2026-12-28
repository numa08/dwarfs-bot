import type { Bot } from "mineflayer";

export type JoinOptions = {
  host: string;
  port: number;
  /** ゲーム内のプレイヤー名 */
  username: string;
  /** 参加できるまで待つ時間（ミリ秒）。省略すると30_000 */
  timeoutMs?: number;
};

/** ボットをワールドに参加させる。 */
export async function join(_options: JoinOptions): Promise<Bot> {
  throw new Error("未実装");
}
