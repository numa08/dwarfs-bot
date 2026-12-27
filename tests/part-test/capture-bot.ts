// 道具が作るボットを、道具の外から取り出す。ctxからはボットに触れないことを前提に、道具の中のボットを
// 調べたり、わざと嘘をつかせたりするテストでだけ使う。道具がボットを作る前に（定義ファイルの読み込みで）呼ぶ。
import mineflayer, { type Bot, type BotOptions } from "mineflayer";

export function captureBot(): () => Bot {
  let captured: Bot | undefined;
  const { createBot } = mineflayer;
  mineflayer.createBot = ((options: BotOptions) => {
    captured = createBot(options);
    return captured;
  }) as typeof createBot;
  return () => {
    if (!captured) throw new Error("テストの準備に失敗した: 道具が作ったボットを取り出せない");
    return captured;
  };
}
