// ACPクライアントの入口。ボットを参加させ、エージェントを起動して、行動ループとイベント送信を同時に動かす。
import { type Agent, startAgent } from "./agent.ts";
import { joinBot, readTools } from "./bot.ts";
import { forwardEvents } from "./events.ts";
import { buildInstructions } from "./instructions.ts";
import { createLog, type WriteLog } from "./log.ts";
import { runActionLoop } from "./loop.ts";
import { readSettings, type Settings } from "./settings.ts";

/** 参加したあとの表示から消す、ボットの使用権のID */
let secret: string | undefined;
const redact = (text: string) => (secret ? text.replaceAll(secret, "<lease_id>") : text);
const show = (text: string) => console.log(redact(text));
const showError = (text: string, err: unknown) =>
  console.error(redact(`${text}: ${err instanceof Error ? err.message : err}`));

/** 異常ではない終わり方。上限に達したか、止められた。 */
class Finished extends Error {}

const { promise: finished, reject: finish } = Promise.withResolvers<never>();
finished.catch(() => {});

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    // 2回目は、片付けを待たずに終わる。
    if (stopping) process.exit(1);
    stopping = true;
    finish(new Finished(`${signal}で止められました。`));
  });
}

let log: WriteLog = () => {};
let agent: Agent | undefined;
try {
  const settings = readSettings(process.argv.slice(2), process.env);
  log = createLog(settings.logDir, redact, (err) => showError("記録をやめて、動き続けます", err));
  await run(settings);
} catch (err) {
  showError("終わります", err);
  process.exitCode = err instanceof Finished ? 0 : 1;
  log("end", {
    reason: err instanceof Error ? err.message : String(err),
    exit_code: process.exitCode,
    prompts: agent?.sent.prompts ?? 0,
    events: agent?.sent.interjections ?? 0,
    total_tokens: agent?.totalTokens() ?? 0,
  });
}
// 出来事の接続などが残っていても、終わらせる。
process.exit();

/** 終わる理由を、エラーとして投げる。 */
async function run(settings: Settings): Promise<never> {
  // 参加させる前に分かる誤りは、ここまでで見つける。
  const { service, botId, persona, model, mcpUrl, startLimitMs, maxTokens } = settings;
  log("start", { bot_id: botId, agent: settings.agentName, model });
  const command = service.command(settings.agentCommand);
  const tools = await readTools(mcpUrl);

  // 参加の処理中に止められても、退出させられるように、結果を待つ。
  const bot = await joinBot(mcpUrl, botId);
  const { leaseId } = bot;
  secret = leaseId;
  try {
    show(`${botId}が参加しました。`);
    // 止められていれば、エージェントを起動しない。
    await Promise.race([finished, Promise.resolve()]);

    const launch = service.launch({ instructions: buildInstructions(botId, leaseId, persona), tools, model });
    const onTokens = (total: number) => {
      if (total < maxTokens) return true;
      finish(new Finished("MAX_TOKENSに達しました。"));
      return false;
    };
    const started = startAgent({ service, command, launch, mcpUrl, startLimitMs, show, log, onTokens });
    agent = started;
    const showConnection = (text: string) => {
      show(text);
      log("connection", { text });
    };
    // エージェントの起動中にボットがいなくなっても、すぐに気づけるように、起動を待たずにつなぐ。
    const events = forwardEvents({ mcpUrl, leaseId, send: started.interject, show: showConnection });

    await Promise.race([finished, events, started.ready]);
    return await Promise.race([finished, events, started.failed, runActionLoop(started)]);
  } finally {
    await agent?.stop();
    const { prompts, interjections } = agent?.sent ?? { prompts: 0, interjections: 0 };
    console.log(
      `プロンプトを${prompts}回、出来事を${interjections}回送りました。トークン数の合計: ${agent?.totalTokens() ?? 0}`,
    );
    await bot.leave().catch((err: unknown) => showError("ボットを退出させられませんでした", err));
  }
}
