import type { Bot } from "mineflayer";
import { EPSILON, type Surface, Terrain } from "./terrain.ts";

export type Surroundings = {
  /** 足が水か溶岩に入っているか、空中にいて真下が水か溶岩なら、その種類。それ以外はnull */
  inLiquid: "water" | "lava" | null;
  /** 高さの地図。18行で、最初の行は列の見出し */
  height: string[];
  /** ブロックの種類の地図。形はheightと同じ */
  block: string[];
  /** blockの記号とブロック名の対応。名前は`minecraft:`を除いたもの。例: { G: "grass_block" } */
  blocks: Record<string, string>;
};

/** 地図の向きと記号の説明。LLMへの説明文に、そのまま入れて使う */
export const MAP_LEGEND: string = `heightとblockは同じ範囲の地図で、上が北、右が東。1マスは1ブロック。
最初の行は列の見出しで、W8が西へ8マス、0がボットの列、E8が東へ8マス。各行の先頭は行の見出しで、N8が北へ8マス、0がボットの行、S8が南へ8マス。
heightの記号（高さは、ボットの足元と比べた段数。1段は約1ブロック。ボットが水か溶岩の中にいるときは、その水面を足元とする）:
@ ボット
. 足元と同じ高さの地面
1〜9 その段数だけ高い所に立てる
a〜i 低い所に立てる。aは1段、bは2段、iは9段低い
v 10段以上低いか、底がない
# 9段上までに立てる所がない
~ 水
! 溶岩
? 地形をまだ受け取っていない
隣のマスとの差が1段までなら、歩いて上り下りできる。2段以上高いマスは壁と同じ。2段以上低いマスに下りると、同じ場所からは戻れない。
blockの記号は、heightで表した面のブロックの種類で、名前はblocksで引く。heightが#のマスでは、足元の高さにあるブロックを表す。@と?はheightと同じ意味で、_は底がないマス、+は記号が足りずにまとめたその他の種類。`;

/** 地図の端までのマス数。 */
const RADIUS = 8;
const OFFSETS = Array.from({ length: RADIUS * 2 + 1 }, (_, i) => i - RADIUS);
const HALF_WIDTH = 0.3;
const BODY_HEIGHT = 1.8;
/** この高さまでの差は、段数に数えない。 */
const TOLERANCE = 0.25;
const MAX_STEPS = 9;
const LETTERS = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];

/** 地図の1マス。nameは、面のブロック名。ブロックのないマスでは、blockの地図に出す記号をmarkに入れる。 */
type Cell = { height: string; name: string } | { height: string; mark: string };

/** ボットを中央に置いた17×17マスの地図を、受け取り済みの地形から作る。切断されたボットではエラーを投げる。 */
export function lookAround(bot: Bot): Surroundings {
  if (bot._client.ended) {
    throw new Error("ボットはサーバーから切断されているため、周りの地形を読めない。もう一度joinしてから呼ぶこと。");
  }
  const terrain = new Terrain(bot);
  const { x, z } = bot.entity.position.floored();
  const floor = findFloor(bot, terrain);
  const base = floor?.top ?? bot.entity.position.y;
  const rows = OFFSETS.map((dz) =>
    OFFSETS.map(
      (dx): Cell => (dx === 0 && dz === 0 ? { height: "@", mark: "@" } : readCell(terrain, x + dx, z + dz, base)),
    ),
  );
  const symbols = assignSymbols(rows.flat().flatMap((cell) => ("name" in cell ? [cell.name] : [])));
  return {
    inLiquid: floor?.liquid ?? null,
    height: drawMap(rows, ({ height }) => height),
    block: drawMap(rows, (cell) => ("name" in cell ? (symbols.get(cell.name) ?? "+") : cell.mark)),
    blocks: Object.fromEntries([...symbols].map(([name, symbol]) => [symbol, name])),
  };
}

