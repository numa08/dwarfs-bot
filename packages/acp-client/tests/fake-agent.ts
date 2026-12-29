#!/usr/bin/env node
// 本物の代わりに起動する、決まった動きをするACPのエージェント。AGENT_COMMANDで指定する。
// 動きはFAKE_AGENT_PLANで決め、受け取ったものはFAKE_AGENT_RECORDのファイルに1行ずつ書く。
import fs from "node:fs";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

/** 1回のプロンプトに対する動き。書いた順に行い、最後に応答を終える。 */
export type Action =
  | { do: "say"; text: string }
  /** 打ち切られるまで応答を終えない。stubbornなら、打ち切られても終えない。 */
  | { do: "hang"; stubborn?: boolean }
  | { do: "crash" }
  | { do: "error" }
  /** 許可を求め、返事を記録する。 */
  | { do: "ask"; toolCall: Record<string, unknown> }
  /** ツールを使い始めたと通知する。 */
  | { do: "useTool"; toolCall: Record<string, unknown> }
  /** トークン数を報告する。cumulativeはclaudeのように累計を通知し、responseはagyのように応答に付ける。 */
  | { do: "usage"; cumulative: number }
  | { do: "usage"; response: number };

export type Plan = {
  /** プロンプトごとの動き。足りなければ、何もせずに応答を終える。 */
  turns?: Action[][];
  failInitialize?: boolean;
  ignoreSigterm?: boolean;
  /** antigravityの合言葉の確認への答え方。省くと正しく答える。 */
  passphrase?: "wrong" | "useTool";
};

export type AgentRecord =
  | { type: "start"; pid: number; args: string[]; env: string[]; files: Record<string, string> }
  | { type: "session"; params: Record<string, unknown> }
  | { type: "model"; modelId: string }
  | { type: "passphrase"; at: number; text: string }
  | { type: "prompt"; at: number; text: string }
  | { type: "permission"; title: string; allowed: boolean };

const PASSPHRASE = /確認の合言葉は「(.+)」です。/;

function main(): void {
  const recordFile = process.env.FAKE_AGENT_RECORD;
  if (!recordFile) throw new Error("FAKE_AGENT_RECORDがない");
  const plan = JSON.parse(process.env.FAKE_AGENT_PLAN ?? "{}") as Plan;
  const record = (entry: AgentRecord) => fs.appendFileSync(recordFile, `${JSON.stringify(entry)}\n`);
  if (plan.ignoreSigterm) process.on("SIGTERM", () => {});

  let instructions = "";
  let mcpUrl = "";
  let turn = 0;
  let cancel = () => {};
  let responseTokens: number | undefined;

  const connection = agent({ name: "fake" })
    .onRequest(methods.agent.initialize, () => {
      if (plan.failInitialize) throw new Error("起動に失敗した");
      return {
        protocolVersion: 1,
        agentCapabilities: {
          mcpCapabilities: { http: true },
          sessionCapabilities: { systemPrompt: { mode: { override: {} } } },
        },
      };
    })
    .onRequest(methods.agent.session.new, ({ params }) => {
      const files = readFiles(params.cwd);
      record({ type: "start", pid: process.pid, args: process.argv.slice(2), env: Object.keys(process.env), files });
      record({ type: "session", params: params as unknown as Record<string, unknown> });
      const [server] = params.mcpServers;
      mcpUrl = server && "url" in server ? server.url : "";
      const [block] = params.systemPrompt?.content ?? [];
      instructions = block?.type === "text" ? block.text : Object.values(files).join("\n");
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
    .onNotification(methods.agent.session.cancel, () => cancel())
    .onRequest(methods.agent.session.prompt, async ({ params }) => {
      const [block] = params.prompt;
      const text = block?.type === "text" ? block.text : "";
      if (text.includes("合言葉だけを答えて")) {
        record({ type: "passphrase", at: Date.now(), text });
        if (plan.passphrase === "useTool") await notifyTool({ name: "read_file", title: "File minecraft.md" });
        const answer = plan.passphrase === "wrong" ? "記載されていません" : (PASSPHRASE.exec(instructions)?.[1] ?? "");
        await notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } });
        return { stopReason: "end_turn" };
      }

      record({ type: "prompt", at: Date.now(), text });
      let cancelled = false;
      const cancelledOnce = new Promise<void>((resolve) => {
        cancel = () => {
          cancelled = true;
          resolve();
        };
      });
      for (const action of plan.turns?.[turn++] ?? []) await run(action, cancelledOnce);
      const usage = responseTokens === undefined ? {} : { usage: { totalTokens: responseTokens } };
      return { stopReason: cancelled ? "cancelled" : "end_turn", ...usage };
    })
    .connect(
      ndJsonStream(
        Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
        Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
      ),
    );

  const notify = (update: Record<string, unknown>) =>
    connection.client.notify("session/update", { sessionId: "fake-session", update } as never);
  const notifyTool = (toolCall: Record<string, unknown>) =>
    notify({ sessionUpdate: "tool_call", toolCallId: "tool-1", status: "in_progress", ...toolCall });

  async function run(action: Action, cancelled: Promise<void>): Promise<void> {
    switch (action.do) {
      case "say":
        return say(action.text);
      case "hang":
        await cancelled;
        if (action.stubborn) await sleep(600_000);
        return;
      case "crash":
        return process.exit(3);
      case "error":
        throw new Error("利用枠を使い切った");
      case "useTool":
        return notifyTool(action.toolCall);
      case "usage":
        if ("response" in action) {
          responseTokens = action.response;
          return;
        }
        return notify({
          sessionUpdate: "usage_update",
          used: 1,
          size: 1_000_000,
          cumulativeUsage: { totalTokens: action.cumulative },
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

  async function say(text: string): Promise<void> {
    const lease = /`lease_id`には、必ず`([^`]+)`を渡して/.exec(instructions)?.[1];
    const client = new Client({ name: "fake", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl)));
    const result = await client.callTool({ name: "say", arguments: { lease_id: lease, text } });
    if (result.isError) throw new Error(`sayに失敗した: ${JSON.stringify(result.content)}`);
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
