#!/usr/bin/env node
// 本物の代わりに起動する、決まった動きをするACPのエージェント。AGENT_COMMANDで指定する。
// 動きはFAKE_AGENT_PLANで決め、受け取ったものはFAKE_AGENT_RECORDのファイルに1行ずつ書く。
// 差し込みとトークン数の報告は、起動時の引数で見分けて、claudeとagyのそれぞれの方法をまねる。
import fs from "node:fs";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

export type AgentName = "claude" | "antigravity";

/**
 * 1回の応答での動き。書いた順に行い、最後に応答を終える。差し込まれても、残りの動きを続ける。
 * 文字列の中のLEASEは、指示から読み取ったlease_idに置き換える。LEASE_HEADとLEASE_TAILは、その前半と後半に置き換える。
 */
export type Action =
  /** ツールを呼ぶ。 */
  | { do: "call"; tool: string; args?: Record<string, unknown> }
  | { do: "sleep"; ms: number }
  /** この応答の間に、差し込みがcount回届くまで待つ。 */
  | { do: "waitInjected"; count: number }
  /** 応答を終えない。 */
  | { do: "hang" }
  | { do: "crash"; stderr?: string }
  | { do: "error" }
  /** 許可を求め、返事を記録する。 */
  | { do: "ask"; toolCall: Record<string, unknown> }
  /** ツールを使い始めたと通知する。 */
  | { do: "useTool"; toolCall: Record<string, unknown> }
  /** 使い始めたツールの続きを通知する。 */
  | { do: "updateTool"; update: Record<string, unknown> }
  /** 文章を書く。 */
  | { do: "reply"; text: string }
  /** モデルを1回呼び、count個のトークンを使ったと報告する。 */
  | { do: "tokens"; count: number }
  /** 会話の要約について通知する。クライアントが対応を宣言していなければ、本物と同じく、ツールとして通知する。 */
  | { do: "compaction"; update: Record<string, unknown> }
  /** compact_boundaryを、頼まれていれば送る。usedは要約で使った数で、応答の終わりの累計だけに入れる。 */
  | { do: "boundary"; pre: number; post: number; used?: number };

export type Plan = {
  /** 応答ごとの動き。足りなければ、restの動きをする。 */
  turns?: Action[][];
  /** 省くと、何もせずに応答を終える。 */
  rest?: Action[];
  failInitialize?: boolean;
  /** initializeに答えない。 */
  hangInitialize?: boolean;
  ignoreSigterm?: boolean;
  reportsNoTokens?: boolean;
  /** claudeの方法で最初に差し込まれたとき、受け取らずに応答を終える。 */
  endsOnFirstSteering?: boolean;
  /** antigravityの合言葉の確認への答え方。省くと正しく答える。 */
  passphrase?: "wrong" | "useTool";
  /** claudeが応答の始めに知らせる、使えるツールの一覧。nullなら知らせない。省くとMCPのツールだけにする。 */
  tools?: string[] | null;
};

export type AgentRecord =
  | { type: "process"; pid: number }
  | { type: "start"; args: string[]; env: string[]; files: Record<string, string> }
  | { type: "initialize"; params: Record<string, unknown> }
  | { type: "session"; params: Record<string, unknown> }
  | { type: "model"; modelId: string }
  | { type: "passphrase"; at: number; text: string }
  /** 届いたプロンプト。injectedは、応答の途中で差し込まれたもの */
  | { type: "prompt"; at: number; text: string; injected: boolean }
  /** 動きをすべて終えて、応答を終えた。 */
  | { type: "end"; at: number }
  /** ツールについて通知した内容 */
  | { type: "tool"; update: Record<string, unknown> }
  | { type: "cancel" }
  | { type: "permission"; title: string; allowed: boolean };

/** 進行中の応答。answerは、いま待っているsession/promptに返事をする。 */
type Turn = { injected: number; answer(response: Response): void };
type Response = { stopReason: "end_turn" | "cancelled"; usage?: { totalTokens: number } };
type Steering = { prompt: { text: string }[]; _meta?: { steering?: { idleBehavior?: string } } };

/** 例の文章と取り違えないための、lease_idに置き換える印 */
export const LEASE = "{{lease_id}}";
export const LEASE_HEAD = "{{lease_head}}";
export const LEASE_TAIL = "{{lease_tail}}";
const PASSPHRASE = /確認の合言葉は「(.+)」です。/;
/** 何もしない応答でも、モデルを1回呼んだ分を報告する。 */
const TOKENS_PER_TURN = 10;

/** 本物のエージェントが送ってきた形に合わせた、MCPのツールの呼び出し。claudeの引数は、あとの更新で届く。 */
export const mcpCall = (agentName: AgentName, serverName: string, tool: string, args: Record<string, unknown> = {}) =>
  agentName === "claude"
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
        rawInput: { ServerName: serverName, ToolName: tool, Arguments: args },
      };

