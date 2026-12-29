// ACPクライアントの入口。ボットを参加させ、エージェントを起動し、ゲームの情報を送り続ける。
import { setTimeout as sleep } from "node:timers/promises";
import { type Agent, startAgent } from "./agent.ts";
import { type Bot, type BotServer, connectBotServer } from "./bot.ts";
import { buildInstructions } from "./instructions.ts";
import { readSettings, type Settings } from "./settings.ts";

/** 状態が変わらないときに、読み直す間隔 */
const POLL_MS = 1_000;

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
// MCPの接続などが残っていても、終わらせる。
process.exit();

async function run(settings: Settings): Promise<void> {
  // 参加させる前に分かる誤りは、ここまでで見つける。
  const command = settings.service.command(settings.agentCommand);
  const server = await connectBotServer(settings.mcpUrl);
  const observeTools = chooseObserveTools(settings.observeTools, server);

  // 参加の処理中に止められても、退出させられるように、結果を待つ。
  const bot = await server.join(settings.botId);
  secret = bot.leaseId;
  let agent: Agent | undefined;
  let prompts = 0;
  try {
    show(`${settings.botId}が参加しました。`);
    // 止められていれば、エージェントを起動しない。
    await Promise.race([finished, Promise.resolve()]);

    const { service, persona, model, mcpUrl, responseLimitMs } = settings;
    const instructions = buildInstructions(settings.botId, bot.leaseId, persona);
    const launch = service.launch({ instructions, tools: server.tools, model });
    agent = startAgent({ service, command, launch, mcpUrl, responseLimitMs, show });
    const timer = setTimeout(() => finish(new Finished("MAX_SECONDSに達しました。")), settings.maxMs);
    timer.unref();

    await Promise.race([finished, agent.ready]);
    await Promise.race([finished, sendPrompts(settings, bot, agent, observeTools, () => prompts++)]);
    throw new Finished("MAX_PROMPTSに達しました。");
  } finally {
    await agent?.stop();
    console.log(`プロンプトを${prompts}回送りました。トークン数の合計: ${agent?.totalTokens() ?? 0}`);
    await bot.leave().catch((err: unknown) => showError("ボットを退出させられませんでした", err));
  }
}

function chooseObserveTools(wanted: string[], { tools }: BotServer): string[] {
  const available = wanted.filter((name) => tools.some((tool) => tool.name === name));
  const missing = wanted.filter((name) => !available.includes(name));
  if (available.length === 0) {
    throw new Error(`OBSERVE_TOOLSのツールが、MCPサーバーに1つもありません: ${missing.join(", ")}`);
  }
  if (missing.length > 0) console.log(`MCPサーバーにないため、呼びません: ${missing.join(", ")}`);
  return available;
}

async function sendPrompts(
  { maxPrompts, minIntervalMs, maxIntervalMs, maxTokens }: Settings,
  bot: Bot,
  agent: Agent,
  observeTools: string[],
  onSend: () => void,
): Promise<void> {
  const checkTokens = () => {
    if (agent.totalTokens() >= maxTokens) throw new Finished("MAX_TOKENSに達しました。");
  };
  // 起動時の確認の応答でも、トークンを使う。
  checkTokens();
  let text = await bot.observe(observeTools);
  for (let count = 1; ; count++) {
    const sentAt = Date.now();
    show(`[送信 ${count}/${maxPrompts}]\n${text}`);
    onSend();
    await agent.prompt(text);
    checkTokens();
    if (count >= maxPrompts) return;

    await sleepUntil(sentAt + minIntervalMs);
    const previous = text;
    text = await bot.observe(observeTools);
    // 変わらなければ、変わるか、最長の間隔が過ぎるまで読み直す。
    while (text === previous && Date.now() < sentAt + maxIntervalMs) {
      await sleepUntil(Math.min(Date.now() + POLL_MS, sentAt + maxIntervalMs));
      text = await bot.observe(observeTools);
    }
  }
}

/** 時刻を過ぎていれば、待たない。負の値をsetTimeoutに渡すと、警告が表示される。 */
function sleepUntil(time: number): Promise<void> {
  return sleep(Math.max(0, time - Date.now()));
}
