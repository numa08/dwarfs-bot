import type { Bot } from "mineflayer";

/** mineflayerに任せると、接続先が応答しないとき、切断されるまで30秒かかる。 */
const FORCE_CLOSE_MS = 5_000;

/** ボットをワールドから退出させ、切断されてから完了する。すでに切断されていれば、何もせずに完了する。 */
export async function leave(bot: Bot): Promise<void> {
  const client = bot._client;
  // 切断後にquitを呼んでも、endは二度と出ず、minecraft-protocolの30秒のタイマーだけが残る。
  if (client.ended) return;

  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => client.socket.destroy(), FORCE_CLOSE_MS);
    bot.once("end", () => {
      clearTimeout(timer);
      resolve();
    });
    // 切断の処理中にもう一度quitを呼ぶと、先に作られた30秒のタイマーが、切断後も解除されずに残る。
    if (!client.serializer.writableEnded) bot.quit();
  });
}
