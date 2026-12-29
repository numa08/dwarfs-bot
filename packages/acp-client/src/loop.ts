// 行動ループ。エージェントの応答が終わるのを待ち、短いプロンプトを送ることを繰り返す。
import type { Agent } from "./agent.ts";

/** トークン数が上限に達するか、異常が起きると、エラーを投げる。 */
export function runActionLoop(_agent: Agent): Promise<never> {
  throw new Error("未実装");
}
