// GOAL.mdの「合格条件」を確かめる。先に pnpm server start を実行しておく。
// テスト名の「条件N」は、合格条件の番号を表す。「要件N」は、「目的」の番号を表す。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, type TestContext, test } from "node:test";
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
import { type Action, type AgentName, LEASE, LEASE_HEAD, LEASE_TAIL, mcpCall, type Plan } from "./fake-agent.ts";
import { type ClientRun, eventsIn, PERSONA, positionOf, readLogs, startClient, startRelay } from "./harness.ts";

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
        emitRawSDKMessages: [
          { type: "system", subtype: "init" },
          { type: "system", subtype: "compact_boundary" },
        ],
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

for (const agent of AGENTS) {
  test(`条件7: ${agent}の応答の終わりに上限に達すると、次のプロンプトは送られない`, options, async (t) => {
    const mcp = await startServer(t, server, rcon);
    const plan: Plan = { rest: [LOOK, { do: "tokens", count: 100 }] };
    const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, agent, plan, env: { MAX_TOKENS: "105" } });
    await assertEnds(run, 0);
    assert.equal(readLogs(run.logDir)[0]?.rows.at(-1)?.prompts, 1);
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

/** ボットの発言が、ログにcount回出るまで待つ。 */
const waitForSaid = (log: ServerLog, text: string, count = 1) =>
  waitFor(
    `「${text}」がログに${count}回出る`,
    async () => (await log.lines()).filter((line) => line.endsWith(`<${BOT_A}> ${text}`)).length >= count,
    15_000,
  );

const claudeTool = (toolName: string) => ({
  toolCallId: "x",
  title: toolName,
  kind: "other",
  status: "pending",
  rawInput: {},
  _meta: { claudeCode: { toolName } },
});
const MISSING = "get_state_placeholder";
const missingError = (name: string) => `<tool_use_error>Error: No such tool available: ${name}</tool_use_error>`;
const result = (fields: Record<string, unknown>): Action => ({
  do: "updateTool",
  update: { toolCallId: "x", ...fields },
});

/** ツールの呼び出しのあとも終わらず、次の短いプロンプトと、そのあとの発言が届くことを確かめる。 */
async function assertSurvives(t: TestContext, agent: AgentName, calls: Action[]): Promise<void> {
  const mcp = await startServer(t, server, rcon);
  const log = await openServerLog();
  const plan: Plan = { turns: [calls, [say("別のツールを選びます"), HANG]] };
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, agent, plan });
  const next = (await run.waitForPrompts(2))[1];
  assert.equal(next?.text, SHORT_PROMPT);
  const [end] = run.records("end");
  assert.ok(end && next.at - end.at < SOON_MS, "ツールを呼んだ回数に数えられていない");
  await waitForSaid(log, "別のツールを選びます");
  await stop(run);
}

test("条件16: claudeが実在しないツールを呼んだだけなら、終わらずに続ける", options, async (t) => {
  const failed = result({ status: "failed", rawOutput: missingError(MISSING) });
  await assertSurvives(t, "claude", [
    { do: "useTool", toolCall: claudeTool(MISSING) },
    { do: "sleep", ms: 1_000 },
    failed,
    { do: "useTool", toolCall: { ...claudeTool("mcp__other__say"), toolCallId: "y" } },
    { do: "updateTool", update: { toolCallId: "y", rawInput: { text: "a" } } },
    {
      do: "updateTool",
      update: { toolCallId: "y", status: "failed", rawOutput: missingError("mcp__other__say") },
    },
  ]);
});

test("条件16: antigravityがcall_mcp_toolで実在しないツールを呼んでも、終わらずに続ける", options, async (t) => {
  await assertSurvives(t, "antigravity", [
    { do: "useTool", toolCall: { ...mcpCall("antigravity", "minecraft", "nosuch"), toolCallId: "x" } },
    result({ status: "failed", rawOutput: "Tool nosuch not found" }),
  ]);
});

