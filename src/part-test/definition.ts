// テストの定義ファイルの形と読み込み。形はGOAL.mdの「使い方」を参照。
import path from "node:path";
import { pathToFileURL } from "node:url";
import { inspect } from "node:util";
import type { Bot } from "mineflayer";
import type { Rcon } from "../rcon.ts";

export type Position = { x: number; y: number; z: number };

export type Definition = {
  name: string;
  timeoutMs: number;
  starts: Position[];
  setup?(rcon: Rcon): Promise<void>;
  run(bot: Bot, signal: AbortSignal): Promise<unknown>;
  judge(rcon: Rcon): Promise<string | null>;
};

export async function importDefinition(file: string): Promise<unknown> {
  const module = await import(pathToFileURL(path.resolve(file)).href);
  return module.default;
}

/** 必須の項目がそろっているかを確かめる。 */
export function validate(value: unknown): Definition {
  const d = (value ?? {}) as Partial<Definition>;
  const isPosition = (p: Position) => [p?.x, p?.y, p?.z].every(Number.isFinite);
  const problems = [
    typeof d.name !== "string" && "name",
    !(Number.isFinite(d.timeoutMs) && Number(d.timeoutMs) > 0) && "timeoutMs",
    !(Array.isArray(d.starts) && d.starts.length > 0 && d.starts.every(isPosition)) && "starts",
    d.setup !== undefined && typeof d.setup !== "function" && "setup",
    typeof d.run !== "function" && "run",
    typeof d.judge !== "function" && "judge",
  ].filter(Boolean);
  if (problems.length > 0) throw new Error(`定義ファイルの項目が足りないか、誤っている: ${problems.join(", ")}`);
  return d as Definition;
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  return typeof err === "string" ? err : inspect(err);
}
