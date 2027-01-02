import { type Bot, createBot } from "mineflayer";
import { reasonToText } from "./reason.ts";

/** 自動判定にすると、Botから閉じられない別の接続が作られるため、固定する。 */
const MINECRAFT_VERSION = "26.1";

export type JoinOptions = {
  host: string;
  port: number;
  /** ゲーム内のプレイヤー名 */
  username: string;
  /** 参加できるまで待つ時間（ミリ秒）。省略すると30_000 */
  timeoutMs?: number;
};

type Outcome = { type: "spawned" } | { type: "kicked"; reason: unknown } | { type: "ended" } | { type: "timeout" };

/** ボットをワールドに参加させる。参加できなければ、接続を閉じてからエラーを投げる。 */
export async function join(options: JoinOptions): Promise<Bot> {
  const { host, port, username, timeoutMs = 30_000 } = options;
  if (username.trim() === "") {
    throw new Error("ボットの名前が空のため、参加しませんでした。名前を指定して、もう一度joinしてください。");
  }

  let bot: Bot;
  try {
    // hideErrorsとlogErrorsを既定のままにすると、ライブラリがエラーを標準出力に複数行で書く。
    bot = createBot({
      host,
      port,
      username,
      auth: "offline",
      version: MINECRAFT_VERSION,
      hideErrors: true,
      logErrors: false,
    });
  } catch (err) {
    // ポート番号が範囲外のときなどは、イベントではなく例外になる。
    throw connectError(err);
  }

  let joined = false;
  let connected = false;
  let lastError: unknown;
  bot._client.once("connect", () => {
    connected = true;
  });
  // 失敗したあとに遅れて起きるエラーでもプロセスが落ちないように、外さずに残す。
  bot.on("error", (err) => {
    if (joined) console.error(`[${username}] ${err}`.replace(/\s+/g, " "));
    else lastError = err;
  });
  resetQuickBarSlotAfterDeath(bot);

  const outcome = await waitForOutcome(bot, timeoutMs);
  if (outcome.type === "spawned") {
    joined = true;
    return bot;
  }

  // SRVレコードを調べている間は、ソケットがまだない。あとから作られたソケットもすぐに閉じる。
  bot._client.setSocket = (socket) => socket.destroy();
  bot._client.socket?.destroy();

  if (outcome.type === "timeout") {
    throw new Error(
      `${timeoutMs / 1000}秒待ちましたが、時間内にサーバーに参加できませんでした。もう一度joinできます。続けて失敗するときは、サーバーが動いているかを確かめてください。`,
      { cause: lastError },
    );
  }
  if (outcome.type === "ended" && !connected) throw connectError(lastError);

  const text = outcome.type === "kicked" ? reasonToText(outcome.reason, bot.registry.language) : "";
  throw rejectedError(hideAddress(text, host, port), lastError);
}

function waitForOutcome(bot: Bot, timeoutMs: number): Promise<Outcome> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ type: "timeout" }), timeoutMs);
    const finish = (outcome: Outcome) => {
      clearTimeout(timer);
      resolve(outcome);
    };
    bot.once("spawn", () => finish({ type: "spawned" }));
    bot.once("kicked", (reason) => finish({ type: "kicked", reason }));
    bot.once("end", () => finish({ type: "ended" }));
  });
}

/** 元のエラーの文にはアドレスとポートが含まれるため、エラーコードだけを使う。 */
function connectError(cause: unknown): Error {
  const code = cause instanceof Error && "code" in cause ? cause.code : "エラーコードなし";
  return new Error(
    `サーバーに接続できませんでした（${code}）。サーバーが動いているかを確かめてから、もう一度joinしてください。`,
    { cause },
  );
}

function rejectedError(reason: string, cause: unknown): Error {
  if (reason === "") {
    return new Error(
      "サーバーから切断され、参加できませんでした。理由は示されませんでした。時間をおいて、もう一度joinしてください。",
      { cause },
    );
  }
  if (/^(You are|Your IP address is) banned/i.test(reason)) {
    return new Error(
      `サーバーからbanされているため、参加できませんでした。banが解除されるまで参加できません。サーバーが示した理由: ${reason}`,
      { cause },
    );
  }
  if (/^You are not white-?listed/i.test(reason)) {
    return new Error(
      "サーバーのホワイトリストに登録されていないため、参加できませんでした。登録されるまで参加できません。サーバーの管理者に登録を頼んでください。",
      { cause },
    );
  }
  return new Error(
    `サーバーに拒否または切断され、参加できませんでした。サーバーが送ってきた理由: ${reason}。理由に対処してから、もう一度joinしてください。`,
    { cause },
  );
}

/** サーバーが送ってきた理由に接続先が書かれていても、LLMに渡さない。 */
function hideAddress(text: string, host: string, port: number): string {
  return [host, String(port)].filter((part) => part !== "").reduce((acc, part) => acc.replaceAll(part, "***"), text);
}

/** 死亡からの復活では、サーバーとmineflayerで選択スロットがずれるため左端へ戻す。死亡を伴わない移動では変えない。 */
function resetQuickBarSlotAfterDeath(bot: Bot): void {
  let died = false;
  bot.on("death", () => {
    died = true;
  });
  bot.on("spawn", () => {
    if (!died) return;
    died = false;
    bot.setQuickBarSlot(0);
  });
}