const missing: Action = { do: "useTool", toolCall: claudeTool(MISSING) };
const fatals: [name: string, agent: AgentName, tool: string, plan: Plan][] = [
  ["一覧が届いていない", "claude", MISSING, { tools: null, turns: [[missing, HANG]] }],
  ["一覧に名前がある", "claude", MISSING, { tools: ["mcp__minecraft__say", MISSING], turns: [[missing, HANG]] }],
  [
    "ツールの名前がない",
    "claude",
    "名前のない呼び出し",
    { turns: [[{ do: "useTool", toolCall: { title: "名前のない呼び出し", status: "pending" } }, HANG]] },
  ],
  ["ツールの名前が空", "claude", "", { turns: [[{ do: "useTool", toolCall: claudeTool("") }, HANG]] }],
  [
    "結果が届く前に同じIDを使い回した",
    "claude",
    MISSING,
    { turns: [[missing, { do: "useTool", toolCall: claudeTool("mcp__minecraft__say") }, HANG]] },
  ],
  [
    "消してあるツールの説明が付いた失敗",
    "claude",
    "Bash",
    {
      turns: [
        [
          { do: "useTool", toolCall: claudeTool("Bash") },
          result({
            status: "failed",
            rawOutput:
              "<tool_use_error>Error: No such tool available: Bash. Bash is disabled for this session, in subagents as well as here.</tool_use_error>",
          }),
          HANG,
        ],
      ],
    },
  ],
  ["ほかの文の失敗", "claude", MISSING, { turns: [[missing, result({ status: "failed", rawOutput: "失敗" }), HANG]] }],
  [
    "ほかの名前の失敗",
    "claude",
    MISSING,
    { turns: [[missing, result({ status: "failed", rawOutput: missingError("Bash") }), HANG]] },
  ],
  ["in_progress", "claude", MISSING, { turns: [[missing, result({ status: "in_progress" }), HANG]] }],
  [
    "completed",
    "claude",
    MISSING,
    { turns: [[missing, result({ status: "completed", rawOutput: missingError(MISSING) }), HANG]] },
  ],
  ["結果が届かないままの応答の終わり", "claude", MISSING, { turns: [[missing]] }],
  [
    "知らない名前のツールを直接呼んだ失敗",
    "antigravity",
    MISSING,
    {
      turns: [
        [
          {
            do: "useTool",
            toolCall: {
              name: MISSING,
              title: MISSING,
              status: "failed",
              rawOutput: `unknown tool: "${MISSING}" — check spelling`,
            },
          },
          HANG,
        ],
      ],
    },
  ],
];
for (const [name, agent, tool, plan] of fatals) {
  test(`条件16: ${agent}の使えないはずのツールは、${name}なら、終了コード1で終わる`, options, async (t) => {
    const mcp = await startServer(t, server, rcon);
    const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, agent, plan });
    await assertEnds(run, 1);
    assert.equal(run.records("prompt").length, 1);
    assert.match(run.output(), new RegExp(`終わります: .*${tool}`));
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

/** 記録の1行から、種類ごとに値が変わらない項目だけを取り出す。 */
const pick = (row: Record<string, unknown> | undefined, ...names: string[]) =>
  Object.fromEntries(names.map((name) => [name, row?.[name]]));
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const modeOf = (file: string) => fs.statSync(file).mode & 0o777;
function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-client-log-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

for (const agent of AGENTS) {
  test(`条件19: ${agent}の引数、結果、文章、エラーに入ったlease_idは、記録では伏せられる`, options, async (t) => {
    const mcp = await startServer(t, server, rcon);
    const log = await openServerLog();
    const plan: Plan = {
      turns: [
        [
          { do: "reply", text: `使用権は${LEASE}です` },
          say("使用権を使います"),
          { do: "useTool", toolCall: { ...mcpCall(agent, "minecraft", "say"), toolCallId: "x" } },
          result({ status: "failed", rawInput: { [LEASE]: [LEASE] }, rawOutput: `{"lease":"${LEASE}"}` }),
          { do: "crash", stderr: `${LEASE}が壊れた` },
        ],
      ],
    };
    const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, agent, plan });
    await waitForSaid(log, "使用権を使います");
    await assertEnds(run, 1);

    const lease = leaseIn(JSON.stringify([run.records("session"), run.records("start")]));
    const [file] = readLogs(run.logDir);
    assert.ok(file);
    assert.ok(!run.output().includes(lease), "表示にlease_idがある");
    assert.ok(!file.text.includes(lease), "記録にlease_idがある");
    const rows = (type: string) => file.rows.filter((row) => row.type === type);
    assert.equal(rows("reply")[0]?.text, "使用権は<lease_id>です");
    const [called, failed] = rows("tool");
    assert.match(JSON.stringify(called?.input), /"lease_id":"<lease_id>"/);
    assert.deepEqual(failed?.input, { "<lease_id>": ["<lease_id>"] });
    assert.equal(failed?.output, '{"lease":"<lease_id>"}');
    const end = file.rows.at(-1);
    assert.equal(end?.type, "end");
    assert.equal(end.exit_code, 1);
    assert.match(String(end.reason), /<lease_id>が壊れた/);
  });

  test(`条件20: ${agent}の起動ごとに、ツールの引数と結果、前後の出来事が記録される`, options, async (t) => {
    const mcp = await startServer(t, server, rcon);
    const relay = await startRelay(t, mcp.port);
    const player = await joinPlayer(t, server);
    const parent = path.join(tempDir(t), "new");
    const env = { LOG_DIR: path.join(parent, "logs") };
    /** antigravityは、MCPのツールの引数を、call_mcp_toolの引数の中に入れる。 */
    const input = (args: Record<string, unknown>) =>
      agent === "claude" ? args : { ServerName: "minecraft", ToolName: "walk", Arguments: args };
    const bot = (toolCallId: string, args: Record<string, unknown>, fields: Record<string, unknown> = {}): Action => ({
      do: "useTool",
      toolCall: { ...mcpCall(agent, "minecraft", "walk"), rawInput: input(args), toolCallId, ...fields },
    });
    const update = (toolCallId: string, fields: Record<string, unknown>): Action => ({
      do: "updateTool",
      update: { toolCallId, ...fields },
    });
    const content = [{ type: "content", content: { type: "text", text: "歩けない" } }];
    const plan: Plan = {
      turns: [
        [
          { do: "reply", text: "前半、" },
          { do: "reply", text: "後半" },
          LOOK,
          // 引数が、あとの更新で、分かれて届く。
          bot("late", {}),
          update("late", { rawInput: input({ direction: "east" }) }),
          update("late", { rawInput: input({ direction: "east", seconds: 3 }) }),
          update("late", { status: "in_progress" }),
          update("late", { status: "failed", rawInput: null, rawOutput: "壁がある" }),
          bot("first", { seconds: 1 }, { status: "failed", rawOutput: "知らない引数" }),
          bot("content", { seconds: 2 }),
          update("content", { status: "failed", content }),
          // claudeは、まだ結果がなくても、空のcontentを付ける。
          bot("none", { seconds: 4 }, { content: [] }),
          update("none", { status: "completed" }),
          bot("lost", { seconds: 5 }),
          { do: "waitInjected", count: 1 },
        ],
        [bot("stopped", { seconds: 6 }), HANG],
      ],
    };
    const extraArgs = ["--model", "test-model"];
    const run = startClient(t, { mcpPort: relay.port, bot: BOT_A, agent, plan, env, extraArgs });
    await run.waitForPrompts(1);
    await waitFor("GET /eventsにつながる", () => relay.opened() === 1, 5_000);
    relay.cutEvents();
    await waitFor("つなぎ直す", () => relay.opened() === 2, 5_000);
    player.chat("こんにちは");
    await run.waitForPrompts(3);
    await waitFor(
      "2回目の応答でツールを使い始める",
      () => run.records("tool").some(({ update }) => update.toolCallId === "stopped"),
      5_000,
    );
    await sleep(500);
    await stop(run);

    const [file] = readLogs(env.LOG_DIR);
    assert.ok(file);
    assert.match(path.basename(file.file), new RegExp(`^\\d{8}T\\d{9}Z-${run.pid}\\.jsonl$`));
    assert.deepEqual([parent, env.LOG_DIR, file.file].map(modeOf), [0o700, 0o700, 0o600]);
    assert.ok(!file.text.includes("合言葉"), "合言葉の確認が記録にある");

    const { rows } = file;
    const expectedKeys: Record<string, string[]> = {
      start: ["bot_id", "agent", "model"],
      prompt: ["text"],
      event: ["text"],
      connection: ["text"],
      reply: ["text"],
      tool: ["started_at", "name", "input", "status", "output"],
      response_end: ["stop_reason", "total_tokens"],
      end: ["reason", "exit_code", "prompts", "events", "total_tokens"],
    };
    for (const row of rows) {
      const { at, type, ...others } = row;
      assert.match(String(at), ISO);
      assert.deepEqual(Object.keys(others).sort(), expectedKeys[String(type)]?.sort(), JSON.stringify(row));
    }
    const ofType = (type: string) => rows.filter((row) => row.type === type);
    assert.deepEqual(pick(rows[0], "type", "bot_id", "agent", "model"), {
      type: "start",
      bot_id: BOT_A,
      agent,
      model: "test-model",
    });
    assert.deepEqual(
      ofType("prompt").map(({ text }) => text),
      [FIRST_PROMPT, SHORT_PROMPT],
    );
    const [event, ...moreEvents] = ofType("event");
    assert.deepEqual(eventsIn(String(event?.text)), [{ type: "chat", player: PLAYER, text: "こんにちは" }]);
    assert.deepEqual(moreEvents, []);
    assert.equal(ofType("connection").length, 2);
    for (const { text } of [...ofType("connection"), ...ofType("event")])
      assert.ok(run.output().includes(String(text)));
    assert.deepEqual(
      ofType("reply").map(({ text }) => text),
      ["前半、後半"],
    );

    const [called, ...tools] = ofType("tool");
    const notified = run.records("tool").map(({ update }) => update);
    const lease = leaseIn(JSON.stringify([run.records("session"), run.records("start")]));
    const masked = (value: unknown) => JSON.parse(JSON.stringify(value).replaceAll(lease, "<lease_id>"));
    assert.deepEqual(pick(called, "name", "status", "input", "output"), {
      name: "get_state",
      status: "completed",
      input: masked(notified.filter(({ toolCallId }) => toolCallId === "tool-1").findLast((u) => u.rawInput)?.rawInput),
      output: masked(notified.find(({ status }) => status === "completed")?.rawOutput),
    });
    assert.ok(tools.every(({ name }) => name === "walk"));
    assert.deepEqual(
      tools.map((row) => pick(row, "status", "input", "output")),
      [
        { status: "failed", input: input({ direction: "east", seconds: 3 }), output: "壁がある" },
        { status: "failed", input: input({ seconds: 1 }), output: "知らない引数" },
        { status: "failed", input: input({ seconds: 2 }), output: content },
        { status: "completed", input: input({ seconds: 4 }), output: null },
        { status: "unfinished", input: input({ seconds: 5 }), output: null },
        { status: "unfinished", input: input({ seconds: 6 }), output: null },
      ],
    );
    for (const { started_at, at } of ofType("tool")) {
      assert.match(String(started_at), ISO);
      assert.ok(String(started_at) <= String(at));
    }
    const ended = rows.findIndex(({ type }) => type === "response_end");
    assert.equal(rows[ended]?.stop_reason, "end_turn");
    assert.equal(rows[ended - 1]?.status, "unfinished", "応答が終わったときに、結果のないツールを書いていない");

    const end = rows.at(-1);
    assert.deepEqual(pick(end, "type", "exit_code", "prompts", "events"), {
      type: "end",
      exit_code: 0,
      prompts: 2,
      events: 1,
    });
    assert.match(String(end?.reason), /SIGINT/);
    assert.match(run.output(), new RegExp(`トークン数の合計: ${end?.total_tokens}\\n`));

    const again = startClient(t, { mcpPort: relay.port, bot: BOT_A, agent, env });
    await again.waitForPrompts(1);
    await stop(again);
    const logs = readLogs(env.LOG_DIR);
    assert.equal(logs.length, 2);
    assert.equal(logs[0]?.text, file.text, "前の記録が変わった");
  });
}

