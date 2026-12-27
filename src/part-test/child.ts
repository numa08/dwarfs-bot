// 開始位置1つ分の実行。親（main.ts）が開始位置ごとに別のプロセスとして起動し、終わったら止める。
// signalを無視して動き続けるパーツが、次の開始位置に影響しないようにするため。
import { setTimeout as sleep } from "node:timers/promises";
import mineflayer, { type Bot } from "mineflayer";
import { createCtx } from "../ctx/index.ts";
import type { Rcon } from "../rcon.ts";
import { connectTestRcon, loadTestServer, type TestServer } from "../test-server/connection.ts";
import { resetPlayer, resetWorld } from "../test-server/reset.ts";
import { type Definition, errorMessage, importDefinition, type Position, validate } from "./definition.ts";
import { checkDisruption, DETAILS, disruptionReason, isListed, PLAYER, type Reason, startWatching } from "./watch.ts";

export type RunRecord = {
  start: Position;
  verdict: "pass" | "fail";
  reason: Reason | null;
  detail: string;
  returned: unknown;
  threw: string | null;
};

export type ChildMessage =
  { type: "run-start" } | { type: "run-end" } | { type: "result"; run: RunRecord } | { type: "error"; message: string };

const JOIN_TIMEOUT_MS = 20_000;
/** サーバーとボットの間で、変化が伝わるのを待つ時間。 */
const SETTLE_MS = 500;
const POLL_MS = 250;
/** 中断を知らせたあと、パーツが終わるのを待つ時間。 */
const ABORT_GRACE_MS = 1000;
const JUDGE_RETRY_MS = 2000;

function report(message: ChildMessage): Promise<void> {
  return new Promise((resolve) => process.send?.(message, undefined, undefined, () => resolve()));
}

/** パーツの戻り値を、記録に書ける値にする。 */
function toJson(value: unknown): unknown {
  try {
    const text = JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? v.toString() : v));
    return text === undefined ? null : JSON.parse(text);
  } catch (err) {
    return `JSONにできない値: ${errorMessage(err)}`;
  }
}

async function join(server: TestServer, rcon: Rcon): Promise<Bot> {
  // 前の開始位置のボットがサーバーから消えるのを待つ。
  for (let i = 0; i < 50 && (await isListed(rcon)); i++) await sleep(100);
  const bot = mineflayer.createBot({
    host: server.host,
    port: server.gamePort,
    username: PLAYER,
    auth: "offline",
    version: "26.1",
  });
  // errorは聞き手がないとプロセスが落ちる。
  bot.on("error", () => {});
  await new Promise<void>((resolve, reject) => {
    const fail = (why: string) => reject(new Error(`ゲームサーバーに参加できない: ${why}`));
    const timer = setTimeout(() => fail("時間内に参加できなかった"), JOIN_TIMEOUT_MS);
    bot.once("spawn", () => {
      clearTimeout(timer);
      resolve();
    });
    bot.once("error", (err) => fail(errorMessage(err)));
    bot.once("kicked", (why) => fail(JSON.stringify(why)));
    bot.once("end", (why) => fail(why));
  });
  return bot;
}

type Outcome = { timedOut: boolean; returned: unknown; threw: string | null };

/** パーツを動かし、死亡、切断、時間切れのどれかで中断を知らせる。 */
async function runPart(definition: Definition, bot: Bot, rcon: Rcon): Promise<Outcome> {
  const controller = new AbortController();
  const outcome: Outcome = { timedOut: false, returned: null, threw: null };
  const onUncaught = (err: unknown) => {
    outcome.threw ??= errorMessage(err);
  };
  process.on("uncaughtException", onUncaught);

  const startedAt = performance.now();
  let endedAt: number | undefined;
  const timer = setTimeout(() => {
    outcome.timedOut = true;
    controller.abort();
  }, definition.timeoutMs);
  // パーツには、制限のないbotではなくctxを渡す。
  const part = (async () => definition.run(createCtx(bot), controller.signal))()
    .then(
      (value) => {
        outcome.returned = toJson(value);
      },
      (err) => {
        outcome.threw = errorMessage(err);
      },
    )
    .finally(() => {
      endedAt = performance.now();
    });

  let watchError: unknown;
  let watching = true;
  const watcher = (async () => {
    while (watching && !controller.signal.aborted) {
      const { died, left } = await checkDisruption(rcon);
      if (died || left) controller.abort();
      else await sleep(POLL_MS);
    }
  })().catch((err) => {
    watchError = err;
    controller.abort();
  });

  const aborted = new Promise<void>((resolve) => controller.signal.addEventListener("abort", () => resolve()));
  await Promise.race([part, aborted.then(() => sleep(ABORT_GRACE_MS))]);
  clearTimeout(timer);
  watching = false;
  // イベントループが止められてタイマーが遅れても判定できるように、経過時間でも調べる。
  outcome.timedOut ||= (endedAt ?? performance.now()) - startedAt >= definition.timeoutMs;
  await report({ type: "run-end" });
  await watcher;
  if (watchError) throw watchError;
  return outcome;
}

/** 反映が遅れることがあるので、達成していなければ少しの間、繰り返し確かめる。 */
async function judge(definition: Definition, rcon: Rcon): Promise<string | null> {
  const deadline = performance.now() + JUDGE_RETRY_MS;
  for (;;) {
    const result: unknown = await definition.judge(rcon);
    if (result === null) return null;
    if (typeof result !== "string") throw new Error("judgeがnullでも文字列でもない値を返した");
    if (performance.now() >= deadline) return result;
    await sleep(200);
  }
}

async function runStart(file: string, index: number): Promise<RunRecord> {
  const definition = validate(await importDefinition(file));
  const start = definition.starts[index] as Position;
  const server = loadTestServer();
  const rcon = await connectTestRcon(server);
  const bot = await join(server, rcon);

  await resetWorld(rcon);
  await resetPlayer(rcon, PLAYER, start);
  await definition.setup?.(rcon);
  await sleep(SETTLE_MS);
  await Promise.race([bot.waitForChunksToLoad(), sleep(5000)]);
  await startWatching(rcon);

  await report({ type: "run-start" });
  const { timedOut, returned, threw } = await runPart(definition, bot, rcon);

  await sleep(SETTLE_MS);
  let reason = disruptionReason(await checkDisruption(rcon), timedOut);
  let notAchieved: string | null = null;
  if (!reason) {
    notAchieved = await judge(definition, rcon);
    // 確定する前に、判定の間に起きた死亡と切断を調べ直す。
    reason = disruptionReason(await checkDisruption(rcon), false) ?? (notAchieved === null ? null : "not_achieved");
  }
  let detail = "達成した";
  if (reason === "not_achieved") detail = `達成していない: ${notAchieved}`;
  else if (reason) detail = DETAILS[reason];
  return { start, verdict: reason ? "fail" : "pass", reason, detail, returned, threw };
}

// 親が先に終わったら、残らないように終わる。
process.on("disconnect", () => process.exit(2));

const [file = "", index = "0"] = process.argv.slice(2);
try {
  await report({ type: "result", run: await runStart(file, Number(index)) });
} catch (err) {
  await report({ type: "error", message: errorMessage(err) });
}
// ボットやパーツが動き続けていても、ここで終わる。
process.exit(0);
