// ボットの参加と退出のAPI。LLMに参加と退出をさせないため、MCPのツールとは別に公開する。
import { leave } from "@dwarfs-bot/bot-tools-leave";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { type Leases, leaseIdSchema } from "./leases.ts";

const joinBody = z.object({ bot_id: z.string({ error: "bot_idに、ボットの名前を文字列で渡してください。" }) });
const leaveBody = z.object({ lease_id: leaseIdSchema });

/** 参加と退出のAPIを作る。 */
export function createLifecycleApi(leases: Leases): Hono {
  const api = new Hono();

  api.post("/join", async (c) => {
    const { bot_id } = joinBody.parse(await c.req.json());
    return c.json({ lease_id: await leases.join(bot_id) });
  });
  api.post("/leave", async (c) => {
    const { lease_id } = leaveBody.parse(await c.req.json());
    // 退出の要求は操作に含まれないため、期限を延ばさない（LEASE-7）。
    const { botId, bot } = leases.find(lease_id);
    await leave(bot);
    return c.json({ bot_id: botId });
  });
  // Honoは、メソッドだけが違うときも404にする。
  api.on("ALL", ["/join", "/leave"], (c) => c.json({ error: "POSTで呼んでください。" }, 405));

  api.onError(replyError);
  return api;
}

/** 原因によらず、400でエラーの文を返す。 */
export function replyError(err: Error, c: Context): Response {
  return c.json({ error: errorText(err) }, 400);
}

function errorText(err: Error): string {
  if (err instanceof SyntaxError) return "本文がJSONではありません。";
  if (err instanceof z.ZodError) {
    // 項目がないときと形式が違うときは、上で決めた日本語の文になる。本文がオブジェクトでないときだけ、文がない。
    const [issue] = err.issues;
    return issue && issue.path.length > 0 ? issue.message : "本文をJSONのオブジェクトにしてください。";
  }
  return err.message;
}