test("条件21: LOG_DIRを省くと、HOMEの下に記録ができる", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const HOME = tempDir(t);
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, env: { HOME, LOG_DIR: "" } });
  await run.waitForPrompts(1);
  await stop(run);
  const [file] = readLogs(path.join(HOME, ".local/share/dwarfs-bot", BOT_A, "logs"));
  assert.equal(file?.rows.at(-1)?.type, "end");
});

test("条件21: LOG_DIRが使えない場所なら、理由を示し、参加せずに終了コード1で終わる", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const log = await openServerLog();
  const dir = tempDir(t);
  const repository = path.join(import.meta.dirname, "../../..");
  fs.symlinkSync(repository, path.join(dir, "link"));
  fs.mkdirSync(path.join(dir, "readonly"), { mode: 0o500 });
  // 同じリポジトリの、ほかのworktree
  fs.mkdirSync(path.join(dir, "worktree/packages/acp-client"), { recursive: true });
  const inRepository = path.join(repository, "acp-client-test-logs");
  const cases = [
    "logs",
    repository,
    inRepository,
    path.join(dir, "link/acp-client-test-logs"),
    path.join(dir, "worktree/logs"),
    path.join(dir, "readonly/logs"),
  ];
  await Promise.all(
    cases.map(async (LOG_DIR) => {
      const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, env: { LOG_DIR } });
      assert.equal(await run.exitCode(), 1, `${LOG_DIR}: ${run.output()}`);
      assert.match(run.output(), /LOG_DIR/);
      assert.equal(run.records("start").length, 0, `${LOG_DIR}: エージェントが起動した`);
    }),
  );
  assert.ok(!fs.existsSync(inRepository), "リポジトリの中にフォルダができた");
  assert.equal(await joins(log), 0);
});

