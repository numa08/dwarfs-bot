// GOAL.mdの「合格条件」を確かめる。先に pnpm server start を実行しておく。
// テスト名の「条件N」は、合格条件の番号を表す。「要件N」は、「目的」の番号を表す。
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { connectTestRcon, loadTestServer, type TestServer } from "@dwarfs-bot/test-server/connection";
import { openServerLog, type ServerLog } from "@dwarfs-bot/test-server/log";
import type { Rcon } from "@dwarfs-bot/test-server/rcon";
import {
  assertDeathPlace,
  BOT_A,
  connect,
  freePort,
  joinPlayer,
  PLAYER,
  players,
  startServer,
  waitFor,
  waitUntilGone,
} from "../../mcp-server/tests/harness.ts";
import { type Action, type AgentName, mcpCall, type Plan } from "./fake-agent.ts";
import { type ClientRun, eventsIn, PERSONA, positionOf, startClient, startRelay } from "./harness.ts";

const AGENTS: AgentName[] = ["claude", "antigravity"];
const DEFAULT_MODELS = { claude: "haiku", antigravity: "gemini-4-hydrogen-low" };
const FIRST_PROMPT = "チャットで一言挨拶してから、行動を始めてください。";
const SHORT_PROMPT =
  "新しい出来事はありません。次にどうするかは、最初に伝えられたふるまい方に沿って、自分で決めてください。誰かに頼まれて待っているときは、ツールを呼ばずに返答を終えてください。";
const HANG: Action = { do: "hang" };
const LOOK: Action = { do: "call", tool: "get_state" };
const say = (text: string): Action => ({ do: "call", tool: "say", args: { text } });
/** 出来事や短いプロンプトが、すぐに届いたとみなす時間 */
const SOON_MS = 3_000;
const IDLE_WAIT_MS = 30_000;
/** 受信の時刻で測るので、わずかなずれを許す。 */
const JITTER_MS = 200;
/** 参加した直後のkillやdamageでは、ボットが死亡しないことがある。 */
const AFTER_JOIN_MS = 1_000;
const options = { timeout: 90_000 };

let server: TestServer;
let rcon: Rcon;

before(async () => {
  server = loadTestServer();
  rcon = await connectTestRcon(server);
});
after(() => {
  rcon?.close();
});

const joins = async (log: ServerLog) => (await log.lines()).filter((line) => line.endsWith("joined the game")).length;

const waitForJoin = () => waitFor("ボットがlistに現れる", async () => (await players(rcon)).includes(BOT_A), 20_000);

/** 終了コードと、エージェントが終わりボットがいなくなったことを確かめる。sinceは、終わるきっかけの時刻。 */
async function assertEnds(run: ClientRun, code: number, since?: number): Promise<void> {
  const actual = await run.exitCode();
  assert.equal(actual, code, run.output());
  await waitUntilGone(rcon, BOT_A, since);
  assert.equal(run.agentIsRunning(), false, "エージェントが残っている");
}

/** lease_idを、エージェントに届いた指示から読む。 */
function leaseIn(text: string): string {
  const lease = /`lease_id`には、必ず`([0-9a-f-]{36})`を渡して/.exec(text)?.[1];
  assert.ok(lease, `lease_idが指示にない: ${text}`);
  return lease;
}

/** Ctrl+Cで止め、正常に終わることを確かめる。 */
async function stop(run: ClientRun): Promise<void> {
  run.signal("SIGINT");
  await assertEnds(run, 0);
}

const expectedInstructions = (lease: string) =>
  `あなたはMinecraftのボット\`${BOT_A}\`です。すでにワールドに参加しています。

自分の状態や周りの様子は、自動では届きません。必要なときに、ツールを呼んで調べてください。何をするかは自分で判断し、ツールを呼んで行動し続けてください。返答を終えると、次のメッセージが届くまで、あなたは何もできません。体を動かす操作は、ツールの結果が返ったあとも続きます。長い間ツールを呼ばないと、あなたはワールドから退出します。文章だけの返答は、ゲーム内の誰にも見えません。

届くメッセージは、プログラムが自動で送ります。ゲームの中で起きた出来事は、1行に1つずつ、JSONで届きます。\`type\`は、\`chat\`がほかのプレイヤーの発言、\`death\`があなたの死亡、\`respawn\`があなたの復活、\`advancement\`があなたの進捗の達成です。行動の途中でもメッセージが届くことがあります。それまでの行動を続けるか、変えるか、止めるかは、自分で決めてください。発言に返事をするかどうかも、自分で決めてください。

ツールの\`lease_id\`には、必ず\`${lease}\`を渡してください。参加と退出はプログラムが行います。

${PERSONA.trimEnd()}`;

