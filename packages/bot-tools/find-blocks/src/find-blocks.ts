import type { Bot } from "mineflayer";

export type Direction = "north" | "northeast" | "east" | "southeast" | "south" | "southwest" | "west" | "northwest";

export type FoundBlock = {
  /** ブロック名。`minecraft:`を除いたもの。例: "oak_log" */
  name: string;
  /** ブロックの座標。整数。2マスを使うブロックでは、代表のマスの座標 */
  x: number;
  y: number;
  z: number;
  /** ボットのマスからの直線距離（ブロック）。小数第1位まで */
  distance: number;
  /** ボットから見た水平の方向。真上、真下、ボットと同じマスならnull */
  direction: Direction | null;
};

export type FindBlocksOptions = {
  maxDistance?: number;
  maxCount?: number;
};

export const DISTANCE_ERROR = "maxDistanceには、1〜64の数を渡してください。";
export const COUNT_ERROR = "maxCountには、1〜100の整数を渡してください。";
const DISCONNECTED_ERROR = "ボットはサーバーから切断されているため、ブロックを探せない。もう一度joinしてから呼ぶこと。";

const DIRECTIONS: readonly Direction[] = [
  "north",
  "northeast",
  "east",
  "southeast",
  "south",
  "southwest",
  "west",
  "northwest",
];

type Facing = "north" | "south" | "east" | "west";

const STEP: Record<Facing, readonly [dx: number, dz: number]> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
};

const CLOCKWISE: Record<Facing, Facing> = {
  north: "east",
  east: "south",
  south: "west",
  west: "north",
};

/** 2マスを使うブロックの各stateIdにおける相方の情報。相方を持たないstate（単体チェスト等）はnull。 */
type PartnerRule = {
  dx: number;
  dy: number;
  dz: number;
  /** 相方として認められるstateIdの集合（offset = stateId - minStateId）。 */
  expectedOffsets: ReadonlySet<number>;
  /** 相方が存在したとき、相方のほうが代表マス（x, y, zの順に小さい）になるか。 */
  partnerIsRepresentative: boolean;
};

type BlockStateDef = {
  name: string;
  type: string;
  num_values: number;
  values?: string[];
};

type BlockDef = {
  minStateId?: number;
  maxStateId?: number;
  states?: BlockStateDef[];
};

type SectionData = {
  value?: number;
  get?: (index: number) => number;
};

type ChunkSection = {
  palette?: number[];
  data?: SectionData;
};

type ChunkColumn = {
  sections?: (ChunkSection | null | undefined)[];
  getBlockStateId: (pos: { x: number; y: number; z: number }) => number;
};

type WorldWithColumns = {
  getColumn: (cx: number, cz: number) => ChunkColumn | null | undefined;
};

type GameBounds = Bot["game"] & { minY: number; height: number };

type Candidate = {
  x: number;
  y: number;
  z: number;
  square: number;
};

