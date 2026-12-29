// ボットの参加と退出のAPI。LLMに参加と退出をさせないため、MCPのツールとは別に公開する。
import type { IncomingMessage, ServerResponse } from "node:http";
import { text } from "node:stream/consumers";
import { leave } from "@dwarfs-bot/bot-tools-leave";
import { z } from "zod";
import { type Leases, leaseIdSchema } from "./leases.ts";

const joinBody = z.object({ bot_id: z.string({ error: "bot_idに、ボットの名前を文字列で渡してください。" }) });
const leaveBody = z.object({ lease_id: leaseIdSchema });

/** 参加と退出のAPIを作る。 */
export function createLifecycleApi(leases: Leases) {
  const routes: Record<string, (body: unknown) => Promise<unknown>> = {
    "/join": async (body) => ({ lease_id: await leases.join(joinBody.parse(body).bot_id) }),
    "/leave": async (body) => ({ bot_id: (await leases.operate(leaveBody.parse(body).lease_id, leave)).botId }),
  };

  return async (path: string, req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const route = Object.hasOwn(routes, path) ? routes[path] : undefined;
    if (!route) return reply(res, 404, { error: "このパスはありません。" });
    if (req.method !== "POST") return reply(res, 405, { error: "POSTで呼んでください。" });
    try {
      reply(res, 200, await route(parseJson(await text(req))));
    } catch (err) {
      reply(res, 400, { error: errorText(err) });
    }
  };
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    throw new Error("本文がJSONではありません。");
  }
}

function errorText(err: unknown): string {
  if (err instanceof z.ZodError) {
    // 項目がないときと形式が違うときは、上で決めた日本語の文になる。本文がオブジェクトでないときだけ、文がない。
    const [issue] = err.issues;
    return issue && issue.path.length > 0 ? issue.message : "本文をJSONのオブジェクトにしてください。";
  }
  return err instanceof Error ? err.message : String(err);
}