for (const agent of AGENTS) {
  test(`条件1、19: ${agent}でボットが参加して発言し、表示にlease_idが出ない`, options, async (t) => {
    const mcp = await startServer(t, server, rcon);
    const log = await openServerLog();
    const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, agent, plan: { turns: [[say("こんにちは"), HANG]] } });
    await waitForJoin();
    const said = async () => (await log.lines()).filter((line) => line.endsWith(`<${BOT_A}> こんにちは`)).length;
    await waitFor("発言がログに出る", async () => (await said()) === 1, 15_000);
    await stop(run);

    assert.equal(await joins(log), 1);
    const received = JSON.stringify([run.records("session"), run.records("start")]);
    const lease = /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/.exec(received)?.[0];
    assert.ok(lease);
    assert.ok(!run.output().includes(lease), "表示にlease_idがある");
  });
}

test("条件2: claudeに渡す指示と設定が、仕様と一致する", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A });
  await run.waitForPrompts(1);
  await stop(run);

  const [session] = run.records("session");
  const [start] = run.records("start");
  assert.ok(session && start);
  const { cwd, ...params } = session.params as { cwd: string; systemPrompt: { content: { text: string }[] } };
  const text = params.systemPrompt.content[0]?.text ?? "";
  assert.deepEqual(params, {
    mcpServers: [{ type: "http", name: "minecraft", url: mcp.url, headers: [] }],
    systemPrompt: { mode: "override", content: [{ type: "text", text: expectedInstructions(leaseIn(text)) }] },
    _meta: {
      claudeCode: {
        options: {
          model: DEFAULT_MODELS.claude,
          tools: [],
          settingSources: [],
          strictMcpConfig: true,
          persistSession: false,
          allowedTools: ["mcp__minecraft"],
        },
      },
    },
  });
  assert.notEqual(cwd, process.cwd());
  assert.deepEqual(start.files, {});
  assert.deepEqual(
    start.env.filter((name) => /^(CLAUDE|ANTHROPIC)/.test(name)),
    [],
  );
});

test("条件2: antigravityに渡す定義と設定が、仕様と一致する", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const { tools } = await (await connect(t, mcp.url)).listTools();
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, agent: "antigravity" });
  await run.waitForPrompts(1);
  await stop(run);

  const [start] = run.records("start");
  assert.ok(start);
  assert.deepEqual(start.args, ["acp", "--agent", "minecraft"]);
  assert.deepEqual(Object.keys(start.files), [".agents/agents/minecraft.md"]);
  assert.deepEqual(
    start.env.filter((name) => /^(CLAUDE|ANTHROPIC)/.test(name)),
    [],
  );
  const definition = start.files[".agents/agents/minecraft.md"] ?? "";
  const header = `---
name: minecraft
description: Minecraftのボットを動かす
tools: []
mainAgent: true
subagent: false
excludeDefaultComponents: true
---
`;
  assert.ok(definition.startsWith(header + expectedInstructions(leaseIn(definition))), definition);
  assert.match(definition, /call_mcp_tool/);
  assert.match(definition, /ServerName.*minecraft/);
  for (const { name, description, inputSchema } of tools) {
    assert.ok(definition.includes(name) && definition.includes(description ?? ""), `${name}の説明がない`);
    for (const arg of Object.keys(inputSchema.properties ?? {})) {
      assert.ok(definition.includes(arg), `${name}の引数${arg}がない`);
    }
  }
  assert.deepEqual(
    run.records("model").map(({ modelId }) => modelId),
    [DEFAULT_MODELS.antigravity],
  );
  const [session] = run.records("session");
  assert.deepEqual(session?.params.mcpServers, [{ type: "http", name: "minecraft", url: mcp.url, headers: [] }]);
  const [check] = run.records("passphrase");
  assert.equal(
    check?.text,
    "確認です。システムプロンプトにある合言葉だけを答えてください。ツールは使わないでください。",
  );
});