/** 指定した名前のブロックをボットの周りから探し、近い順に返す。 */
export function findBlocks(bot: Bot, name: string, options: FindBlocksOptions = {}): FoundBlock[] {
  if (bot._client.ended) {
    throw new Error(DISCONNECTED_ERROR);
  }
  const maxDistance = options.maxDistance ?? 32;
  if (typeof maxDistance !== "number" || !Number.isFinite(maxDistance) || maxDistance < 1 || maxDistance > 64) {
    throw new Error(DISTANCE_ERROR);
  }
  const maxCount = options.maxCount ?? 10;
  if (typeof maxCount !== "number" || !Number.isInteger(maxCount) || maxCount < 1 || maxCount > 100) {
    throw new Error(COUNT_ERROR);
  }

  const blocksByName = bot.registry.blocksByName as Record<string, BlockDef | undefined>;
  if (!Object.hasOwn(blocksByName, name)) return [];
  const blockDef = blocksByName[name];
  if (!blockDef || blockDef.minStateId === undefined || blockDef.maxStateId === undefined) return [];

  const { minStateId, maxStateId } = blockDef;
  const partnerRules = buildPartnerRules(blockDef);
  const world = bot.world as unknown as WorldWithColumns;
  const { minY, height } = bot.game as GameBounds;
  const bx = Math.floor(bot.entity.position.x);
  const by = Math.floor(bot.entity.position.y);
  const bz = Math.floor(bot.entity.position.z);

  const radius = Math.floor(maxDistance);
  const maxDistSq = maxDistance * maxDistance + 1e-9;
  const yLow = Math.max(minY, by - radius);
  const yHigh = Math.min(minY + height - 1, by + radius);
  if (yLow > yHigh) return [];

  const cxMin = (bx - radius) >> 4;
  const cxMax = (bx + radius) >> 4;
  const czMin = (bz - radius) >> 4;
  const czMax = (bz + radius) >> 4;

  // 範囲内かつ受け取り済みのチャンクを近い順に並べることで、上位maxCount件が埋まったあとの枝刈りを効かせる。
  const chunks: { cx: number; cz: number; minHorizSq: number; column: ChunkColumn }[] = [];
  for (let cx = cxMin; cx <= cxMax; cx++) {
    const dxMin = axisMinDistance(bx, cx * 16, cx * 16 + 15);
    const dxMinSq = dxMin * dxMin;
    if (dxMinSq > maxDistSq) continue;
    for (let cz = czMin; cz <= czMax; cz++) {
      const dzMin = axisMinDistance(bz, cz * 16, cz * 16 + 15);
      const minHorizSq = dxMinSq + dzMin * dzMin;
      if (minHorizSq > maxDistSq) continue;
      const column = world.getColumn(cx, cz);
      if (column) chunks.push({ cx, cz, minHorizSq, column });
    }
  }
  chunks.sort((a, b) => a.minHorizSq - b.minHorizSq);

  const syMin = (yLow - minY) >> 4;
  const syMax = (yHigh - minY) >> 4;
  const sectionOrder: { sy: number; dyMinSq: number }[] = [];
  for (let sy = syMin; sy <= syMax; sy++) {
    const dyMin = axisMinDistance(by, minY + sy * 16, minY + sy * 16 + 15);
    sectionOrder.push({ sy, dyMinSq: dyMin * dyMin });
  }
  sectionOrder.sort((a, b) => a.dyMinSq - b.dyMinSq);

  const heap = new TopKHeap(maxCount);
  const seen = partnerRules ? new Set<string>() : null;
  let pruneSq = Number.POSITIVE_INFINITY;

  for (const { cx, cz, minHorizSq, column } of chunks) {
    if (minHorizSq > pruneSq) break;
    const x0 = cx * 16;
    const z0 = cz * 16;
    const lxStart = Math.max(0, bx - radius - x0);
    const lxEnd = Math.min(15, bx + radius - x0);
    const lzStart = Math.max(0, bz - radius - z0);
    const lzEnd = Math.min(15, bz + radius - z0);

    for (const { sy, dyMinSq } of sectionOrder) {
      const secMinSq = minHorizSq + dyMinSq;
      if (secMinSq > maxDistSq || secMinSq > pruneSq) continue;

      const section = column.sections?.[sy];
      const data = section?.data;
      // SingleValueContainerはpaletteを持たないため、valueを直接確認して不要なセクションを丸ごと飛ばす。
      const singleValue = section ? data?.value : 0;
      if (singleValue !== undefined) {
        if (singleValue < minStateId || singleValue > maxStateId) continue;
      } else if (section?.palette && !paletteContains(section.palette, minStateId, maxStateId)) {
        continue;
      }

      const y0 = minY + sy * 16;
      const lyStart = Math.max(0, yLow - y0);
      const lyEnd = Math.min(15, yHigh - y0);
      const getByIndex = singleValue === undefined ? data?.get : undefined;

      for (let ly = lyStart; ly <= lyEnd; ly++) {
        const y = y0 + ly;
        const dy = y - by;
        const dySq = dy * dy;
        if (dySq > maxDistSq) continue;
        const yBase = ly << 8;

        for (let lz = lzStart; lz <= lzEnd; lz++) {
          const z = z0 + lz;
          const dz = z - bz;
          const dyzSq = dySq + dz * dz;
          if (dyzSq > maxDistSq) continue;
          const yzBase = yBase | (lz << 4);

          for (let lx = lxStart; lx <= lxEnd; lx++) {
            const x = x0 + lx;
            const dx = x - bx;
            const sq = dyzSq + dx * dx;
            if (sq > maxDistSq || sq > pruneSq) continue;

            const stateId =
              singleValue !== undefined
                ? singleValue
                : getByIndex
                  ? getByIndex.call(data, yzBase | lx)
                  : column.getBlockStateId({ x: lx, y, z: lz });
            if (stateId < minStateId || stateId > maxStateId) continue;
            if (Math.sqrt(sq) > maxDistance) continue;

            let rx = x;
            let ry = y;
            let rz = z;
            let rsq = sq;
            if (partnerRules) {
              const rule = partnerRules[stateId - minStateId];
              if (rule) {
                const px = x + rule.dx;
                const py = y + rule.dy;
                const pz = z + rule.dz;
                const partnerState = readStateId(world, minY, height, px, py, pz);
                if (
                  partnerState !== null &&
                  partnerState >= minStateId &&
                  partnerState <= maxStateId &&
                  rule.expectedOffsets.has(partnerState - minStateId) &&
                  rule.partnerIsRepresentative
                ) {
                  rx = px;
                  ry = py;
                  rz = pz;
                  const rdx = rx - bx;
                  const rdy = ry - by;
                  const rdz = rz - bz;
                  rsq = rdx * rdx + rdy * rdy + rdz * rdz;
                }
              }
              if (seen) {
                const key = `${rx},${ry},${rz}`;
                if (seen.has(key)) continue;
                seen.add(key);
              }
            }

            heap.push({ x: rx, y: ry, z: rz, square: rsq });
            if (heap.full) {
              const worstSq = heap.worstSquare;
              if (!partnerRules) {
                pruneSq = worstSq;
              } else {
                // 2マスブロックは相方が1マス近い代表になり得るため、1ブロック分の余裕を残す。
                const bound = Math.sqrt(worstSq) + 1;
                pruneSq = bound * bound + 1e-9;
              }
            }
          }
        }
      }
    }
  }

  return heap.toSorted().map(({ x, y, z, square }) => {
    const dx = x - bx;
    const dz = z - bz;
    const direction =
      dx === 0 && dz === 0 ? null : (DIRECTIONS[(Math.round(Math.atan2(dx, -dz) / (Math.PI / 4)) + 8) % 8] ?? null);
    return {
      name,
      x,
      y,
      z,
      distance: Math.round(Math.sqrt(square) * 10) / 10,
      direction,
    };
  });
}

