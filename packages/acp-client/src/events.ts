// イベント送信。MCPサーバーから届いた出来事を、応答の終わりを待たずに送る。
import { setTimeout as sleep } from "node:timers/promises";

/** 死亡と復活のように、続けて起きた出来事をまとめるために待つ時間 */
const BATCH_MS = 500;
const RECONNECT_INTERVAL_MS = 1_000;
/** MCPサーバーは同じマシンで動くので、これだけ届かなければ、プロセスが終わったとみなす。 */
const GIVE_UP_MS = 10_000;

export type EventsOptions = {
  mcpUrl: string;
  leaseId: string;
  /** 出来事を1行に1つずつ書いた文章を送る。 */
  send(text: string): void;
  /** 接続の様子を表示する。 */
  show(text: string): void;
};

/** ボットがいなくなるか、MCPサーバーに届かなくなると、エラーを投げる。それまでは終わらない。 */
export async function forwardEvents({ mcpUrl, leaseId, send, show }: EventsOptions): Promise<never> {
  const add = batcher(send);
  /** 接続が切れた時刻。つながっている間はundefined */
  let lostAt: number | undefined;
  for (;;) {
    const triedAt = Date.now();
    const response = await connect(mcpUrl, leaseId, GIVE_UP_MS - (triedAt - (lostAt ?? triedAt)));
    if (response) {
      if (!response.ok || !response.body) {
        throw new Error(`出来事を受け取れません。ボットがワールドにいないとみなします: ${await response.text()}`);
      }
      if (lostAt !== undefined) show("[接続] 出来事の接続を、つなぎ直しました。");
      await readEvents(response.body, (type, data) => {
        if (type === "left") throw new BotLeft("ボットがワールドからいなくなりました。");
        add(JSON.stringify({ type, ...data }));
      });
      lostAt = undefined;
    }
    if (lostAt === undefined) {
      lostAt = Date.now();
      show("[接続] 出来事の接続が切れました。つなぎ直します。");
    }
    const waitMs = triedAt + RECONNECT_INTERVAL_MS - Date.now();
    if (Date.now() + Math.max(0, waitMs) - lostAt >= GIVE_UP_MS) {
      throw new Error(`MCPサーバーに、${GIVE_UP_MS / 1_000}秒間つながりませんでした。`);
    }
    await sleep(Math.max(0, waitMs));
  }
}

class BotLeft extends Error {}

/** 応答が返らなければ、undefinedを返す。時間の制限は、応答が始まるまでにだけかける。 */
async function connect(mcpUrl: string, leaseId: string, limitMs: number): Promise<Response | undefined> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), limitMs);
  try {
    return await fetch(new URL("/events", mcpUrl), { headers: { "lease-id": leaseId }, signal: abort.signal });
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** 接続が終わるか切れるまで、出来事を読む。onEventが投げたエラーは、そのまま投げる。 */
async function readEvents(
  body: ReadableStream<Uint8Array>,
  onEvent: (type: string, data: object) => void,
): Promise<void> {
  const decoder = new TextDecoder();
  let rest = "";
  try {
    for await (const chunk of body) {
      const blocks = (rest + decoder.decode(chunk, { stream: true })).split("\n\n");
      rest = blocks.pop() ?? "";
      for (const block of blocks) {
        const type = /^event: (.+)$/m.exec(block)?.[1];
        const data = /^data: (.+)$/m.exec(block)?.[1];
        // どちらもなければ、接続を保つためのコメント
        if (type && data) onEvent(type, JSON.parse(data));
      }
    }
  } catch (err) {
    if (err instanceof BotLeft) throw err;
    // 接続が切れた。
  }
}

/** 最初の1行からBATCH_MSの間に届いた行を、まとめて送る。 */
function batcher(send: (text: string) => void): (line: string) => void {
  let lines: string[] = [];
  return (line) => {
    lines.push(line);
    if (lines.length > 1) return;
    setTimeout(() => {
      send(lines.join("\n"));
      lines = [];
    }, BATCH_MS);
  };
}
