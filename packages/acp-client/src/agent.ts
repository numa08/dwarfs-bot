// エージェントを子プロセスとして起動し、ACPでプロンプトを送る。
import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { client, methods, ndJsonStream, type ToolCallUpdate } from "@agentclientprotocol/sdk/unstable";
import { trackCompactions } from "./compactions.ts";
import type { WriteLog } from "./log.ts";
import {
  type Command,
  type Launch,
  MCP_SERVER_NAME,
  missingToolError,
  type Service,
  type ToolCall,
} from "./services.ts";

const TERMINATE_LIMIT_MS = 2_000;
/** 差し込めなかったとき、応答が終わらなくても、もう一度試すまでの時間。応答の始まる直前にも、差し込めないため。 */
const STEER_RETRY_MS = 200;
/** プロセスが終わる前後に、標準エラー出力の残りと、終わった理由が届くのを待つ時間 */
const STDERR_WAIT_MS = 500;
const EXIT_WAIT_MS = 1_000;
/** 異常終了したときに表示する、標準エラー出力の末尾の文字数 */
const STDERR_TAIL = 2_000;

export type AgentOptions = {
  service: Service;
  command: Command;
  launch: Launch;
  mcpUrl: string;
  startLimitMs: number;
  /** 送った文章と、エージェントの様子を表示する。 */
  show(text: string): void;
  log: WriteLog;
  /** 報告されたトークン数の合計が変わるたびに呼ぶ。上限に達していればfalseを返し、次のプロンプトを送らせない。 */
  onTokens(total: number): boolean;
};

export type Agent = {
  /** 起動と確認が終わり、プロンプトを送れるようになるまで待つ。時間がかかりすぎたら、エラーを投げる。 */
  ready: Promise<void>;
  /** 異常が起きたら拒否する。 */
  failed: Promise<never>;
  /** 応答していなければ、プロンプトを送る。応答中か、割り込みを届けている途中なら、何もしない。 */
  prompt(text: string): void;
  /** 応答中かどうかによらず、すぐに届ける。最初のプロンプトより前に渡されたら、そのすぐあとに届ける。 */
  interject(text: string): void;
  /** 応答が終わるまで待つ。usedToolは、その応答でツールを呼んだかどうか */
  idle(): Promise<{ usedTool: boolean }>;
  /** 応答が始まるか、時間が過ぎるまで待ち、応答中かどうかを返す。 */
  busyWithin(ms: number): Promise<boolean>;
  /** 送ったプロンプトと、割り込みの回数 */
  sent: { prompts: number; interjections: number };
  totalTokens(): number;
  /** プロセスを終わらせ、作業フォルダを消す。 */
  stop(): Promise<void>;
};

/** 結果が届いていないツールの呼び出し */
type PendingCall = {
  startedAt: string;
  name: string;
  /** 実在しないツールの呼び出しかもしれず、結果で確かめる。 */
  unlisted: boolean;
  input?: unknown;
  rawOutput?: unknown;
  content?: unknown;
};

/** Claude Codeから、そのまま届くメッセージ */
type SystemMessage = {
  type?: string;
  subtype?: string;
  tools?: unknown;
  compact_metadata?: { pre_tokens?: number; post_tokens?: number };
};

