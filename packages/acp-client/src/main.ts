// ACPクライアントの入口。ボットを参加させ、エージェントを起動して、行動ループとイベント送信を同時に動かす。
import { type Agent, startAgent } from "./agent.ts";
import { joinBot, readTools } from "./bot.ts";
import { forwardEvents } from "./events.ts";
import { buildInstructions } from "./instructions.ts";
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

try {
  const settings = readSettings(process.argv.slice(2), process.env);
  await run(settings);
  process.exitCode = 0;
} catch (err) {
  showError("終わります", err);
  process.exitCode = err instanceof Finished ? 0 : 1;
}
// 出来事の接続などが残っていても、終わらせる。
process.exit();

async function run(settings: Settings): Promise<void> {
  // 参加させる前に分かる誤りは、ここまでで見つける。
  const { service, botId, persona, model, mcpUrl, startLimitMs, maxTokens } = settings;
  const command = service.command(settings.agentCommand);
  const tools = await readTools(mcpUrl);

  // 参加の処理中に止められても、退出させられるように、結果を待つ。
  const bot = await joinBot(mcpUrl, botId);
  const { leaseId } = bot;
  secret = leaseId;
  let agent: Agent | undefined;
  try {
    show(`${botId}が参加しました。`);
    // 止められていれば、エージェントを起動しない。
    await Promise.race([finished, Promise.resolve()]);

    const launch = service.launch({ instructions: buildInstructions(botId, leaseId, persona), tools, model });
    const onTokens = (total: number) => {
      if (total >= maxTokens) finish(new Finished("MAX_TOKENSに達しました。"));
    };
    const started = startAgent({ service, command, launch, mcpUrl, startLimitMs, show, onTokens });
    agent = started;
    // エージェントの起動中にボットがいなくなっても、すぐに気づけるように、起動を待たずにつなぐ。
    const events = forwardEvents({ mcpUrl, leaseId, send: started.interject, show });

    await Promise.race([finished, events, started.ready]);
    await Promise.race([finished, events, started.failed, runActionLoop(started)]);
  } finally {
    await agent?.stop();
    const { prompts, interjections } = agent?.sent ?? { prompts: 0, interjections: 0 };
    console.log(
      `プロンプトを${prompts}回、出来事を${interjections}回送りました。トークン数の合計: ${agent?.totalTokens() ?? 0}`,
    );
    await bot.leave().catch((err: unknown) => showError("ボットを退出させられませんでした", err));
  }
}
