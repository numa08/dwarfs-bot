// GOAL.mdの「合格条件」を確かめる。先に pnpm server start を実行しておく。
// テスト名の「条件N」は、合格条件の番号を表す。
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { connectTestRcon, loadTestServer, type TestServer } from "@dwarfs-bot/test-server/connection";
import { openServerLog, type ServerLog } from "@dwarfs-bot/test-server/log";
import type { Rcon } from "@dwarfs-bot/test-server/rcon";
import { resetPlayer } from "@dwarfs-bot/test-server/reset";
import {
  BOT_A,
  connect,
  freePort,
  players,
  startServer,
  waitFor,
  waitUntilGone,
} from "../../mcp-server/tests/harness.ts";
import type { Action, Plan } from "./fake-agent.ts";
import { type AgentName, type ClientRun, PERSONA, positionOf, startClient, stateIn } from "./harness.ts";

const AGENTS: AgentName[] = ["claude", "antigravity"];
const DEFAULT_MODELS = { claude: "haiku", antigravity: "gemini-4-hydrogen-low" };
const HANG: Action = { do: "hang" };
/** 受信の時刻で測るので、わずかなずれを許す。 */
const JITTER_MS = 200;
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

const expectedInstructions = (lease: string) =>
  `あなたはMinecraftのボット\`${BOT_A}\`です。すでにワールドに参加しています。

届くメッセージは、人間の発言ではなく、プログラムが自動で送る、あなたの今の状態と周りの情報です。読んで次の行動を決め、ツールを呼んでください。ツールを呼んだら、動き終わるのを待たずに、短く返答を終えてください。体を動かす操作は、返答を終えても続きます。動いている間にも、新しい情報が届きます。文章だけの返答は、ゲーム内の誰にも見えません。

ツールの\`lease_id\`には、必ず\`${lease}\`を渡してください。参加と退出はプログラムが行います。

${PERSONA.trimEnd()}`;

for (const agent of AGENTS) {
  test(`条件1、5、14: ${agent}でボットが参加し、発言し、上限の回数で終わる`, options, async (t) => {
    const mcp = await startServer(t, server, rcon);
    const log = await openServerLog();
    const plan: Plan = { turns: [[{ do: "say", text: "こんにちは" }]] };
    const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, agent, plan, env: { MAX_PROMPTS: "3" } });
    await waitForJoin();
    await run.waitForPrompts(3);
    await assertEnds(run, 0);

    assert.equal(run.records("prompt").length, 3);
    assert.equal(await joins(log), 1);
    const said = (await log.lines()).filter((line) => line.endsWith(`<${BOT_A}> こんにちは`));
    assert.equal(said.length, 1, "発言がログに出ていない");
    const received = JSON.stringify([run.records("session"), run.records("start")]);
    const lease = /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/.exec(received)?.[0];
    assert.ok(lease);
    assert.ok(!run.output().includes(lease), "表示にlease_idがある");
  });
}

test("条件2: claudeに渡す指示と設定が、仕様と一致する", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, env: { MAX_PROMPTS: "1" } });
  await assertEnds(run, 0);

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
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, agent: "antigravity", env: { MAX_PROMPTS: "1" } });
  await assertEnds(run, 0);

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
  const env = { MAX_PROMPTS: "1" };
  const extraArgs = ["--model", "test-model"];
  const claude = startClient(t, { mcpPort: mcp.port, bot: BOT_A, env, extraArgs });
  await assertEnds(claude, 0);
  assert.match(JSON.stringify(claude.records("session")), /"model":"test-model"/);
  const antigravity = startClient(t, { mcpPort: mcp.port, bot: BOT_A, agent: "antigravity", env, extraArgs });
  await assertEnds(antigravity, 0);
  assert.equal(antigravity.records("model")[0]?.modelId, "test-model");
});

test("条件3、15: 待っている間にtpで動かすと、3秒以内に、RCONと同じ位置が届く", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, env: { MAX_INTERVAL_SECONDS: "8" } });
  await run.waitForPrompts(1);
  await resetPlayer(rcon, BOT_A);
  // 戻した状態が送られ、同じ内容が最長の間隔を空けてもう一度届くまで待つ。
  const isRepeated = () => {
    const prompts = run.records("prompt");
    const [previous, last] = prompts.slice(-2);
    return previous !== undefined && last !== undefined && previous.text === last.text;
  };
  await waitFor("同じ内容のプロンプトが続けて届く", isRepeated, 40_000);
  const [previous, last] = run.records("prompt").slice(-2);
  assert.ok(previous && last);
  assert.ok(last.at - previous.at >= 8_000 - JITTER_MS, "変化がないのに、最長の間隔より早く届いた");
  assert.ok(last.at - previous.at < 11_000, "最長の間隔を過ぎても届かなかった");

  await sleep(1_500);
  const movedAt = Date.now();
  const count = run.records("prompt").length;
  await rcon.send(`tp ${BOT_A} 10.25 -60 -3.5`);
  const next = (await run.waitForPrompts(count + 1))[count];
  assert.ok(next && next.at - movedAt < 3_000, "動かしてから3秒以内に届かなかった");
  assert.deepEqual(stateIn(next.text).position, await positionOf(rcon, BOT_A));
});

