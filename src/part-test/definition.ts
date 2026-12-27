// テストの定義ファイルの形と読み込み。定義ファイルは、Definitionをdefaultでエクスポートする。
import path from "node:path";
import { pathToFileURL } from "node:url";
import { inspect } from "node:util";
import type { Ctx } from "../ctx/index.ts";
import type { Rcon } from "../rcon.ts";

export type Position = { x: number; y: number; z: number };

export type Definition = {
  /** テストの名前。記録に残る。 */
  name: string;
  /** runの時間の上限（ミリ秒）。超えたら不合格。 */
  timeoutMs: number;
  /** 開始位置。1つ以上。それぞれで1回ずつ実行し、すべて合格なら全体を合格にする。 */
  starts: Position[];
  /** ワールドとプレイヤーを元に戻したあと、runの前に呼ぶ準備。 */
  setup?(rcon: Rcon): Promise<void>;
  /** テストするパーツ。ボットはctxで操作する。死亡、切断、時間切れはsignalで知らせる。戻り値は記録するだけ。 */
  run(ctx: Ctx, signal: AbortSignal): Promise<unknown>;
  /** 目的を達成したかをRCONで調べる。達成ならnull、未達成なら理由。反映を待つ間、繰り返し呼ぶことがある。 */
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
