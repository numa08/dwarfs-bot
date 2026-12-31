import { randomUUID } from "node:crypto";
import { join as joinWorld } from "@dwarfs-bot/bot-tools-join";
import { leave } from "@dwarfs-bot/bot-tools-leave";
import { z } from "zod";

export type Bot = Awaited<ReturnType<typeof joinWorld>>;

/** 参加中のボットを操作する権利を示すID。参加のたびに新しく作る。 */
export type LeaseId = string;

/** lease_idの形式の検査。ツールと、退出と出来事のAPIで使う。 */
export const leaseIdSchema = z.uuid({
  error: "lease_idが正しくありません。指示されたlease_idを、そのまま渡してください。",
});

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
  /** 期限を延ばさずに、ボットとbot_idを返す。 */
  find(leaseId: LeaseId): { botId: string; bot: Bot };
  /** 期限を延ばしてからボットを操作し、bot_idと操作の戻り値を返す。 */
  operate(leaseId: LeaseId, operation: (bot: Bot) => unknown): Promise<{ botId: string; result: unknown }>;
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
      "このlease_idは無効です。指示されたlease_idと同じかを確かめてください。同じなら、ボットはすでに退出または切断されていて、操作できません。",
    );
  }

  async function join(botId: string): Promise<LeaseId> {
    if (!botIds.includes(botId)) {
      throw new Error("渡されたbot_idは、BOT_IDSにないため使えません。大文字と小文字も区別します。");
    }
    if (leases.has(botId)) {
      throw new Error(
        "このbot_idのボットは、すでに参加しているか、参加の処理中です。退出させるか、操作がないまま期限が切れて退出するのを待ってから、もう一度参加させてください。",
      );
    }

    // 参加を待っている間に届いた、同じbot_idの参加の要求を断れるように、待つ前に記録する。
    leases.set(botId, "joining");
    let bot: Bot;
    try {
      bot = await joinWorld({ host, port, username: botId });
    } catch (err) {
      leases.delete(botId);
      throw err;
    }

    const leaseId: LeaseId = randomUUID();
    const expiry = setTimeout(() => void leave(bot), leaseExpiryMs);
    leases.set(botId, { leaseId, bot, expiry });
    // leave、期限切れ、kickのどれでもendが1回だけ出るため、記録はここだけで消す。
    bot.once("end", () => {
      clearTimeout(expiry);
      leases.delete(botId);
    });
    return leaseId;
  }

  async function operate(leaseId: LeaseId, operation: (bot: Bot) => unknown) {
    const { botId, bot, expiry } = findLease(leaseId);
    // 期限を、いまからleaseExpiryMs後に延ばす。
    expiry.refresh();
    return { botId, result: await operation(bot) };
  }

  function find(leaseId: LeaseId) {
    const { botId, bot } = findLease(leaseId);
    return { botId, bot };
  }

  return { join, find, operate };
}