test("条件2: --modelに書いたモデルが届く", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const extraArgs = ["--model", "test-model"];
  const claude = startClient(t, { mcpPort: mcp.port, bot: BOT_A, extraArgs });
  await claude.waitForPrompts(1);
  await stop(claude);
  assert.match(JSON.stringify(claude.records("session")), /"model":"test-model"/);
  const antigravity = startClient(t, { mcpPort: mcp.port, bot: BOT_A, agent: "antigravity", extraArgs });
  await antigravity.waitForPrompts(1);
  await stop(antigravity);
  assert.equal(antigravity.records("model")[0]?.modelId, "test-model");
});

for (const agent of AGENTS) {
  test(
    `条件3（要件4）: ${agent}が応答を終えるたびに、出来事がなくても短いプロンプトが届き続ける`,
    options,
    async (t) => {
      const mcp = await startServer(t, server, rcon);
      const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, agent, plan: { rest: [LOOK] } });
      const prompts = (await run.waitForPrompts(5, 40_000)).slice(0, 5);
      assert.deepEqual(
        prompts.map(({ text }) => text),
        [FIRST_PROMPT, ...Array(4).fill(SHORT_PROMPT)],
      );
      const ends = run.records("end");
      for (const [i, { at, injected }] of prompts.slice(1).entries()) {
        assert.equal(injected, false);
        assert.ok(at - (ends[i]?.at ?? 0) < SOON_MS, `${i + 1}回目の応答のあと、すぐに届かなかった`);
      }
      await stop(run);
    },
  );
}

test("条件4（要件3）: ツールを呼ばずに待つエージェントは30秒急かされず、その間も発言はすぐに届く", {
  timeout: 120_000,
}, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const player = await joinPlayer(t, server);
  // 最初の応答だけでツールを呼び、発言を受けたあとは、待つと決めて何もしない。
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, plan: { turns: [[LOOK, { do: "sleep", ms: 500 }]] } });
  await run.waitForPrompts(2);
  await waitFor("ツールを呼ばない応答が終わる", () => run.records("end").length === 2, 5_000);
  await sleep(5_000);
  const saidAt = Date.now();
  player.chat("そこで待ってて");
  const chat = (await run.waitForPrompts(3))[2];
  assert.ok(chat && chat.at - saidAt < SOON_MS, "待っている間の発言が、すぐに届かなかった");
  assert.deepEqual(eventsIn(chat.text), [{ type: "chat", player: PLAYER, text: "そこで待ってて" }]);

  await waitFor("発言への応答が終わる", () => run.records("end").length === 3, 5_000);
  const endedAt = run.records("end")[2]?.at ?? 0;
  const next = (await run.waitForPrompts(4, 40_000))[3];
  assert.equal(next?.text, SHORT_PROMPT);
  const waited = next.at - endedAt;
  assert.ok(waited >= IDLE_WAIT_MS - JITTER_MS, `${waited}ミリ秒で急かされた`);
  assert.ok(waited < IDLE_WAIT_MS + SOON_MS, `${waited}ミリ秒たつまで届かなかった`);
  await stop(run);
});

