// エージェントが報告したトークン数を数える。報告の仕方は、サービスごとに違う。
import type { SessionUpdate } from "@agentclientprotocol/sdk/unstable";

export type TokenMeter = {
  /** 応答の途中の報告を数える。 */
  update(update: SessionUpdate): void;
  /** 会話が要約された。preTokensは、要約する前の会話のトークン数 */
  compacted(preTokens: number): void;
  /** 1つのsession/promptへの応答が終わったときに呼ぶ。 */
  responseEnded(response: object): void;
  /** 会話のはじめからの合計 */
  total(): number;
};

/** 応答の終わりに届く累計に、そのあとに届いた、モデルの呼び出しごとの数を足す。 */
export function claudeTokenMeter(): TokenMeter {
  let cumulative = 0;
  let since = 0;
  return {
    update(update) {
      if (update.sessionUpdate === "token_usage") since += update.usage.totalTokens;
      if (update.sessionUpdate === "usage_update" && update.cumulativeUsage) {
        cumulative = update.cumulativeUsage.totalTokens;
        since = 0;
      }
    },
    // 要約で使った数は、応答の終わりの累計まで届かないので、要約で読んだ会話の長さで見積もる。
    compacted(preTokens) {
      since += preTokens;
    },
    responseEnded() {},
    total: () => cumulative + since,
  };
}

/** 応答ごとに0から数え直される合計の、最後の値を足す。最後の値は、応答にも付く。 */
export function antigravityTokenMeter(): TokenMeter {
  let ended = 0;
  let current = 0;
  return {
    update({ _meta }) {
      const { turnUsage } = (_meta?.antigravity ?? {}) as { turnUsage?: { totalTokens?: number } };
      current = turnUsage?.totalTokens ?? current;
    },
    compacted() {},
    responseEnded(response) {
      const { usage } = response as { usage?: { totalTokens?: number } };
      ended += Math.max(usage?.totalTokens ?? 0, current);
      current = 0;
    },
    total: () => ended + current,
  };
}