function main(): void {
  const recordFile = process.env.FAKE_AGENT_RECORD;
  if (!recordFile) throw new Error("FAKE_AGENT_RECORDがない");
  const plan = JSON.parse(process.env.FAKE_AGENT_PLAN ?? "{}") as Plan;
  const record = (entry: AgentRecord) => fs.appendFileSync(recordFile, `${JSON.stringify(entry)}\n`);
  const args = process.argv.slice(2);
  const name: AgentName = args.includes("acp") ? "antigravity" : "claude";
  record({ type: "process", pid: process.pid });
  if (plan.ignoreSigterm) process.on("SIGTERM", () => {});

  let instructions = "";
  let mcpUrl = "";
  let lease = "";
  /** session/newで送るように頼まれた、Claude Codeのsystemメッセージの種類 */
  let wanted: unknown[] = [];
  let declaresCompaction = false;
  let turns = 0;
  let toolCalls = 0;
  let running: Turn | undefined;
  /** 会話のはじめからの合計と、いまの応答での合計 */
  let sessionTokens = 0;
  let responseTokens = 0;

  const connection = agent({ name: "fake" })
    .onRequest(methods.agent.initialize, async ({ params }) => {
      record({ type: "initialize", params: params as unknown as Record<string, unknown> });
      declaresCompaction = Boolean(params.clientCapabilities?.session?.compaction);
      if (plan.failInitialize) throw new Error("起動に失敗した");
      if (plan.hangInitialize) await sleep(600_000);
      return {
        protocolVersion: 1,
        agentCapabilities: {
          mcpCapabilities: { http: true },
          sessionCapabilities: { systemPrompt: { mode: { override: {} } } },
        },
        ...(name === "claude" ? { _meta: { steering: { supported: true } } } : {}),
      };
    })
    .onRequest(methods.agent.session.new, ({ params }) => {
      const files = readFiles(params.cwd);
      record({ type: "start", args, env: Object.keys(process.env), files });
      record({ type: "session", params: params as unknown as Record<string, unknown> });
      const [server] = params.mcpServers;
      mcpUrl = server && "url" in server ? server.url : "";
      const [block] = params.systemPrompt?.content ?? [];
      instructions = block?.type === "text" ? block.text : Object.values(files).join("\n");
      lease = /`lease_id`には、必ず`([^`]+)`を渡して/.exec(instructions)?.[1] ?? "";
      const { emitRawSDKMessages = [] } = (params._meta?.claudeCode ?? {}) as {
        emitRawSDKMessages?: { type: string; subtype: string }[];
      };
      wanted = emitRawSDKMessages.filter(({ type }) => type === "system").map(({ subtype }) => subtype);
      return { sessionId: "fake-session" };
    })
    .onRequest(
      "session/set_model",
      (params) => params as { modelId: string },
      ({ params }) => {
        record({ type: "model", modelId: params.modelId });
        return {};
      },
    )
    .onNotification(methods.agent.session.cancel, () => {
      record({ type: "cancel" });
      answer("cancelled");
      running = undefined;
    })
    .onRequest(
      "_session/steering",
      (params) => params as Steering,
      ({ params }) => {
        if (name !== "claude") throw new Error("このエージェントは、_session/steeringに対応していない");
        if (params._meta?.steering?.idleBehavior !== "promptRequired") throw new Error("promptRequiredの指定がない");
        if (plan.endsOnFirstSteering) {
          plan.endsOnFirstSteering = false;
          answer("end_turn");
          running = undefined;
        }
        if (!running) return { outcome: "promptRequired", reason: "noRunningTurn" };
        running.injected++;
        record({ type: "prompt", at: Date.now(), text: params.prompt[0]?.text ?? "", injected: true });
        return { outcome: "injected" };
      },
    )
    .onRequest(methods.agent.session.prompt, async ({ params }) => {
      const [block] = params.prompt;
      const text = block?.type === "text" ? block.text : "";
      if (text.includes("合言葉だけを答えて")) {
        record({ type: "passphrase", at: Date.now(), text });
        if (plan.passphrase === "useTool") await notifyTool({ name: "read_file", title: "File minecraft.md" });
        const reply = plan.passphrase === "wrong" ? "記載されていません" : (PASSPHRASE.exec(instructions)?.[1] ?? "");
        await notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } });
        return { stopReason: "end_turn" as const };
      }

      if (running && name === "claude") throw new Error("応答の途中に、session/promptが届いた");
      record({ type: "prompt", at: Date.now(), text, injected: running !== undefined });
      const { promise, resolve, reject } = Promise.withResolvers<Response>();
      if (running) {
        // agyは、前の応答をすぐに終え、残りの動きを、次の応答として続ける。
        answer("end_turn");
        running.injected++;
        running.answer = resolve;
      } else {
        running = { injected: 0, answer: resolve };
        act(plan.turns?.[turns++] ?? plan.rest ?? [], running).catch(reject);
      }
      return promise;
    })
    .connect(
      ndJsonStream(
        Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
        Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
      ),
    );

  const notify = (update: Record<string, unknown>) =>
    connection.client.notify("session/update", { sessionId: "fake-session", update } as never);
  /** Claude Codeのsystemメッセージを、session/newで頼まれていれば、そのまま送る。 */
  async function notifySystem(subtype: string, fields: Record<string, unknown>): Promise<void> {
    if (!wanted.includes(subtype)) return;
    const message = { type: "system", subtype, ...fields };
    await connection.client.notify("_claude/sdkMessage", { sessionId: "fake-session", message } as never);
  }
  const fillLease = (text: string) =>
    text.replaceAll(LEASE, lease).replaceAll(LEASE_HEAD, lease.slice(0, 10)).replaceAll(LEASE_TAIL, lease.slice(10));
  const notifyToolUpdate = (update: Record<string, unknown>) => {
    record({ type: "tool", update });
    return notify(update);
  };
  const notifyTool = (toolCall: Record<string, unknown>) =>
    notifyToolUpdate({
      sessionUpdate: "tool_call",
      toolCallId: `tool-${++toolCalls}`,
      status: "in_progress",
      ...toolCall,
    });

  /** 待っているsession/promptに返事をする。agyは、応答の中での合計を返事に付ける。 */
  function answer(stopReason: Response["stopReason"]): void {
    const usage = { usage: { totalTokens: responseTokens } };
    running?.answer({ stopReason, ...(name === "antigravity" && !plan.reportsNoTokens ? usage : {}) });
    responseTokens = 0;
  }

  /** 動きをすべて行い、応答を終える。途中で応答が終わっていれば、返事はしない。 */
  async function act(actions: Action[], turn: Turn): Promise<void> {
    if (plan.tools !== null) await notifySystem("init", { tools: plan.tools ?? ["mcp__minecraft__say"] });
    await useTokens(TOKENS_PER_TURN);
    for (const action of actions) await run(JSON.parse(fillLease(JSON.stringify(action))), turn);
    if (running !== turn) return;
    if (name === "claude" && !plan.reportsNoTokens) {
      await notify({
        sessionUpdate: "usage_update",
        used: 1,
        size: 1_000_000,
        cumulativeUsage: { totalTokens: sessionTokens },
      });
    }
    record({ type: "end", at: Date.now() });
    answer("end_turn");
    running = undefined;
  }

  async function useTokens(count: number): Promise<void> {
    if (plan.reportsNoTokens) return;
    sessionTokens += count;
    responseTokens += count;
    if (name === "claude") return notify({ sessionUpdate: "token_usage", usage: { totalTokens: count } });
    const turnUsage = { totalTokens: responseTokens };
    return notify({ sessionUpdate: "usage_update", used: 1, size: 1_000_000, _meta: { antigravity: { turnUsage } } });
  }

  async function run(action: Action, turn: Turn): Promise<void> {
    switch (action.do) {
      case "call":
        return call(action.tool, action.args ?? {});
      case "sleep":
        return sleep(action.ms);
      case "waitInjected":
        while (turn.injected < action.count) await sleep(20);
        return;
      case "hang":
        return sleep(600_000);
      case "crash":
        if (action.stderr) fs.writeSync(process.stderr.fd, action.stderr);
        return process.exit(3);
      case "error":
        throw new Error("利用枠を使い切った");
      case "useTool":
        return notifyTool(action.toolCall);
      case "updateTool":
        return notifyToolUpdate({ sessionUpdate: "tool_call_update", ...action.update });
      case "reply":
        return notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: action.text } });
      case "tokens":
        return useTokens(action.count);
      case "compaction":
        if (declaresCompaction) return notify(action.update);
        return notifyTool({ title: "Compact conversation", _meta: { claudeCode: { toolName: "compact" } } });
      case "boundary":
        sessionTokens += action.used ?? 0;
        return notifySystem("compact_boundary", {
          compact_metadata: { trigger: "auto", pre_tokens: action.pre, post_tokens: action.post },
        });
      case "ask": {
        const reply = await connection.client.request(methods.client.session.requestPermission, {
          sessionId: "fake-session",
          toolCall: { toolCallId: "tool-1", ...action.toolCall } as never,
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        });
        const allowed = reply.outcome.outcome === "selected" && reply.outcome.optionId === "allow";
        return record({ type: "permission", title: String(action.toolCall.title), allowed });
      }
    }
  }

  async function call(tool: string, toolArgs: Record<string, unknown>): Promise<void> {
    const allArgs = { lease_id: lease, ...toolArgs };
    await notifyTool(mcpCall(name, "minecraft", tool, allArgs));
    const update = { sessionUpdate: "tool_call_update", toolCallId: `tool-${toolCalls}` };
    if (name === "claude") await notifyToolUpdate({ ...update, rawInput: allArgs });
    const client = new Client({ name: "fake", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl)));
    const result = await client.callTool({ name: tool, arguments: allArgs });
    if (result.isError) throw new Error(`${tool}に失敗した: ${JSON.stringify(result.content)}`);
    const rawOutput = name === "claude" ? result.content : JSON.stringify(result.content);
    await notifyToolUpdate({ ...update, status: "completed", rawOutput });
    await client.close();
  }
}

/** 作業フォルダのファイルを、相対パスと中身の組にする。 */
function readFiles(cwd: string): Record<string, string> {
  return Object.fromEntries(
    fs
      .readdirSync(cwd, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .map((file) => [path.relative(cwd, file), fs.readFileSync(file, "utf8")]),
  );
}

if (import.meta.main) main();