for (const agent of AGENTS) {
  test(`条件5（要件2、3）: ${agent}の応答の途中に発言が割り込み、行動は打ち切られない`, options, async (t) => {
    const mcp = await startServer(t, server, rcon);
    const player = await joinPlayer(t, server);
    const log = await openServerLog();
    const walk: Action = { do: "call", tool: "walk", args: { direction: "east", seconds: 10 } };
    const plan: Plan = { turns: [[walk, { do: "waitInjected", count: 2 }, { do: "sleep", ms: 4_000 }, LOOK]] };
    const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, agent, plan });
    await run.waitForPrompts(1);
    const start = await positionOf(rcon, BOT_A);
    await waitFor("歩き始める", async () => (await positionOf(rcon, BOT_A)).x > start.x + 1, 5_000);

    for (const [i, text] of ["1つ目", "2つ目"].entries()) {
      const saidAt = Date.now();
      player.chat(text);
      const prompt = (await run.waitForPrompts(i + 2, 5_000))[i + 1];
      assert.ok(prompt?.injected, "応答の途中に届かなかった");
      assert.ok(prompt.at - saidAt < SOON_MS, "すぐに届かなかった");
      assert.deepEqual(eventsIn(prompt.text), [{ type: "chat", player: PLAYER, text }]);
      assert.ok((await log.lines()).some((line) => line.endsWith(`<${PLAYER}> ${text}`)));
    }
    const { x } = await positionOf(rcon, BOT_A);
    await sleep(1_000);
    assert.ok((await positionOf(rcon, BOT_A)).x > x + 2, "割り込みで、ボットの体が止まった");

    // 行動が終わるまで短いプロンプトは届かず、終わるとすぐに届く。
    const next = (await run.waitForPrompts(4, 10_000))[3];
    const [end] = run.records("end");
    assert.ok(end && next && next.at >= end.at, "行動が終わる前に、短いプロンプトが届いた");
    assert.ok(next.at - end.at < SOON_MS);
    assert.equal(next.text, SHORT_PROMPT);
    assert.deepEqual(run.records("cancel"), []);
    await stop(run);
    assert.deepEqual(run.records("cancel"), []);
  });
}

test("条件6: 差し込めなかった出来事は、session/promptで1回だけ届く", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const player = await joinPlayer(t, server);
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, plan: { turns: [[HANG]], endsOnFirstSteering: true } });
  await run.waitForPrompts(1);
  player.chat("こんにちは");
  await run.waitForPrompts(2, 5_000);
  await sleep(SOON_MS);
  const chats = run.records("prompt").filter(({ text }) => text.includes("こんにちは"));
  assert.equal(chats.length, 1);
  assert.equal(chats[0]?.injected, false);
  await stop(run);
});

for (const agent of AGENTS) {
  test(`条件7: ${agent}の報告した合計がMAX_TOKENSに達すると、応答の途中でも終了コード0で終わる`, options, async (t) => {
    const mcp = await startServer(t, server, rcon);
    // 応答ごとに110。3回目の途中で330になる。二重に数えると2回目で、応答ごとに数えると達しない。
    const tokens: Action = { do: "tokens", count: 100 };
    const plan: Plan = {
      turns: [
        [LOOK, tokens],
        [LOOK, tokens],
        [LOOK, tokens, HANG],
      ],
    };
    const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, agent, plan, env: { MAX_TOKENS: "325" } });
    const last = (await run.waitForPrompts(3, 40_000))[2];
    await assertEnds(run, 0, last?.at);
    assert.equal(run.records("prompt").length, 3);
    assert.match(run.output(), /MAX_TOKENS/);
  });
}

test("条件7: トークン数を報告しないエージェントでは、最初の応答のあとに終了コード1で終わる", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const plan: Plan = { reportsNoTokens: true, rest: [LOOK] };
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, plan });
  await assertEnds(run, 1);
  assert.equal(run.records("prompt").length, 1);
});

const stops: [name: string, signal: NodeJS.Signals, plan: Plan][] = [
  ["応答の途中のSIGINT", "SIGINT", { turns: [[HANG]] }],
  ["応答の途中のSIGTERM", "SIGTERM", { turns: [[HANG]] }],
  ["SIGTERMを無視するエージェントでのSIGINT", "SIGINT", { turns: [[HANG]], ignoreSigterm: true }],
  ["応答していないときのSIGINT", "SIGINT", {}],
];
for (const [name, signal, plan] of stops) {
  test(`条件8: ${name}で、10秒以内に終了コード0で片付く`, options, async (t) => {
    const mcp = await startServer(t, server, rcon);
    const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, plan });
    await run.waitForPrompts(1);
    await sleep(500);
    assert.deepEqual(await players(rcon), [BOT_A]);
    const since = Date.now();
    run.signal(signal);
    await assertEnds(run, 0, since);
  });
}

