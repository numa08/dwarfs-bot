// イベント送信。MCPサーバーから届いた出来事を、応答の終わりを待たずに、エージェントに送る。
import type { Agent } from "./agent.ts";

/** ボットがいなくなるか、MCPサーバーに届かなくなると、エラーを投げる。 */
export function forwardEvents(_mcpUrl: string, _leaseId: string, _agent: Agent): Promise<never> {
  throw new Error("未実装");
}