test("条件22: 途中で記録できなくなっても、理由を1回だけ示し、ボットは動き続ける", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const log = await openServerLog();
  const text = "まだ動いています";
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, plan: { rest: [say(text), { do: "sleep", ms: 500 }] } });
  await waitForSaid(log, text);
  fs.rmSync(run.logDir, { recursive: true });
  const removedAt = (await log.lines()).filter((line) => line.endsWith(text)).length;
  await waitForSaid(log, text, removedAt + 3);
  await stop(run);
  assert.equal(run.output().match(/記録/g)?.length, 1, run.output());
});

const compaction = (compactionId: string, status: string, fields: Record<string, unknown> = {}): Action => ({
  do: "compaction",
  update: { sessionUpdate: "compaction_update", compactionId, status, ...fields },
});
const summaryChunk = (compactionId: string, text: string): Action => ({
  do: "compaction",
  update: { sessionUpdate: "compaction_summary_chunk", compactionId, content: { type: "text", text } },
});
const summary = (text: string) => ({ summary: [{ type: "text", text }] });
/** 本物と同じ順の、成功した要約の通知 */
const compacted = (id: string): Action[] => [
  compaction(id, "in_progress"),
  { do: "sleep", ms: 300 },
  compaction(id, "completed", summary("要約の文")),
  { do: "boundary", pre: 100, post: 20 },
  compaction(id, "completed"),
];