const failures: [name: string, plan: Plan, prompts: number][] = [
  ["途中で異常終了した", { turns: [[LOOK], [{ do: "crash" }]] }, 2],
  ["session/promptにエラーを返した", { turns: [[LOOK], [{ do: "error" }]] }, 2],
  ["起動に失敗した", { failInitialize: true }, 0],
];
for (const [name, plan, prompts] of failures) {
  test(`条件9: エージェントが${name}ら、終了コード1で終わり、再試行しない`, options, async (t) => {
    const mcp = await startServer(t, server, rcon);
    const log = await openServerLog();
    const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, plan });
    await assertEnds(run, 1);
    assert.equal(await joins(log), 1);
    assert.equal(run.records("prompt").length, prompts);
  });
}

test(
  "条件9: エージェントが起動の途中で固まったら、START_LIMIT_SECONDSのあとに終了コード1で終わる",
  options,
  async (t) => {
    const mcp = await startServer(t, server, rcon);
    const env = { START_LIMIT_SECONDS: "3" };
    const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, plan: { hangInitialize: true }, env });
    await assertEnds(run, 1);
    assert.equal(run.records("prompt").length, 0);
  },
);

test("条件10: 応答の途中でkickされても、10秒以内に終了コード1で終わり、参加し直さない", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const log = await openServerLog();
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, plan: { turns: [[HANG]] } });
  await run.waitForPrompts(1);
  assert.match(await rcon.send(`kick ${BOT_A}`), /Kicked/);
  assert.equal(await run.exitCode(10_000), 1, run.output());
  assert.equal(run.agentIsRunning(), false, "エージェントが残っている");
  assert.equal(await joins(log), 1);
});

const idles: [name: string, plan: Plan][] = [
  ["応答を終え続ける", {}],
  ["応答の途中で固まった", { turns: [[HANG]] }],
];
for (const [name, plan] of idles) {
  test(
    `条件11: ツールを呼ばずに${name}エージェントでは、発言が届いていても、期限でボットが退出する`,
    options,
    async (t) => {
      const leaseMs = 10_000;
      const mcp = await startServer(t, server, rcon, { LEASE_SECONDS: String(leaseMs / 1_000) });
      const player = await joinPlayer(t, server);
      const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, plan });
      await waitForJoin();
      const expiresAt = Date.now() + leaseMs;
      await run.waitForPrompts(1);
      for (let i = 1; Date.now() < expiresAt - 2_500; i++) {
        player.chat(`発言${i}`);
        await sleep(1_500);
      }
      assert.ok((await players(rcon)).includes(BOT_A), "期限より前にいなくなった");
      assert.ok(run.records("prompt").length >= 3, "発言が届いていない");
      await sleep(expiresAt - Date.now());
      await waitUntilGone(rcon, BOT_A, expiresAt);
      assert.equal(await run.exitCode(5_000), 1, run.output());
    },
  );
}

test("条件11: エージェントがツールを呼び続ければ、最初の期限を過ぎても残る", options, async (t) => {
  const mcp = await startServer(t, server, rcon, { LEASE_SECONDS: "6" });
  const steps = Array(5)
    .fill([LOOK, { do: "sleep", ms: 3_000 }])
    .flat() as Action[];
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, plan: { turns: [[...steps, HANG]] } });
  await run.waitForPrompts(1);
  await sleep(13_000);
  assert.deepEqual(await players(rcon), [BOT_A]);
  await stop(run);
});

test("条件12: クライアントが強制終了されても、期限のあと10秒以内にボットがいなくなる", options, async (t) => {
  const leaseMs = 8_000;
  const mcp = await startServer(t, server, rcon, { LEASE_SECONDS: String(leaseMs / 1_000) });
  const log = await openServerLog();
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, plan: { turns: [[say("最後の操作"), HANG]] } });
  await waitFor("発言がログに出る", async () => (await log.lines()).some((l) => l.endsWith("最後の操作")), 15_000);
  run.signal("SIGKILL");
  assert.equal(await run.exitCode(), null);
  const killedAt = Date.now();
  await sleep(1_000);
  assert.deepEqual(await players(rcon), [BOT_A], "期限より前にいなくなった");
  await sleep(leaseMs - 1_000);
  await waitUntilGone(rcon, BOT_A, killedAt + leaseMs);
});

