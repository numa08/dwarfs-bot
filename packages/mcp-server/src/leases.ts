import { randomUUID } from "node:crypto";
import { join as joinWorld } from "@dwarfs-bot/bot-tools-join";
import { leave as leaveWorld } from "@dwarfs-bot/bot-tools-leave";

type Bot = Awaited<ReturnType<typeof joinWorld>>;

export type LeasesOptions = {
  host: string;
  port: number;
  /** 使えるbot_id */
  botIds: string[];
  /** 参加してから退出させるまでの期限（ミリ秒） */
  leaseMs: number;
};

export type Leases = {
  /** ボットを参加させ、lease_idを返す。 */
  join(botId: string): Promise<string>;
  /** ボットを退出させ、bot_idを返す。 */
  leave(leaseId: string): Promise<string>;
};

/** ボットとlease_idの対応を持つ。 */
export function createLeases({ host, port, botIds, leaseMs }: LeasesOptions): Leases {
  /** 参加の処理中か、参加しているbot_id */
  const inUse = new Set<string>();
  const leases = new Map<string, { botId: string; bot: Bot }>();

  async function join(botId: string): Promise<string> {
    if (!botIds.includes(botId)) {
      throw new Error(
        "渡されたbot_idは使えません。指示された自分の名前を確かめ、大文字と小文字も同じにして、もう一度joinしてください。分からなければ、推測せずに依頼した人に確かめてください。",
      );
    }
    if (inUse.has(botId)) {
      throw new Error(
        "このbot_idのボットは、すでに参加しているか、参加の処理中です。lease_idを控えていれば、joinせずにそのlease_idを使ってください。控えていなければ、期限が切れてボットが退出してから、もう一度joinしてください。",
      );
    }

    // 参加を待っている間に届いた、同じbot_idのjoinを断れるように、待つ前に記録する。
    inUse.add(botId);
    let bot: Bot;
    try {
      bot = await joinWorld({ host, port, username: botId });
    } catch (err) {
      inUse.delete(botId);
      throw err;
    }

    const leaseId = randomUUID();
    leases.set(leaseId, { botId, bot });
    const timer = setTimeout(() => void leaveWorld(bot), leaseMs);
    // leave、期限切れ、kickのどれでもendが1回だけ出るため、記録はここだけで消す。
    bot.once("end", () => {
      clearTimeout(timer);
      leases.delete(leaseId);
      inUse.delete(botId);
    });
    return leaseId;
  }

  async function leave(leaseId: string): Promise<string> {
    const lease = leases.get(leaseId);
    if (lease === undefined) {
      throw new Error(
        "このlease_idは無効です。発行されていないか、ボットがすでに退出または切断されています。操作を続けるには、joinを呼び、返ってきたlease_idを渡してください。",
      );
    }
    await leaveWorld(lease.bot);
    return lease.botId;
  }

  return { join, leave };
}