test("条件23: 応答の途中で会話が要約されても、同じ応答のまま行動を続ける", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const log = await openServerLog();
  const plan: Plan = { turns: [[...compacted("a"), say("要約のあとです"), HANG]] };
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, plan });
  await waitForSaid(log, "要約のあとです");
  assert.equal(run.records("prompt").length, 1);
  await stop(run);
  const capabilities = run.records("initialize")[0]?.params.clientCapabilities as { session?: unknown } | undefined;
  assert.deepEqual(capabilities?.session, { tokenUsage: {}, compaction: {} });
});

test("条件23: 会話の要約に失敗するか取り消されても、終わらずに続ける", options, async (t) => {
  await assertSurvives(t, "claude", [
    compaction("a", "in_progress"),
    compaction("a", "failed", { error: "要約できない" }),
    compaction("b", "in_progress"),
    compaction("b", "cancelled"),
    LOOK,
  ]);
});

test("条件23: 会話の要約は、ツールを呼んだ回数に数えない", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, plan: { turns: [compacted("a")] } });
  const next = (await run.waitForPrompts(2, 50_000))[1];
  assert.equal(next?.text, SHORT_PROMPT);
  const waited = next.at - (run.records("end")[0]?.at ?? 0);
  assert.ok(waited >= IDLE_WAIT_MS - JITTER_MS, `${waited}ミリ秒で急かされた`);
  await stop(run);
});