test("条件4: OBSERVE_TOOLSにないツールは名前を表示して飛ばし、あるツールの結果だけを送る", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const env = { OBSERVE_TOOLS: "get_state,no_such_tool", MAX_PROMPTS: "1" };
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, env });
  await assertEnds(run, 0);
  assert.match(run.output(), /no_such_tool/);
  const [prompt] = run.records("prompt");
  assert.deepEqual(prompt?.text.match(/^## .+$/gm), ["## get_state"]);
});

test("条件6: 応答を終えないと打ち切られ、次のプロンプトが届く", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const env = { RESPONSE_LIMIT_SECONDS: "3", MAX_PROMPTS: "2" };
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, plan: { turns: [[HANG]] }, env });
  const [first, second] = await run.waitForPrompts(2);
  assert.ok(first && second && second.at - first.at >= 3_000 - JITTER_MS);
  await assertEnds(run, 0);
});

test("条件6: 打ち切りにも応じなければ、終了コード1で終わり、ボットがいなくなる", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const plan: Plan = { turns: [[{ do: "hang", stubborn: true }]] };
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, plan, env: { RESPONSE_LIMIT_SECONDS: "2" } });
  await run.waitForPrompts(1);
  await assertEnds(run, 1);
  assert.equal(run.records("prompt").length, 1);
});

test("条件7: 応答の途中でMAX_SECONDSに達すると、終了コード0で終わり、ボットがいなくなる", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, plan: { turns: [[HANG]] }, env: { MAX_SECONDS: "4" } });
  await run.waitForPrompts(1);
  await assertEnds(run, 0);
  assert.equal(run.records("prompt").length, 1);
});

const stops: [name: string, signal: NodeJS.Signals, plan: Plan][] = [
  ["SIGINT", "SIGINT", {}],
  ["SIGTERM", "SIGTERM", {}],
  ["SIGTERMを無視するエージェントでのSIGINT", "SIGINT", { ignoreSigterm: true }],
];
for (const [name, signal, plan] of stops) {
  test(`条件8: 応答の途中の${name}で、10秒以内に終了コード0で片付く`, options, async (t) => {
    const mcp = await startServer(t, server, rcon);
    const turns = [[{ do: "hang", stubborn: true } as const]];
    const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, plan: { ...plan, turns } });
    await run.waitForPrompts(1);
    assert.deepEqual(await players(rcon), [BOT_A]);
    const since = Date.now();
    run.signal(signal);
    await assertEnds(run, 0, since);
  });
}

const failures: [name: string, plan: Plan, prompts: number][] = [
  ["途中で異常終了した", { turns: [[], [{ do: "crash" }]] }, 2],
  ["session/promptにエラーを返した", { turns: [[], [{ do: "error" }]] }, 2],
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

test("条件10: kickされると、終了コード1で終わり、参加し直さない", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const log = await openServerLog();
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A });
  await run.waitForPrompts(1);
  assert.match(await rcon.send(`kick ${BOT_A}`), /Kicked/);
  await assertEnds(run, 1);
  assert.equal(await joins(log), 1);
});

test("条件11: クライアントが強制終了されても、期限のあと10秒以内にボットがいなくなる", options, async (t) => {
  const leaseMs = 8_000;
  const mcp = await startServer(t, server, rcon, { LEASE_SECONDS: String(leaseMs / 1_000) });
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A });
  await run.waitForPrompts(1);
  run.signal("SIGKILL");
  assert.equal(await run.exitCode(), null);
  const killedAt = Date.now();
  await sleep(1_000);
  assert.deepEqual(await players(rcon), [BOT_A], "期限より前にいなくなった");
  await sleep(leaseMs - 1_000);
  await waitUntilGone(rcon, BOT_A, killedAt + leaseMs);
});

test("条件12: 死亡しても復活し、プロンプトが届き続ける", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A });
  await run.waitForPrompts(1);
  // 参加した直後のkillでは、ボットが死亡しないことがある。
  await sleep(1_000);
  const log = await openServerLog();
  assert.match(await rcon.send(`kill ${BOT_A}`), /^Killed/);
  const died = async () => (await log.lines()).some((line) => line.endsWith(`${BOT_A} was killed`));
  await waitFor("死亡がログに出る", died, 5_000);
  const prompts = await run.waitForPrompts(run.records("prompt").length + 2);
  assert.equal(stateIn(prompts.at(-1)?.text ?? "").health, 20);
  assert.deepEqual(await players(rcon), [BOT_A]);
});

