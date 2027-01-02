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
  /** 当てる要約がまだない値。始まりの通知が省かれると、要約の最初の通知より先に届く。 */
  let early: Boundary | undefined;

  function open(id: string): Compaction {
    const startedAt = new Date().toISOString();
    const compaction: Compaction = { startedAt, error: null, summary: "", chunks: "", written: false };
    compactions.set(id, compaction);
    return compaction;
  }

  function start(id: string): Compaction {
    show("[会話の要約] 始まりました");
    return open(id);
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
      const known = compactions.get(compactionId);
      if (status === "in_progress" && !known) start(compactionId);
      const result = Object.hasOwn(RESULTS, status) ? RESULTS[status] : undefined;
      if (!result || known?.status || known?.written) return;
      const compaction = known ?? open(compactionId);
      if (!known && status === "completed") compaction.boundary = early;
      early = undefined;
      compaction.status = status;
      compaction.error = error ?? null;
      compaction.summary = (summary ?? []).map((block) => (block.type === "text" ? block.text : "")).join("");
      show(`[会話の要約] ${result}${error ? `: ${error}` : ""}`);
      if (status !== "completed" || compaction.boundary) write(compaction);
    },
    chunk({ compactionId, content }: CompactionSummaryChunk): void {
      const compaction = compactions.get(compactionId) ?? start(compactionId);
      if (content.type === "text") compaction.chunks += content.text;
    },
    /** どの要約のものかは書かれていない。次の要約が始まる前に届くので、最後の要約に当てる。 */
    boundary(boundary: Boundary): void {
      const compaction = [...compactions.values()].at(-1);
      if (!compaction || compaction.written) {
        early = boundary;
        return;
      }
      compaction.boundary = boundary;
      if (compaction.status) write(compaction);
    },
    /** 残りの通知が届かないまま、応答かエージェントが終わった。 */
    abandon(): void {
      early = undefined;
      for (const compaction of compactions.values()) if (!compaction.written) write(compaction);
    },
  };
}
