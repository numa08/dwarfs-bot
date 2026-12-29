// 行動ループ。エージェントの応答が終わるのを待ち、短いプロンプトを送ることを繰り返す。
import type { Agent } from "./agent.ts";

const FIRST_PROMPT = "チャットで一言挨拶してから、行動を始めてください。";
/** 待つと決めたエージェントを動かさないように、行動を指図しない。 */
const SHORT_PROMPT =
  "新しい出来事はありません。次にどうするかは、最初に伝えられたふるまい方に沿って、自分で決めてください。誰かに頼まれて待っているときは、ツールを呼ばずに返答を終えてください。";
/** ツールを1回も呼ばなかった応答のあと、短いプロンプトを送るまで待つ時間 */
const IDLE_WAIT_MS = 30_000;

/** 終わらない。エージェントの異常は、agent.failedで知らせる。 */
export async function runActionLoop(agent: Agent): Promise<never> {
  agent.prompt(FIRST_PROMPT);
  for (;;) {
    const { usedTool } = await agent.idle();
    // 待っている間に応答が始まったら、その応答の終わりから数え直す。
    if (!usedTool && (await agent.busyWithin(IDLE_WAIT_MS))) continue;
    agent.prompt(SHORT_PROMPT);
  }
}