test("条件24: 会話の要約は1回に1行ずつ記録され、表示に要約の文は出ない", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const plan: Plan = {
    turns: [
      [
        compaction("full", "in_progress"),
        { do: "sleep", ms: 300 },
        compaction("full", "completed", summary(`全体の要約${LEASE}`)),
        { do: "boundary", pre: 100, post: 20 },
        compaction("full", "completed"),
        compaction("chunks", "in_progress"),
        summaryChunk("chunks", `分かれた要約${LEASE_HEAD}`),
        summaryChunk("chunks", `${LEASE_TAIL}の続き`),
        compaction("chunks", "completed"),
        { do: "boundary", pre: 200, post: 30 },
        compaction("chunks", "completed"),
        compaction("failed", "in_progress"),
        compaction("failed", "failed", { error: `長すぎる${LEASE}` }),
        compaction("failed", "failed", { error: "2回目" }),
        compaction("cancelled", "in_progress"),
        compaction("cancelled", "cancelled"),
        compaction("lost", "in_progress"),
        compaction("lost", "completed", summary("境界のない要約")),
        compaction("lost", "completed"),
        LOOK,
      ],
      [compaction("stopped", "in_progress"), { do: "reply", text: "途中" }, HANG],
    ],
  };
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, plan });
  await run.waitForPrompts(2);
  await waitFor("6回目の要約が始まる", () => run.output().match(/要約.*始/g)?.length === 6, 5_000);
  await stop(run);

  const [file] = readLogs(run.logDir);
  assert.ok(file);
  const { rows } = file;
  const compactions = rows.filter(({ type }) => type === "compaction");
  const none = { pre_tokens: null, post_tokens: null, error: null, summary: null };
  assert.deepEqual(
    compactions.map(({ at, type, started_at, ...others }) => others),
    [
      { ...none, status: "completed", pre_tokens: 100, post_tokens: 20, summary: "全体の要約<lease_id>" },
      { ...none, status: "completed", pre_tokens: 200, post_tokens: 30, summary: "分かれた要約<lease_id>の続き" },
      { ...none, status: "failed", error: "長すぎる<lease_id>" },
      { ...none, status: "cancelled" },
      { ...none, status: "completed", summary: "境界のない要約" },
      { ...none, status: "unfinished" },
    ],
  );
  for (const { at, started_at } of compactions) assert.match(String(started_at), ISO, String(at));
  const [first] = compactions;
  const took = Date.parse(String(first?.at)) - Date.parse(String(first?.started_at));
  assert.ok(took >= 250, `started_atが、始まりの通知の時刻でない: ${took}ミリ秒`);
  const ended = rows.findIndex(({ type }) => type === "response_end");
  assert.equal(rows[ended - 1]?.summary, "境界のない要約", "応答が終わったときに書いていない");
  assert.equal(rows.at(-1)?.type, "end");

  const shown = run.output();
  assert.equal(shown.match(/要約.*成功/g)?.length, 3, shown);
  assert.equal(shown.match(/要約.*失敗.*長すぎる<lease_id>/g)?.length, 1, shown);
  assert.equal(shown.match(/要約.*取り消/g)?.length, 1, shown);
  assert.doesNotMatch(shown, /全体の要約|分かれた要約|境界のない要約|2回目/);
  assert.ok(!file.text.includes(leaseIn(JSON.stringify(run.records("session")))), "記録にlease_idがある");
});