test("条件13（要件2、3）: 応答の途中で死亡すると、死因と場所、復活がまとめて届く。進捗も届く", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, plan: { turns: [[HANG]] } });
  await run.waitForPrompts(1);
  await rcon.send(`advancement revoke ${BOT_A} everything`);
  await rcon.send(`tp ${BOT_A} 10.25 -60 -3.5`);
  await sleep(AFTER_JOIN_MS);
  const log = await openServerLog();
  const diedAt = Date.now();
  await rcon.send(`damage ${BOT_A} 100 minecraft:explosion`);
  const prompt = (await run.waitForPrompts(2, 5_000))[1];
  assert.ok(prompt?.injected && prompt.at - diedAt < SOON_MS, "応答の途中に、すぐに届かなかった");
  const [death, ...others] = eventsIn(prompt.text);
  assert.deepEqual(others, [{ type: "respawn" }]);
  assert.equal(death?.type, "death");
  const logged = (await log.lines()).filter((line) => line.endsWith(`: ${death.message}`));
  assert.equal(logged.length, 1, `死因がログと一致しない: ${death.message}`);
  await assertDeathPlace(rcon, BOT_A, death);
  assert.deepEqual(await players(rcon), [BOT_A]);

  assert.match(await rcon.send(`advancement grant ${BOT_A} only minecraft:story/mine_stone`), /^Granted/);
  const next = (await run.waitForPrompts(3, 5_000))[2];
  assert.deepEqual(
    eventsIn(next?.text ?? "").map(({ type }) => type),
    ["advancement"],
  );
  await stop(run);
});

test("条件14: 出来事の接続だけが切れても、ボットとエージェントは動き続け、つなぎ直す", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const relay = await startRelay(t, mcp.port);
  const player = await joinPlayer(t, server);
  const run = startClient(t, { mcpPort: relay.port, bot: BOT_A, plan: { turns: [[HANG]] } });
  await run.waitForPrompts(1);
  await waitFor("GET /eventsにつながる", () => relay.opened() === 1, 5_000);
  relay.cutEvents();
  await waitFor("つなぎ直す", () => relay.opened() === 2, 5_000);
  assert.ok((await players(rcon)).includes(BOT_A), "ボットがいなくなった");
  assert.ok(run.agentIsRunning(), "エージェントが終わった");
  player.chat("つなぎ直したあとの発言");
  const prompt = (await run.waitForPrompts(2, 5_000))[1];
  assert.match(prompt?.text ?? "", /つなぎ直したあとの発言/);
  await stop(run);
});

test("条件15: MCPサーバーが止まると、20秒以内に終了コード1で終わる", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, plan: { turns: [[HANG]] } });
  await run.waitForPrompts(1);
  mcp.signal("SIGKILL");
  await assertEnds(run, 1);
});

test("条件15: 接続が切れている間にkickされると、つなぎ直したときに終了コード1で終わる", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const relay = await startRelay(t, mcp.port);
  const run = startClient(t, { mcpPort: relay.port, bot: BOT_A, plan: { turns: [[HANG]] } });
  await run.waitForPrompts(1);
  await waitFor("GET /eventsにつながる", () => relay.opened() === 1, 5_000);
  relay.blockEvents(true);
  relay.cutEvents();
  assert.match(await rcon.send(`kick ${BOT_A}`), /Kicked/);
  await waitUntilGone(rcon, BOT_A);
  await sleep(500);
  relay.blockEvents(false);
  assert.equal(await run.exitCode(5_000), 1, run.output());
  assert.equal(run.agentIsRunning(), false, "エージェントが残っている");
});

