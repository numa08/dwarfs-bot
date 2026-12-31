// ボットに起きた出来事を、GET /eventsで送り続ける。
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { type Leases, leaseIdSchema } from "./leases.ts";
import { replyError } from "./lifecycle-api.ts";
import { watchBot } from "./watch.ts";

/** 受け取る側のfetchが、データが届かない接続を切らないように、コメントの行を送る間隔 */
const COMMENT_INTERVAL_MS = 60_000;
const COMMENT = ":\n\n";

const eventsHeaders = z.object({ "lease-id": leaseIdSchema });

/** 出来事を伝えるAPIを作る。 */
export function createEventsApi(leases: Leases): Hono {
  const api = new Hono();

  api.all("/events", (c) => {
    // Honoは、HEADもGETとして扱う。本文を読まれない接続を残さないように、ここで断る。
    if (c.req.method !== "GET") return c.json({ error: "GETで呼んでください。" }, 405);
    const { bot } = leases.find(eventsHeaders.parse(c.req.header())["lease-id"]);

    return streamSSE(c, async (stream) => {
      const { promise: finished, resolve: finish } = Promise.withResolvers<void>();
      stream.onAbort(finish);
      // 起きた順に届くように、前の書き込みが終わってから次を書く。切れた接続への書き込みは、何もせずに終わる。
      let written: Promise<unknown> = stream.write(COMMENT);
      const timer = setInterval(() => {
        written = written.then(() => stream.write(COMMENT));
      }, COMMENT_INTERVAL_MS);
      const stop = watchBot(bot, (event, data) => {
        written = written.then(() => stream.writeSSE({ event, data: JSON.stringify(data) }));
        if (event === "left") finish();
      });

      await finished;
      stop();
      clearInterval(timer);
      await written;
    });
  });

  api.onError(replyError);
  return api;
}
