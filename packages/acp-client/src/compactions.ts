// 会話の要約の通知を、1回の要約ごとにまとめて、表示と記録に残す。
import type { CompactionSummaryChunk, CompactionUpdate } from "@agentclientprotocol/sdk/unstable";
import type { WriteLog } from "./log.ts";

/** compact_boundaryに入っている、要約の前後の会話のトークン数 */
export type Boundary = { pre: number | null; post: number | null };

type Compaction = {
  startedAt: string;
  /** 終わりの通知が届くまではundefined */
  status?: string;
  error: string | null;
  summary: string;
  chunks: string;
  boundary?: Boundary;
  written: boolean;
};

const RESULTS: Record<string, string> = {
  completed: "成功しました",
  failed: "失敗しました",
  cancelled: "取り消されました",
};

export function trackCompactions(show: (text: string) => void, log: WriteLog) {
  /** 終わりの通知は2回届くことがあるので、書き終えたものも残す。 */
  const compactions = new Map<string, Compaction>();

  function find(id: string): Compaction {
    const known = compactions.get(id);
    if (known) return known;
    const startedAt = new Date().toISOString();
    const compaction: Compaction = { startedAt, error: null, summary: "", chunks: "", written: false };
    compactions.set(id, compaction);
    show("[会話の要約] 始まりました");
    return compaction;
  }

  function write(compaction: Compaction): void {
    compaction.written = true;
    const { startedAt, status = "unfinished", error, summary, chunks, boundary } = compaction;
    log("compaction", {
      started_at: startedAt,
      status,
      pre_tokens: boundary?.pre ?? null,
      post_tokens: boundary?.post ?? null,
      error,
      summary: summary || chunks || null,
    });
  }

  return {
    update({ compactionId, status, summary, error }: CompactionUpdate): void {
      const compaction = find(compactionId);
      const result = RESULTS[status];
      if (compaction.status || compaction.written || !result) return;
      compaction.status = status;
      compaction.error = error ?? null;
      compaction.summary = (summary ?? []).map((block) => (block.type === "text" ? block.text : "")).join("");
      show(`[会話の要約] ${result}${error ? `: ${error}` : ""}`);
      if (status !== "completed" || compaction.boundary) write(compaction);
    },
    chunk({ compactionId, content }: CompactionSummaryChunk): void {
      const compaction = find(compactionId);
      if (content.type === "text") compaction.chunks += content.text;
    },
    /** どの要約のものかは書かれていないので、成功して待っているものを優先し、なければ途中のものに当てる。 */
    boundary(boundary: Boundary): void {
      const waiting = [...compactions.values()].filter(({ written }) => !written);
      const compaction = waiting.findLast(({ status }) => status) ?? waiting.at(-1);
      if (!compaction) return;
      compaction.boundary = boundary;
      if (compaction.status) write(compaction);
    },
    /** 残りの通知が届かないまま、応答かエージェントが終わった。 */
    abandon(): void {
      for (const compaction of compactions.values()) if (!compaction.written) write(compaction);
    },
  };
}
