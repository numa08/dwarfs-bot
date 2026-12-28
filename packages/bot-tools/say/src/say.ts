import type { Bot } from "mineflayer";

const MAX_LENGTH = 256;
/** 10個を続けて送ると、Minecraftサーバーが連投とみなしてボットを切断する。 */
const MAX_PARTS = 9;

/**
 * ゲーム内のチャットで発言する。発言できない文章では、何も発言せずにエラーを投げる。
 *
 * 既知の問題: 短い間隔で続けて呼ぶと、Minecraftサーバーが連投とみなしてボットを切断することがある。
 * 1回の呼び出しで10個に分けて送ると切断されることは確かめた。前の呼び出しで送った分も数えられるとみられるが、
 * ここでは防いでいない。実際に困ってから対策を考える。
 */
export async function say(bot: Bot, text: string): Promise<void> {
  // mineflayerに分割を任せると、検査した文章と実際に送られる文章がずれるおそれがあるため、ここで分ける。
  const parts = text.split(/\r\n|\r|\n/).flatMap(splitByLength);

  if (parts.length === 0) {
    throw new Error("文章が空のため、発言しませんでした。改行以外の文字を含む文章を渡してください。");
  }
  const forbidden = [...new Set(parts.join(""))].filter(isForbidden);
  if (forbidden.length > 0) {
    throw new Error(
      `その文字は使えません: ${forbidden.map(showChar).join("、")}。全体を発言しませんでした。この文字を取り除いた文章を渡してください。`,
    );
  }
  if (parts.length > MAX_PARTS) {
    throw new Error(
      `文章が${parts.length}個に分かれるため、全体を発言しませんでした。文章は改行と${MAX_LENGTH}文字ごとに分けて送られ、一度に送れるのは${MAX_PARTS}個までです。文章を短くするか、改行を減らしてください。`,
    );
  }
  const command = parts.find((part) => part.startsWith("/"));
  if (command !== undefined) {
    throw new Error(
      `「${command.slice(0, 20)}」から始まる部分がコマンドとして実行されてしまうため、全体を発言しませんでした。文章は改行と${MAX_LENGTH}文字ごとに分けて送られます。分かれたどの部分も「/」で始まらないように直してください。`,
    );
  }

  for (const part of parts) bot.chat(part);
}

function splitByLength(line: string): string[] {
  const parts: string[] = [];
  for (let i = 0; i < line.length; i += MAX_LENGTH) parts.push(line.slice(i, i + MAX_LENGTH));
  return parts;
}

/** Minecraftサーバーは、これらの文字を含む発言を受け取るとボットを切断する。 */
function isForbidden(char: string): boolean {
  return char === "§" || char < " " || char === "\x7f";
}

function showChar(char: string): string {
  if (char === "§") return char;
  return `U+${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`;
}
