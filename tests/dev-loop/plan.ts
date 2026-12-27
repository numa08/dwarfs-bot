// 偽物のClaudeと偽物のpart-testの動きを決める形。テストが状態のフォルダに書き、偽物が読む。
import fs from "node:fs";
import path from "node:path";

export type Usage = {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
};

export type AgentAction =
  /** ファイルを書く。場所はリポジトリの写しからの相対パス。 */
  | { do: "write"; file: string; text: string }
  | { do: "append"; file: string; text: string }
  | { do: "remove"; file: string }
  | { do: "git"; args: string[] }
  /** 応答を1つ出力する。同じidを何度も出してよい。splitなら、1行を2回に分けて書く。 */
  | { do: "say"; id: string; usage: Usage; text?: string; split?: boolean }
  /** .env.testのパスワードを応答に含める。 */
  | { do: "leak-password" }
  /** 動いている間のrecord.jsonを写し取る。 */
  | { do: "snapshot" }
  /** 終わらない子プロセスを作り、起動し終わるまで待つ。止める瞬間と重ならないように、上限を超える前に作る。 */
  | { do: "spawn-child" }
  /** 終わらない。SIGTERMなども無視する。 */
  | { do: "hang" }
  | { do: "exit"; code: number }
  | { do: "die" };

export type PartTestMode =
  | "pass"
  | "fail"
  | "error"
  /** 終了コードだけを返し、記録を残さない。 */
  | "pass-without-record"
  | "fail-without-record"
  /** 記録の場所を出すが、そこにファイルがない。 */
  | "fail-with-missing-record"
  /** 出力と記録の理由に、.env.testのパスワードを含める。 */
  | "fail-with-password"
  /** 合格するが、GOAL.mdを書き換える。 */
  | "pass-and-edit-goal";

export type Plan = {
  /** 起動した回ごとの動き。足りなければ最後のものを繰り返す。 */
  agent: AgentAction[][];
  partTest: PartTestMode[];
};

export type Launch = { args: string[]; stdin: string; cwd: string; snapshot?: unknown };

/** 写しの中で、状態のフォルダの場所を書いておくファイル。gitは無視する。 */
export const STATE_POINTER = ".env.dev-loop-state";

/** 偽物が、テストの失敗や中断のあとに残らないように、自分で終わるまでの時間。 */
export const SELF_DESTRUCT_MS = 90_000;

export const readPlan = (state: string): Plan => JSON.parse(fs.readFileSync(path.join(state, "plan.json"), "utf8"));

export const filesOf = (state: string, prefix: string): string[] =>
  fs
    .readdirSync(state)
    .filter((name) => name.startsWith(prefix))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
    .map((name) => path.join(state, name));

export const pick = <T>(list: T[], index: number): T | undefined => list[Math.min(index, list.length - 1)];

/** 写しの.env.testに書いたRCONのパスワード。 */
export function passwordIn(copy: string): string {
  return /^TEST_RCON_PASSWORD=(.*)$/m.exec(fs.readFileSync(path.join(copy, ".env.test"), "utf8"))?.[1] ?? "";
}