/** ボットの体の真下で、最初に当たる面。マスの縁では体が隣のマスにもかかるので、かかっているマスをすべて調べる。 */
function findFloor(bot: Bot, terrain: Terrain): Surface | null {
  const { x, y, z } = bot.entity.position;
  let floor: Surface | null = null;
  for (let cellZ = Math.floor(z - HALF_WIDTH); cellZ <= Math.floor(z + HALF_WIDTH); cellZ++) {
    for (let cellX = Math.floor(x - HALF_WIDTH); cellX <= Math.floor(x + HALF_WIDTH); cellX++) {
      const found = terrain.below(cellX, cellZ, y + EPSILON, {
        x0: x - HALF_WIDTH - cellX,
        z0: z - HALF_WIDTH - cellZ,
        x1: x + HALF_WIDTH - cellX,
        z1: z + HALF_WIDTH - cellZ,
      });
      if (found && (!floor || found.top > floor.top)) floor = found;
    }
  }
  return floor;
}

function readCell(terrain: Terrain, x: number, z: number, base: number): Cell {
  if (!terrain.isLoaded(x, z)) return { height: "?", mark: "?" };

  if (terrain.isClear(x, z, base, 1)) {
    const ground = terrain.below(x, z, base + 1 - EPSILON);
    if (!ground) return { height: "v", mark: "_" };
    if (ground.liquid) return liquidCell(ground.liquid);
    if (terrain.isClear(x, z, ground.top, BODY_HEIGHT)) {
      return { height: heightSymbol(ground.top - base), name: ground.name };
    }
  }

  const surfaces = terrain.above(x, z, base, MAX_STEPS + TOLERANCE);
  const standable = surfaces.find(({ top }) => terrain.isClear(x, z, top, BODY_HEIGHT));
  if (standable && countSteps(standable.top - base) <= MAX_STEPS) {
    const liquid = terrain.liquidAt(x, z, standable.top);
    return liquid ? liquidCell(liquid) : { height: heightSymbol(standable.top - base), name: standable.name };
  }
  // 段数に数えない差の面は、壁ではなくその下の地面なので除く。
  const wall = surfaces.find(({ top }) => countSteps(top - base) > 0);
  return wall ? { height: "#", name: wall.name } : { height: "#", mark: "_" };
}

function liquidCell(liquid: "water" | "lava"): Cell {
  return { height: liquid === "water" ? "~" : "!", name: liquid };
}

/** 足元との差を段数にする。ジャンプで上れない1.5ブロックの差は、2段になる。 */
function countSteps(difference: number): number {
  return Math.ceil(difference - TOLERANCE - EPSILON);
}

function heightSymbol(difference: number): string {
  const steps = countSteps(difference);
  if (steps > 0) return String(steps);
  if (steps < -MAX_STEPS) return "v";
  return ".abcdefghi".charAt(-steps);
}

/** 名前の順に記号を割り当てる。記号が足りない種類は、まとめて+にする。 */
function assignSymbols(names: string[]): Map<string, string> {
  const sorted = [...new Set(names)].sort();
  const symbols = new Map<string, string>();
  const free = new Set(LETTERS);
  for (const name of sorted.slice(0, LETTERS.length)) {
    const symbol = [...name.toUpperCase(), ...LETTERS].find((letter) => free.has(letter)) ?? "+";
    free.delete(symbol);
    symbols.set(name, symbol);
  }
  if (sorted.length > LETTERS.length) symbols.set("other", "+");
  return symbols;
}

function drawMap(rows: Cell[][], symbolOf: (cell: Cell) => string): string[] {
  return [
    ["-", ...OFFSETS.map((dx) => label(dx, "W", "E"))].join(" "),
    ...rows.map((row, i) => [label(OFFSETS[i] ?? 0, "N", "S"), ...row.map(symbolOf)].join(" ")),
  ];
}

function label(offset: number, negative: string, positive: string): string {
  if (offset === 0) return "0";
  return offset < 0 ? `${negative}${-offset}` : `${positive}${offset}`;
}
