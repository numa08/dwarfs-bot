// エージェントを子プロセスとして起動し、ACPでプロンプトを送る。
import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { client, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import { type Command, type Launch, MCP_SERVER_NAME, type Service, type ToolCall } from "./services.ts";

const CANCEL_LIMIT_MS = 10_000;
const TERMINATE_LIMIT_MS = 2_000;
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
  responseLimitMs: number;
  /** エージェントの様子を表示する。 */
  show(text: string): void;
};

export type Agent = {
  /** 起動と確認が終わり、プロンプトを送れるようになるまで待つ。 */
  ready: Promise<void>;
  /** プロンプトを送り、応答が終わるまで待つ。長すぎる応答は打ち切る。 */
  prompt(text: string): Promise<void>;
  totalTokens(): number;
  /** プロセスを終わらせ、作業フォルダを消す。 */
  stop(): Promise<void>;
};

export function startAgent({ service, command, launch, mcpUrl, responseLimitMs, show }: AgentOptions): Agent {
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
  const { promise: failed, reject: fail } = Promise.withResolvers<never>();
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
  /** エージェントが報告した累計。報告しないエージェントでは、応答ごとの数を足した値を使う。 */
  let cumulativeTokens: number | undefined;
  let summedTokens = 0;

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
      if (update.sessionUpdate === "usage_update") {
        cumulativeTokens = update.cumulativeUsage?.totalTokens ?? cumulativeTokens;
      }
      if (update.sessionUpdate !== "tool_call") return;
      toolCalls++;
      const { name, kind } = service.toolUse(update as ToolCall);
      show(`[ツール] ${name}`);
      if (kind === "forbidden") fail(new Error(`エージェントが、使えないはずのツールを使い始めました: ${name}`));
    })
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

  /** プロンプトを送り、応答の文章と、終わった理由を返す。 */
  async function ask(text: string): Promise<{ reply: string; stopReason: string }> {
    reply = "";
    const answered = orFailed(
      agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] }),
    );
    let response = await within(responseLimitMs, answered);
    if (!response) {
      await agent.notify(methods.agent.session.cancel, { sessionId });
      response = await within(CANCEL_LIMIT_MS, answered);
      if (!response) throw new Error("応答を打ち切ろうとしましたが、エージェントが応じませんでした。");
    }
    // agyは、SDKの型にないusageで、応答ごとの数を返す。
    summedTokens += (response as { usage?: { totalTokens?: number } }).usage?.totalTokens ?? 0;
    return { reply: reply.trim(), stopReason: response.stopReason };
  }

  async function openSession(): Promise<void> {
    const initialized = await agent.request(methods.agent.initialize, {
      protocolVersion: 1,
      clientCapabilities: {},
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
    const { reply } = await ask(prompt).catch((err: unknown) => {
      throw new Error(`${failure}${err instanceof Error ? err.message : err}`, { cause: err });
    });
    if (toolCalls > 0 || !reply.includes(answer)) throw new Error(failure);
  }

  async function prepare(): Promise<void> {
    await orFailed(openSession());
    // 異常が起きても、確認に失敗したという説明を付けて終わるように、failedとは競わせない。
    if (launch.check) await check(launch.check);
  }

  const ready = prepare();
  ready.catch(() => {});

  return {
    ready,
    totalTokens: () => cumulativeTokens ?? summedTokens,
    async prompt(text) {
      const { reply, stopReason } = await ask(text);
      if (reply) show(`[返答] ${reply}`);
      show(`[応答の終わり] ${stopReason}`);
    },
    async stop() {
      signalGroup(child, "SIGTERM");
      const done = exited.then(() => true);
      if (!(await within(TERMINATE_LIMIT_MS, done))) {
        signalGroup(child, "SIGKILL");
        await exited;
      }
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
