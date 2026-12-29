import { randomUUID } from "node:crypto";
import { join as joinWorld } from "@dwarfs-bot/bot-tools-join";
import { leave as leaveWorld } from "@dwarfs-bot/bot-tools-leave";

type Bot = Awaited<ReturnType<typeof joinWorld>>;

/** 参加中のボットを操作する権利を示すID。joinのたびに新しく作る。 */
export type LeaseId = string;

type Lease = {
  leaseId: LeaseId;
  bot: Bot;
  /** 期限が切れたら、ボットを退出させるタイマー */
  expiry: NodeJS.Timeout;
};

export type LeasesOptions = {
  host: string;
  port: number;
  /** 使えるbot_id */
  botIds: string[];
  /** 操作がないボットを退出させるまでの期限（ミリ秒） */
  leaseExpiryMs: number;
};

export type Leases = {
  /** ボットを参加させ、lease_idを返す。 */
  join(botId: string): Promise<LeaseId>;
  /** 期限を延ばしてからボットを操作し、bot_idと操作の戻り値を返す。 */
  operate<T>(leaseId: LeaseId, operation: (bot: Bot) => T | Promise<T>): Promise<{ botId: string; result: T }>;
  /** ボットを退出させ、bot_idを返す。 */
  leave(leaseId: LeaseId): Promise<string>;
};

/** ボットとlease_idの対応を持つ。 */
export function createLeases({ host, port, botIds, leaseExpiryMs }: LeasesOptions): Leases {
  /** キーはbot_id。参加の処理中は、まだリースがないため"joining"にする。 */
  const leases = new Map<string, "joining" | Lease>();

  /** 参加が終わったリースだけを返す。無効なlease_idではエラーを投げる。 */
  function findLease(leaseId: LeaseId): Lease & { botId: string } {
    for (const [botId, lease] of leases) {
      if (lease !== "joining" && lease.leaseId === leaseId) return { botId, ...lease };
    }
    throw new Error(
      "このlease_idは無効です。発行されていないか、ボットがすでに退出または切断されています。操作を続けるには、joinを呼び、返ってきたlease_idを渡してください。",
    );
  }

  async function join(botId: string): Promise<LeaseId> {
    if (!botIds.includes(botId)) {
      throw new Error(
        "渡されたbot_idは使えません。指示された自分の名前を確かめ、大文字と小文字も同じにして、もう一度joinしてください。分からなければ、推測せずに依頼した人に確かめてください。",
      );
    }
    if (leases.has(botId)) {
      throw new Error(
        "このbot_idのボットは、すでに参加しているか、参加の処理中です。lease_idを控えていれば、joinせずにそのlease_idを使ってください。控えていなければ、期限が切れてボットが退出してから、もう一度joinしてください。",
      );
    }

    // 参加を待っている間に届いた、同じbot_idのjoinを断れるように、待つ前に記録する。
    leases.set(botId, "joining");
    let bot: Bot;
    try {
      bot = await joinWorld({ host, port, username: botId });
    } catch (err) {
      leases.delete(botId);
      throw err;
    }

    const leaseId: LeaseId = randomUUID();
    const expiry = setTimeout(() => void leaveWorld(bot), leaseExpiryMs);
    leases.set(botId, { leaseId, bot, expiry });
    // leave、期限切れ、kickのどれでもendが1回だけ出るため、記録はここだけで消す。
    bot.once("end", () => {
      clearTimeout(expiry);
      leases.delete(botId);
    });
    return leaseId;
  }

  async function operate<T>(leaseId: LeaseId, operation: (bot: Bot) => T | Promise<T>) {
    const { botId, bot, expiry } = findLease(leaseId);
    // 期限を、いまからleaseExpiryMs後に延ばす。
    expiry.refresh();
    return { botId, result: await operation(bot) };
  }

  async function leave(leaseId: LeaseId): Promise<string> {
    const { botId, bot } = findLease(leaseId);
    await leaveWorld(bot);
    return botId;
  }

  return { join, operate, leave };
}