test("条件24: 要約の通知が省かれたり、前後したりしても、トークン数は正しい要約に記録される", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const plan: Plan = {
    turns: [
      [
        // 始まりの通知がない。
        { do: "boundary", pre: 100, post: 20 },
        compaction("a", "completed", summary("1つ目")),
        { do: "reply", text: "前半、" },
        compaction("a", "completed"),
        { do: "reply", text: "後半" },
        // compact_boundaryが届かない。
        compaction("b", "in_progress"),
        compaction("b", "completed"),
        // 次の要約では、終わりの通知より先に届く。
        compaction("c", "in_progress"),
        { do: "boundary", pre: 300, post: 40 },
        compaction("c", "completed"),
        compaction("unknown", "toString"),
        LOOK,
      ],
      [HANG],
    ],
  };
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, plan });
  await run.waitForPrompts(2);
  await stop(run);
  const rows = readLogs(run.logDir)[0]?.rows ?? [];
  // 書いた順になるので、応答の終わりまで待ったbが最後になる。
  assert.deepEqual(
    rows
      .filter(({ type }) => type === "compaction")
      .map(({ status, pre_tokens, post_tokens, summary }) => [status, pre_tokens, post_tokens, summary]),
    [
      ["completed", 100, 20, "1つ目"],
      ["completed", 300, 40, null],
      ["completed", null, null, null],
    ],
  );
  assert.deepEqual(
    rows.filter(({ type }) => type === "reply").map(({ text }) => text),
    ["前半、後半"],
  );
  assert.equal(run.output().match(/要約.*始/g)?.length, 2, run.output());
});

test("条件25: 要約で使った見積もりを足して上限に達すると、応答の途中でも終了コード0で終わる", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  // 応答の始めの10と、pre_tokensの1000で、上限に達する。
  const plan: Plan = { turns: [[{ do: "boundary", pre: 1_000, post: 20 }, HANG]] };
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, plan, env: { MAX_TOKENS: "1005" } });
  const [first] = await run.waitForPrompts(1);
  await assertEnds(run, 0, first?.at);
  assert.match(run.output(), /MAX_TOKENS/);
  assert.equal(run.records("end").length, 0);
});

test("条件25: 要約で使った見積もりは、応答の終わりに累計が届くと、累計に置き換わる", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  // 応答の途中では1110、終わりの累計では810。見積もりを残すと1810になり、上限を超える。
  const boundary: Action = { do: "boundary", pre: 1_000, post: 20, used: 700 };
  const plan: Plan = { turns: [[boundary, { do: "tokens", count: 100 }, LOOK], [HANG]] };
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, plan, env: { MAX_TOKENS: "1115" } });
  await run.waitForPrompts(2);
  await stop(run);
  const rows = readLogs(run.logDir)[0]?.rows ?? [];
  assert.equal(rows.find(({ type }) => type === "response_end")?.total_tokens, 810);
});
