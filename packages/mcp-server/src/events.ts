// ボットに起きた出来事を検出し、GET /eventsで送る。
import type { Hono } from "hono";
import type { Leases } from "./leases.ts";

/** 出来事を伝えるAPIを作る。 */
export function createEventsApi(_leases: Leases): Hono {
  throw new Error("未実装");
}