test("条件18: 参加する前に誤りが分かれば、理由を示し、参加せずに終了コード1で終わる", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const log = await openServerLog();
  const prompt = new URL("../prompts/adventurer.md", import.meta.url).pathname;
  const all = { "--agent": "claude", "--bot": BOT_A, "--prompt": prompt };
  const argsWith = (changes: Record<string, string | undefined>) =>
    Object.entries({ ...all, ...changes }).flatMap(([name, value]) => (value === undefined ? [] : [name, value]));
  const base = { mcpPort: mcp.port, bot: BOT_A };
  const cases: [reason: RegExp, options: Parameters<typeof startClient>[1]][] = [
    [/--agent/, { ...base, args: argsWith({ "--agent": undefined }) }],
    [/--bot/, { ...base, args: argsWith({ "--bot": undefined }) }],
    [/--prompt/, { ...base, args: argsWith({ "--prompt": undefined }) }],
    [/--agent.*(claude|antigravity)/, { ...base, args: argsWith({ "--agent": "nosuch" }) }],
    [/nosuch\.md/, { ...base, args: argsWith({ "--prompt": "nosuch.md" }) }],
    [/MAX_TOKENS/, { ...base, env: { MAX_TOKENS: "0" } }],
    [/MAX_TOKENS/, { ...base, env: { MAX_TOKENS: "1.5" } }],
    [/MAX_TOKENS/, { ...base, env: { MAX_TOKENS: "2m" } }],
    [/BOT_IDS/, { ...base, bot: "McpTestX" }],
    [/MCPサーバー/, { ...base, mcpPort: await freePort() }],
  ];
  await Promise.all(
    cases.map(async ([reason, runOptions]) => {
      const run = startClient(t, runOptions);
      assert.equal(await run.exitCode(), 1, `${reason}: ${run.output()}`);
      assert.match(run.output(), reason);
      assert.equal(run.records("start").length, 0, `${reason}: エージェントが起動した`);
    }),
  );
  assert.equal(await joins(log), 0);
});

for (const value of ["0", "1.5", "2147484", "2m"]) {
  test(
    `条件18: START_LIMIT_SECONDSが「${value}」なら、理由を示し、参加せずに終了コード1で終わる`,
    options,
    async (t) => {
      const mcp = await startServer(t, server, rcon);
      const log = await openServerLog();
      const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, env: { START_LIMIT_SECONDS: value } });
      assert.equal(await run.exitCode(5_000), 1, run.output());
      assert.match(run.output(), /START_LIMIT_SECONDS/);
      assert.equal(await joins(log), 0);
    },
  );
}

const shellCall = (agent: AgentName) =>
  agent === "claude"
    ? { title: "id", kind: "execute", rawInput: { command: "id" }, _meta: { claudeCode: { toolName: "Bash" } } }
    : { title: "id", kind: "execute", name: "run_command", rawInput: { CommandLine: "id" } };

for (const agent of AGENTS) {
  test(`条件16: ${agent}の許可の要求は、このMCPサーバーのツールだけに応じる`, options, async (t) => {
    const mcp = await startServer(t, server, rcon);
    const calls = [mcpCall(agent, "minecraft", "say"), mcpCall(agent, "other", "say"), shellCall(agent)];
    const plan: Plan = { turns: [[...calls.map((toolCall): Action => ({ do: "ask", toolCall })), HANG]] };
    const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, agent, plan });
    await waitFor("3つの許可の返事が届く", () => run.records("permission").length === 3, 15_000);
    await stop(run);
    assert.deepEqual(
      run.records("permission").map(({ title, allowed }) => [title, allowed]),
      [
        ["minecraft/say", true],
        ["other/say", false],
        ["id", false],
      ],
    );
  });

  test(`条件16: ${agent}が組み込みツールを使い始めたら、終了コード1で終わる`, options, async (t) => {
    const mcp = await startServer(t, server, rcon);
    const allowed: Action = { do: "useTool", toolCall: mcpCall(agent, "minecraft", "say") };
    const forbidden: Action = { do: "useTool", toolCall: shellCall(agent) };
    const plan: Plan = { turns: [[allowed], [forbidden, HANG]] };
    const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, agent, plan });
    await assertEnds(run, 1);
    assert.equal(run.records("prompt").length, 2);
  });
}

for (const passphrase of ["wrong", "useTool"] as const) {
  test(
    `条件17: 合言葉の確認に失敗したら（${passphrase}）、最初のプロンプトを送らずに終了コード1で終わる`,
    options,
    async (t) => {
      const mcp = await startServer(t, server, rcon);
      const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, agent: "antigravity", plan: { passphrase } });
      await assertEnds(run, 1);
      assert.equal(run.records("passphrase").length, 1);
      assert.equal(run.records("prompt").length, 0);
      assert.match(run.output(), /合言葉|定義/);
    },
  );
}