export function startAgent(options: AgentOptions): Agent {
  const { service, command, launch, mcpUrl, startLimitMs, show, log, onTokens } = options;
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "dwarfs-bot-agent-"));
  for (const [name, content] of Object.entries(launch.files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    fs.writeFileSync(path.join(cwd, name), content);
  }

  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(CLAUDE|ANTHROPIC)/.test(name)));
  // 端末のCtrl+Cが直接届いて、先に終わらないように、別のプロセスグループにする。
  const child = spawn(command.file, command.args, {
    cwd,
    env: { ...env, ...command.env },
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    stderr = (stderr + text).slice(-STDERR_TAIL);
  });
  // 終わったプロセスに書き込んだときのエラー。プロセスが終わったことは、下のexitで知る。
  child.stdin.on("error", () => {});

  /** 異常が起きたら拒否する。応答を待っている間も、すぐに気づくために使う。 */
  const { promise: failed, reject } = Promise.withResolvers<never>();
  /** 終わると決まったか。片付くまでの間に、次のプロンプトや出来事を送らないために使う。 */
  let closing = false;
  const fail = (err: unknown) => {
    closing = true;
    reject(err);
  };
  failed.catch(() => {});
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const exited = new Promise<void>((resolve) => {
    child.once("exit", async (code, signal) => {
      resolve();
      await within(STDERR_WAIT_MS, closed);
      fail(new Error(`エージェントが終わりました（${signal ?? `終了コード${code}`}）。\n${stderr}`.trimEnd()));
    });
    child.once("error", (err) => {
      fail(new Error(`エージェントを起動できません: ${err.message}`, { cause: err }));
      resolve();
    });
  });

  let sessionId = "";
  let reply = "";
  let toolCalls = 0;
  /** 使えるツールの一覧。届いていなければundefined */
  let availableTools: unknown[] | undefined;
  const pendingCalls = new Map<string, PendingCall>();
  const compactions = trackCompactions((text) => {
    showReply();
    show(text);
  }, log);
  /** 起動時の確認の途中か。確認の返答は、記録に書かない。 */
  let checking = false;
  const tokens = service.createTokenMeter();
  const sent = { prompts: 0, interjections: 0 };

  /** 最後に送ったsession/prompt。応答が終わるとundefinedになる。 */
  let running: object | undefined;
  /** 届け終わっていない割り込みの数 */
  let delivering = 0;
  let delivered: Promise<void> = Promise.resolve();
  /** 最初のプロンプトより前に渡された割り込み。最初のプロンプトを送ると、undefinedになる。 */
  let early: string[] | undefined = [];
  /** 応答か割り込みの状態が変わると解決し、新しいものに置き換わる。 */
  let change = Promise.withResolvers<void>();
  const busy = () => running !== undefined || delivering > 0;
  const changed = () => {
    change.resolve();
    change = Promise.withResolvers();
  };

  const connection = client({ name: "dwarfs-bot-acp-client" })
    .onRequest(methods.client.session.requestPermission, ({ params }) => {
      const allowed = service.toolUse(params.toolCall as ToolCall).kind === "bot";
      const option = params.options.find(({ kind }) => kind === (allowed ? "allow_once" : "reject_once"));
      return { outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } };
    })
    .onNotification(methods.client.session.update, ({ params: { update } }) => {
      if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
        reply += update.content.text;
      }
      tokens.update(update);
      reportTokens();
      if (update.sessionUpdate === "tool_call") startCall(update);
      if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") updateCall(update);
      if (update.sessionUpdate === "compaction_update") compactions.update(update);
      if (update.sessionUpdate === "compaction_summary_chunk") compactions.chunk(update);
    })
    .onNotification(
      "_claude/sdkMessage",
      (params) => params as { message?: SystemMessage },
      ({ params: { message } }) => {
        if (message?.type !== "system") return;
        if (message.subtype === "init") availableTools = Array.isArray(message.tools) ? message.tools : undefined;
        if (message.subtype === "compact_boundary") {
          const { pre_tokens: pre, post_tokens: post } = message.compact_metadata ?? {};
          compactions.boundary({ pre: pre ?? null, post: post ?? null });
          tokens.compacted(pre ?? 0);
          reportTokens();
        }
      },
    )
    .connect(
      ndJsonStream(
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      ),
    );

  const { agent } = connection;

  /**
   * エージェントの返事か、異常が起きるのを待つ。
   * プロセスが終わると、その通知より先に接続が切れる。終わった理由を表示するために、通知を少し待つ。
   */
  function orFailed<T>(request: Promise<T>): Promise<T> {
    const answered = request.catch(async (err: unknown) => {
      if (connection.signal.aborted) await within(EXIT_WAIT_MS, failed);
      throw err;
    });
    return Promise.race([answered, failed]);
  }

  function reportTokens(): void {
    if (!onTokens(tokens.total())) closing = true;
  }

  /** ここまでに届いた文章を表示する。 */
  function showReply(): void {
    const text = reply.trim();
    reply = "";
    if (!text) return;
    show(`[返答] ${text}`);
    if (!checking) log("reply", { text });
  }

  function forbid(name: string): void {
    fail(new Error(`エージェントが、使えないはずのツールを使い始めました: ${name}`));
  }

  function startCall(call: ToolCall & { toolCallId: string }): void {
    toolCalls++;
    const { name, kind } = service.toolUse(call);
    showReply();
    show(`[ツール] ${name}`);
    const unlisted = kind === "unlisted" && availableTools !== undefined && !availableTools.includes(name);
    // 同じIDが使い回されても、前の呼び出しを確かめずに忘れない。
    const earlier = pendingCalls.get(call.toolCallId);
    if (earlier) finishCall(call.toolCallId, earlier, "unfinished");
    pendingCalls.set(call.toolCallId, { startedAt: new Date().toISOString(), name, unlisted });
    if (kind === "forbidden" || (kind === "unlisted" && !unlisted)) forbid(name);
  }

  /** 届いた項目を前の内容に重ね、結果が届いていれば記録する。 */
  function updateCall(update: ToolCallUpdate): void {
    const call = pendingCalls.get(update.toolCallId);
    if (!call) return;
    call.input = update.rawInput ?? call.input;
    call.rawOutput = update.rawOutput ?? call.rawOutput;
    // claudeは、結果が届く前の通知にも、空のcontentを付ける。
    if (update.content?.length) call.content = update.content;
    const { status } = update;
    if (status === "completed" || status === "failed") finishCall(update.toolCallId, call, status);
    else if (status === "in_progress" && call.unlisted) forbid(call.name);
  }

  function finishCall(id: string, call: PendingCall, status: "completed" | "failed" | "unfinished"): void {
    pendingCalls.delete(id);
    const { startedAt, name, input = null, rawOutput, content = null } = call;
    log("tool", { started_at: startedAt, name, input, status, output: rawOutput ?? content });
    if (call.unlisted && (status !== "failed" || rawOutput !== missingToolError(name))) forbid(name);
  }

  /** 結果が届かないまま、応答かエージェントが終わった。 */
  function abandonCalls(): void {
    for (const [id, call] of pendingCalls) finishCall(id, call, "unfinished");
  }

  /** session/promptを送り、応答が終わるまで待って、終わった理由を返す。 */
  async function request(text: string): Promise<string> {
    const response = await orFailed(
      agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] }),
    );
    tokens.responseEnded(response);
    reportTokens();
    return response.stopReason;
  }

  /** 応答を始める。応答中なら、前の応答の続きになる。 */
  function start(text: string): void {
    if (!running) toolCalls = 0;
    const response = {};
    running = response;
    changed();
    request(text).then((stopReason) => {
      // 割り込みのためにすぐに返った応答は、応答の終わりとみなさない。
      if (running !== response) return;
      running = undefined;
      showReply();
      abandonCalls();
      compactions.abandon();
      show(`[応答の終わり] ${stopReason}`);
      log("response_end", { stop_reason: stopReason, total_tokens: tokens.total() });
      if (tokens.total() === 0) {
        fail(new Error("エージェントがトークン数を報告しないため、上限を守れません。"));
      }
      changed();
    }, fail);
  }

  /** 応答中なら差し込み、応答中でなければ、新しい応答を始める。 */
  async function deliver(text: string): Promise<void> {
    while (running && service.interjection === "steering") {
      const { outcome } = await orFailed(
        agent.request<{ outcome: string }>("_session/steering", {
          sessionId,
          prompt: [{ type: "text", text }],
          _meta: { steering: { idleBehavior: "promptRequired" } },
        }),
      );
      if (outcome === "injected") return;
      // エージェントの側では、応答が終わっているか、まだ始まっていない。
      if (running) await within(STEER_RETRY_MS, change.promise);
    }
    start(text);
  }

  function interject(text: string): void {
    if (closing) return;
    if (early) {
      early.push(text);
      return;
    }
    show(`[出来事]\n${text}`);
    log("event", { text });
    sent.interjections++;
    delivering++;
    changed();
    // 渡された順に届くように、前の割り込みを届け終わってから、次を届ける。
    delivered = delivered
      .then(() => deliver(text))
      .catch(fail)
      .finally(() => {
        delivering--;
        changed();
      });
  }

  async function openSession(): Promise<void> {
    const initialized = await agent.request(methods.agent.initialize, {
      protocolVersion: 1,
      // 応答の途中でも、モデルを呼ぶたびに、トークン数を報告するように頼む。
      // compactionを宣言しないと、会話の要約が、使えないはずのツールとして届く。
      clientCapabilities: { session: { tokenUsage: {}, compaction: {} } },
      clientInfo: { name: "dwarfs-bot-acp-client", version: "0.1.0" },
    });
    service.assertCapable(initialized);
    const session = await agent.request(methods.agent.session.new, {
      cwd,
      mcpServers: [{ type: "http", name: MCP_SERVER_NAME, url: mcpUrl, headers: [] }],
      ...launch.session,
    });
    sessionId = session.sessionId;
    if (launch.setModel) await agent.request("session/set_model", { sessionId, modelId: launch.setModel });
  }

  async function check({ prompt, answer, failure }: NonNullable<Launch["check"]>): Promise<void> {
    checking = true;
    await request(prompt).catch((err: unknown) => {
      throw new Error(`${failure}${err instanceof Error ? err.message : err}`, { cause: err });
    });
    if (toolCalls > 0 || !reply.includes(answer)) throw new Error(failure);
    reply = "";
    checking = false;
  }

  async function prepare(): Promise<true> {
    await orFailed(openSession());
    // 異常が起きても、確認に失敗したという説明を付けて終わるように、failedとは競わせない。
    if (launch.check) await check(launch.check);
    return true;
  }

  const ready = within(startLimitMs, prepare()).then((done) => {
    if (!done) throw new Error(`${startLimitMs / 1_000}秒待ちましたが、エージェントの起動が終わりませんでした。`);
  });
  ready.catch(() => {});

  return {
    ready,
    failed,
    prompt(text) {
      if (busy() || closing) return;
      show(`[送信]\n${text}`);
      log("prompt", { text });
      sent.prompts++;
      start(text);
      const waiting = early ?? [];
      early = undefined;
      for (const interjection of waiting) interject(interjection);
    },
    interject,
    async idle() {
      while (busy() || closing) await change.promise;
      return { usedTool: toolCalls > 0 };
    },
    async busyWithin(ms) {
      if (!busy()) await within(ms, change.promise);
      return busy();
    },
    sent,
    totalTokens: () => tokens.total(),
    async stop() {
      closing = true;
      signalGroup(child, "SIGTERM");
      const done = exited.then(() => true);
      if (!(await within(TERMINATE_LIMIT_MS, done))) {
        signalGroup(child, "SIGKILL");
        await exited;
      }
      abandonCalls();
      compactions.abandon();
      fs.rmSync(cwd, { recursive: true, force: true });
    },
  };
}

/** 時間内に終わらなければ、undefinedを返す。 */
async function within<T>(ms: number, promise: Promise<T>): Promise<T | undefined> {
  const timer = new AbortController();
  try {
    return await Promise.race([promise, sleep(ms, undefined, { signal: timer.signal })]);
  } finally {
    timer.abort();
  }
}

/** エージェントが起動した子プロセスも一緒に終わらせる。 */
function signalGroup({ pid }: ChildProcess, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // すでに終わっている。
  }
}