function paletteContains(palette: number[], minStateId: number, maxStateId: number): boolean {
  for (const stateId of palette) {
    if (stateId >= minStateId && stateId <= maxStateId) return true;
  }
  return false;
}

/** 2マスを使うブロック（ベッド、扉・2マス植物、つながったチェスト）なら、stateIdごとの相方規則を作る。 */
function buildPartnerRules(blockDef: BlockDef): (PartnerRule | null)[] | null {
  const states = blockDef.states;
  if (!states || states.length === 0 || blockDef.minStateId === undefined || blockDef.maxStateId === undefined) {
    return null;
  }

  const isBed = states.some((s) => s.name === "part" && s.values?.includes("head") && s.values?.includes("foot"));
  const isTall = states.some((s) => s.name === "half" && s.values?.includes("lower") && s.values?.includes("upper"));
  const isChest = states.some((s) => s.name === "type" && s.values?.includes("left") && s.values?.includes("right"));
  if (!isBed && !isTall && !isChest) return null;

  const count = blockDef.maxStateId - blockDef.minStateId + 1;
  const decoded: Record<string, string | boolean | number>[] = new Array(count);
  for (let offset = 0; offset < count; offset++) {
    decoded[offset] = decodeState(states, offset);
  }

  const rules: (PartnerRule | null)[] = new Array(count);
  for (let offset = 0; offset < count; offset++) {
    const props = decoded[offset];
    if (!props) {
      rules[offset] = null;
      continue;
    }

    let dx = 0;
    let dy = 0;
    let dz = 0;
    let matchesPartner: (other: Record<string, string | boolean | number>) => boolean;

    if (isBed) {
      const part = props.part;
      const facing = props.facing as Facing | undefined;
      if ((part !== "foot" && part !== "head") || !facing) {
        rules[offset] = null;
        continue;
      }
      const [sx, sz] = STEP[facing];
      const sign = part === "foot" ? 1 : -1;
      dx = sx * sign;
      dz = sz * sign;
      const expectedPart = part === "foot" ? "head" : "foot";
      matchesPartner = (other) => other.part === expectedPart && other.facing === facing;
    } else if (isTall) {
      const half = props.half;
      if (half !== "lower" && half !== "upper") {
        rules[offset] = null;
        continue;
      }
      dy = half === "lower" ? 1 : -1;
      const expectedHalf = half === "lower" ? "upper" : "lower";
      const facing = props.facing;
      const hinge = props.hinge;
      matchesPartner = (other) => other.half === expectedHalf && other.facing === facing && other.hinge === hinge;
    } else {
      const type = props.type;
      const facing = props.facing as Facing | undefined;
      if ((type !== "left" && type !== "right") || !facing) {
        rules[offset] = null;
        continue;
      }
      const [sx, sz] = STEP[CLOCKWISE[facing]];
      const sign = type === "left" ? 1 : -1;
      dx = sx * sign;
      dz = sz * sign;
      const expectedType = type === "left" ? "right" : "left";
      matchesPartner = (other) => other.type === expectedType && other.facing === facing;
    }

    const expectedOffsets = new Set<number>();
    for (let j = 0; j < count; j++) {
      const other = decoded[j];
      if (other && matchesPartner(other)) expectedOffsets.add(j);
    }

    // 相方のオフセットは1軸のみ±1なので、負の方向にあれば相方のほうがx, y, z順で小さい。
    rules[offset] = {
      dx,
      dy,
      dz,
      expectedOffsets,
      partnerIsRepresentative: dx < 0 || dy < 0 || dz < 0,
    };
  }

  return rules;
}

