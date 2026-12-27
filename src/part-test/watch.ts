// 死亡と切断をRCONで調べる。回数をスコアボードに数えさせるので、すぐリスポーンや再接続をしても見逃さない。
import type { Rcon } from "../rcon.ts";

export const PLAYER = "PartTest";

const DEATHS = "parttest_deaths";
const LEAVES = "parttest_leaves";
const OBJECTIVES = [
  [DEATHS, "deathCount"],
  [LEAVES, "minecraft.custom:minecraft.leave_game"],
] as const;

export type Disruption = { died: boolean; left: boolean };
export type Reason = "death" | "disconnect" | "timeout" | "not_achieved";

async function send(rcon: Rcon, command: string, expected: RegExp): Promise<RegExpExecArray> {
  const reply = await rcon.send(command);
  const match = expected.exec(reply);
  if (!match) throw new Error(`RCONのコマンドが失敗した: ${command} => ${reply}`);
  return match;
}

export async function isListed(rcon: Rcon): Promise<boolean> {
  const [, names = ""] = await send(rcon, "list", /players online:(.*)$/s);
  return names.split(",").some((name) => name.trim() === PLAYER);
}

/** 数え直しを始める。この前に起きた死亡や切断は、結果に含まれない。 */
export async function startWatching(rcon: Rcon): Promise<void> {
  for (const [objective, criterion] of OBJECTIVES) {
    await send(rcon, `scoreboard objectives add ${objective} ${criterion}`, /Created new objective|already exists/);
    await send(rcon, `scoreboard players set ${PLAYER} ${objective} 0`, /^Set /);
  }
}

export async function checkDisruption(rcon: Rcon): Promise<Disruption> {
  const count = async (objective: string) =>
    Number((await send(rcon, `scoreboard players get ${PLAYER} ${objective}`, /has (-?\d+)/))[1]);
  return {
    died: (await count(DEATHS)) > 0,
    left: (await count(LEAVES)) > 0 || !(await isListed(rcon)),
  };
}

/** 複数が当てはまるときは、死亡、切断、時間切れの順に優先する。 */
export function disruptionReason({ died, left }: Disruption, timedOut: boolean): Reason | null {
  if (died) return "death";
  if (left) return "disconnect";
  return timedOut ? "timeout" : null;
}

export const DETAILS = {
  death: "パーツの実行中に死亡した",
  disconnect: "パーツの実行中にサーバーから切断された",
  timeout: "時間の上限を超えた",
} as const;