test("条件4、13: 参加する前に誤りが分かれば、理由を示し、参加せずに終了コード1で終わる", options, async (t) => {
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
    [/MAX_PROMPTS/, { ...base, env: { MAX_PROMPTS: "0" } }],
    [/MAX_TOKENS/, { ...base, env: { MAX_TOKENS: "0" } }],
    [/MAX_SECONDS/, { ...base, env: { MAX_SECONDS: "1.5" } }],
    [/MAX_SECONDS/, { ...base, env: { MAX_SECONDS: "2147484" } }],
    [/RESPONSE_LIMIT_SECONDS/, { ...base, env: { RESPONSE_LIMIT_SECONDS: "2m" } }],
    [/MAX_INTERVAL_SECONDS/, { ...base, env: { MIN_INTERVAL_SECONDS: "5", MAX_INTERVAL_SECONDS: "4" } }],
    [/no_such_tool/, { ...base, env: { OBSERVE_TOOLS: "no_such_tool" } }],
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

test("条件15: 状態が変わり続けても、最短の間隔より早くは送らない", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const env = { MIN_INTERVAL_SECONDS: "2", MAX_INTERVAL_SECONDS: "20" };
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, env });
  await run.waitForPrompts(1);
  for (let i = 0; run.records("prompt").length < 4; i++) {
    assert.ok(i < 100, "状態が変わっているのに、プロンプトが届かない");
    await rcon.send(`tp ${BOT_A} ${i % 20}.5 -60 0.5`);
    await sleep(150);
  }
  const times = run.records("prompt").map(({ at }) => at);
  for (const [i, at] of times.slice(1).entries()) {
    const gap = at - (times[i] ?? 0);
    assert.ok(gap >= 2_000 - JITTER_MS, `${gap}ミリ秒で次が届いた`);
    assert.ok(gap < 4_000, `変わったのに、${gap}ミリ秒かかった`);
  }
});

/** 本物のエージェントが送ってきた形に合わせた、ツールの呼び出し。 */
const mcpCall = (agent: AgentName, serverName: string, tool: string) =>
  agent === "claude"
    ? {
        title: `${serverName}/${tool}`,
        kind: "other",
        rawInput: {},
        _meta: { claudeCode: { toolName: `mcp__${serverName}__${tool}` } },
      }
    : {
        title: `${serverName}/${tool}`,
        kind: "execute",
        name: "call_mcp_tool",
        rawInput: { ServerName: serverName, ToolName: tool, Arguments: {} },
      };
const shellCall = (agent: AgentName) =>
  agent === "claude"
    ? { title: "id", kind: "execute", rawInput: { command: "id" }, _meta: { claudeCode: { toolName: "Bash" } } }
    : { title: "id", kind: "execute", name: "run_command", rawInput: { CommandLine: "id" } };

for (const agent of AGENTS) {
  test(`条件16: ${agent}の許可の要求は、このMCPサーバーのツールだけに応じる`, options, async (t) => {
    const mcp = await startServer(t, server, rcon);
    const calls = [mcpCall(agent, "minecraft", "say"), mcpCall(agent, "other", "say"), shellCall(agent)];
    const plan: Plan = { turns: [calls.map((toolCall) => ({ do: "ask", toolCall }))] };
    const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, agent, plan, env: { MAX_PROMPTS: "1" } });
    await assertEnds(run, 0);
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
  test(`条件17: 合言葉の確認に失敗したら（${passphrase}）、情報を送らずに終了コード1で終わる`, options, async (t) => {
    const mcp = await startServer(t, server, rcon);
    const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, agent: "antigravity", plan: { passphrase } });
    await assertEnds(run, 1);
    assert.equal(run.records("passphrase").length, 1);
    assert.equal(run.records("prompt").length, 0);
    assert.match(run.output(), /合言葉|定義/);
  });
}

const reports: [name: string, agent: AgentName, turns: Action[][]][] = [
  // 足し合わせると、2回目で上限に達する。累計として扱えば、3回目で達する。
  ["累計を報告する", "claude", [100, 250, 300].map((cumulative) => [{ do: "usage", cumulative }])],
  ["応答ごとの数を報告する", "antigravity", [100, 100, 100].map((response) => [{ do: "usage", response }])],
];
for (const [name, agent, turns] of reports) {
  test(
    `条件18: ${name}エージェントでは、合計がMAX_TOKENSに達した応答のあとに、終了コード0で終わる`,
    options,
    async (t) => {
      const mcp = await startServer(t, server, rcon);
      const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, agent, plan: { turns }, env: { MAX_TOKENS: "300" } });
      await assertEnds(run, 0);
      assert.equal(run.records("prompt").length, 3);
      assert.match(run.output(), /MAX_TOKENS/);
    },
  );
}

test("条件18: トークン数を報告しないエージェントでは、MAX_PROMPTSまで続く", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const run = startClient(t, { mcpPort: mcp.port, bot: BOT_A, env: { MAX_TOKENS: "1", MAX_PROMPTS: "2" } });
  await assertEnds(run, 0);
  assert.equal(run.records("prompt").length, 2);
});
