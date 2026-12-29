import type { Bot } from "mineflayer";

type Liquid = "water" | "lava";

/** 立てる面か、水か溶岩の面。topは面の高さ、nameはブロック名。 */
export type Surface = { top: number; name: string; liquid: Liquid | null };

/** 地図の1マスの中で調べる範囲。マスの北西の角を原点とする。 */
type Area = { x0: number; z0: number; x1: number; z1: number };
export const WHOLE: Area = { x0: 0, z0: 0, x1: 1, z1: 1 };

/** 接しているだけのブロックを、計算誤差で重なっているとみなさないための余裕。 */
export const EPSILON = 1e-4;

const WATER_LIKE = new Set(["water", "bubble_column", "seagrass", "tall_seagrass", "kelp", "kelp_plant"]);

type BlockInfo = {
  name: string;
  shapes: [number, number, number, number, number, number][];
  liquid: Liquid | null;
  /** ブロックの下端から液体の面までの高さ。 */
  depth: number;
};

const AIR: BlockInfo = { name: "air", shapes: [], liquid: null, depth: 0 };

/** 受け取り済みの地形から、マスごとの面を探す。 */
export class Terrain {
  readonly #bot: Bot;
  readonly #cursor: Bot["entity"]["position"];
  readonly #bottom: number;
  /** blockAtは重く、底が遠いと何万回も読むことになるので、状態の番号ごとに1回だけ呼ぶ。 */
  readonly #known = new Map<number, BlockInfo>();

  constructor(bot: Bot) {
    this.#bot = bot;
    this.#cursor = bot.entity.position.clone();
    // minYは、mineflayerの型定義にない。
    this.#bottom = (bot.game as Bot["game"] & { minY: number }).minY;
  }

  isLoaded(x: number, z: number): boolean {
    return Boolean(this.#bot.world.getColumnAt(this.#cursor.set(x, 0, z)));
  }

  /** limit以下にある、いちばん高い面。limitの高さが液体の中なら、その液体の水面。 */
  below(x: number, z: number, limit: number, area = WHOLE): Surface | null {
    let best: Surface | null = null;
    for (let y = Math.floor(limit); y >= this.#bottom; y--) {
      const found = best !== null;
      const block = this.#read(x, y, z);
      const surfaces = tops(block, y, area).filter(({ top }) => top <= limit);
      if (block.liquid) surfaces.push({ top: this.#liquidTop(x, y, z), name: block.liquid, liquid: block.liquid });
      for (const surface of surfaces) {
        if (!best || surface.top > best.top) best = surface;
      }
      // フェンスと塀の当たり判定は1つ上のブロックまで伸びるので、見つけた後にもう1つ下まで調べる。
      if (found) break;
    }
    return best;
  }

  /** baseより上、heightの範囲にある、ブロックの上の面。低い順に並べる。 */
  above(x: number, z: number, base: number, height: number): Surface[] {
    const surfaces: Surface[] = [];
    for (let y = Math.floor(base) - 1; y <= Math.floor(base + height); y++) {
      surfaces.push(...tops(this.#read(x, y, z), y, WHOLE));
    }
    return surfaces.filter(({ top }) => top > base + EPSILON).sort((a, b) => a.top - b.top);
  }

  /** baseからheightの高さまで、マス全体が空いているか。 */
  isClear(x: number, z: number, base: number, height: number): boolean {
    for (let y = Math.floor(base) - 1; y <= Math.floor(base + height); y++) {
      for (const [, y0, , , y1] of this.#read(x, y, z).shapes) {
        if (y + y0 < base + height - EPSILON && y + y1 > base + EPSILON) return false;
      }
    }
    return true;
  }

  /** 指定した高さの面にかぶさっている液体。 */
  liquidAt(x: number, z: number, height: number): Liquid | null {
    const y = Math.floor(height + EPSILON);
    const { liquid, depth } = this.#read(x, y, z);
    return y + depth > height ? liquid : null;
  }

  #liquidTop(x: number, from: number, z: number): number {
    const { liquid } = this.#read(x, from, z);
    let y = from;
    while (this.#read(x, y + 1, z).liquid === liquid) y++;
    return y + this.#read(x, y, z).depth;
  }

  #read(x: number, y: number, z: number): BlockInfo {
    const position = this.#cursor.set(x, y, z);
    const state = this.#bot.world.getBlockStateId(position);
    let info = this.#known.get(state);
    if (!info) {
      const block = this.#bot.blockAt(position, false);
      // 受け取っていない場所の番号は空気と同じになるので、覚えない。
      if (!block) return AIR;
      const { name, shapes } = block;
      const { waterlogged, level } = block.getProperties();
      const liquid = name === "lava" ? "lava" : WATER_LIKE.has(name) || waterlogged ? "water" : null;
      // 流れている水と溶岩は、levelが1から7へ増えるほど浅い。8以上は、上から落ちてくる液体で、浅くならない。
      const flow = name === "water" || name === "lava" ? Number(level) : 0;
      info = { name, shapes, liquid, depth: liquid ? (8 - (flow < 8 ? flow : 0)) / 9 : 0 };
      this.#known.set(state, info);
    }
    return info;
  }
}

/** ブロックの当たり判定のうち、areaと重なるものの上の面。 */
function tops({ name, shapes }: BlockInfo, y: number, area: Area): Surface[] {
  return shapes
    .filter(
      ([x0, , z0, x1, , z1]) =>
        x0 < area.x1 - EPSILON && x1 > area.x0 + EPSILON && z0 < area.z1 - EPSILON && z1 > area.z0 + EPSILON,
    )
    .map(([, , , , y1]) => ({ top: y + y1, name, liquid: null }));
}