function decodeState(states: BlockStateDef[], offset: number): Record<string, string | boolean | number> {
  let rem = offset;
  const props: Record<string, string | boolean | number> = {};
  for (let i = states.length - 1; i >= 0; i--) {
    const st = states[i];
    if (!st) continue;
    const idx = rem % st.num_values;
    rem = Math.floor(rem / st.num_values);
    if (st.type === "bool") {
      props[st.name] = idx === 0;
    } else if (st.values) {
      props[st.name] = st.values[idx] ?? idx;
    } else {
      props[st.name] = idx;
    }
  }
  return props;
}

function readStateId(
  world: WorldWithColumns,
  minY: number,
  height: number,
  x: number,
  y: number,
  z: number,
): number | null {
  if (y < minY || y >= minY + height) return null;
  const column = world.getColumn(x >> 4, z >> 4);
  if (!column) return null;
  const sy = (y - minY) >> 4;
  const section = column.sections?.[sy];
  if (!section) return 0;
  const data = section.data;
  if (data) {
    if (data.value !== undefined) return data.value;
    if (data.get) return data.get((((y - minY) & 15) << 8) | ((z & 15) << 4) | (x & 15));
  }
  return column.getBlockStateId({ x: x & 15, y, z: z & 15 });
}

function axisMinDistance(coord: number, low: number, high: number): number {
  if (coord < low) return low - coord;
  if (coord > high) return coord - high;
  return 0;
}

function compareCandidate(a: Candidate, b: Candidate): number {
  return a.square - b.square || a.x - b.x || a.y - b.y || a.z - b.z;
}

/** 近い順に最大maxCount件だけを保持する最大ヒープ（先頭が現在の最悪候補）。 */
class TopKHeap {
  readonly #limit: number;
  readonly #items: Candidate[] = [];

  constructor(limit: number) {
    this.#limit = limit;
  }

  get full(): boolean {
    return this.#items.length >= this.#limit;
  }

  get worstSquare(): number {
    return this.#items[0]?.square ?? Number.POSITIVE_INFINITY;
  }

  push(candidate: Candidate): void {
    const items = this.#items;
    if (items.length < this.#limit) {
      items.push(candidate);
      this.#siftUp(items.length - 1);
    } else if (items[0] && compareCandidate(candidate, items[0]) < 0) {
      items[0] = candidate;
      this.#siftDown(0);
    }
  }

  toSorted(): Candidate[] {
    return this.#items.slice().sort(compareCandidate);
  }

  #siftUp(index: number): void {
    const items = this.#items;
    let i = index;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      const cur = items[i];
      const par = items[parent];
      if (!cur || !par || compareCandidate(cur, par) <= 0) break;
      items[i] = par;
      items[parent] = cur;
      i = parent;
    }
  }

  #siftDown(index: number): void {
    const items = this.#items;
    const len = items.length;
    let i = index;
    for (;;) {
      const left = i * 2 + 1;
      const right = left + 1;
      let largest = i;
      const leftItem = items[left];
      const rightItem = items[right];
      const largestItem = items[largest];
      if (left < len && leftItem && largestItem && compareCandidate(leftItem, largestItem) > 0) {
        largest = left;
      }
      const nextLargest = items[largest];
      if (right < len && rightItem && nextLargest && compareCandidate(rightItem, nextLargest) > 0) {
        largest = right;
      }
      if (largest === i) break;
      const tmp = items[i];
      const swap = items[largest];
      if (!tmp || !swap) break;
      items[i] = swap;
      items[largest] = tmp;
      i = largest;
    }
  }
}
