import type { Bot } from "mineflayer";
import type { PathLeg, PathPosition } from "./tool.ts";

export const EPSILON = 1e-6;
export const BODY_HEIGHT = 1.8;
const BODY_MIN = 0.2;
const BODY_MAX = 0.8;
const STEP_UP_NORMAL = 1.2;
const STEP_UP_WATER = 0.2;
const MAX_DROP_NORMAL = 22;
const MAX_DROP_DRIPSTONE = 10;
const WATER_SURFACE_SOURCE = 8 / 9;

export type Direction = PathLeg["direction"];

export const DIRECTION_INFO: Record<Direction, { dx: number; dz: number; index: number; ja: string; yaw: number }> = {
  north: { dx: 0, dz: -1, index: 0, ja: "北", yaw: 0 },
  east: { dx: 1, dz: 0, index: 1, ja: "東", yaw: -Math.PI / 2 },
  south: { dx: 0, dz: 1, index: 2, ja: "南", yaw: Math.PI },
  west: { dx: -1, dz: 0, index: 3, ja: "西", yaw: Math.PI / 2 },
};

/** 方向 index に進むとき、移動元のマス内で体が通る水平範囲 [x0, x1, z0, z1]。 */
const SRC_BOXES: readonly (readonly [number, number, number, number])[] = [
  [BODY_MIN, BODY_MAX, 0, BODY_MAX], // north
  [BODY_MIN, 1, BODY_MIN, BODY_MAX], // east
  [BODY_MIN, BODY_MAX, BODY_MIN, 1], // south
  [0, BODY_MAX, BODY_MIN, BODY_MAX], // west
];

/** 方向 index に進むとき、移動先のマス内で体が通る水平範囲 [x0, x1, z0, z1]。 */
const DST_BOXES: readonly (readonly [number, number, number, number])[] = [
  [BODY_MIN, BODY_MAX, BODY_MIN, 1], // north
  [0, BODY_MAX, BODY_MIN, BODY_MAX], // east
  [BODY_MIN, BODY_MAX, 0, BODY_MAX], // south
  [BODY_MIN, 1, BODY_MIN, BODY_MAX], // west
];

const FLAG_EMPTY = 1 << 0;
const FLAG_FULL_CUBE = 1 << 1;
const FLAG_WATER = 1 << 2;
const FLAG_LAVA = 1 << 3;
const FLAG_CLOSED_LOWER_DOOR = 1 << 4;
const FLAG_CLOSED_IRON_LOWER_DOOR = 1 << 5;
const FLAG_CLOSED_IRON_UPPER_DOOR = 1 << 6;
const FLAG_CLOSED_GATE = 1 << 7;
const FLAG_OPEN_DOOR = 1 << 8;
const FLAG_UPWARD_DRIPSTONE_TIP = 1 << 9;
const FLAG_CLOSED_IRON_DOOR = FLAG_CLOSED_IRON_LOWER_DOOR | FLAG_CLOSED_IRON_UPPER_DOOR;

type Shape = readonly [number, number, number, number, number, number];

type BlockStateDef = {
  name: string;
  type: string;
  num_values: number;
  values?: string[];
};

type RegistryBlock = {
  id: number;
  name: string;
  minStateId: number;
  maxStateId: number;
  states?: BlockStateDef[];
};

type RegistryLike = {
  blocksArray: RegistryBlock[];
  blocksByStateId: Record<number, RegistryBlock | undefined>;
  blockCollisionShapes?: {
    blocks: Record<string, number | number[] | undefined>;
    shapes: Record<string, Shape[] | undefined>;
  };
};

type ChunkColumnLike = {
  getBlockStateId(pos: { x: number; y: number; z: number }): number;
};

type WorldLike = {
  getColumn(chunkX: number, chunkZ: number): ChunkColumnLike | null | undefined;
};

class BlockLut {
  readonly registry: RegistryLike;
  readonly computed: Uint8Array;
  readonly flags: Uint16Array;
  readonly supportTop: Float64Array;
  readonly waterTop: Float64Array;
  readonly names: string[];
  readonly shapes: (readonly Shape[] | undefined)[];

  constructor(registry: RegistryLike) {
    this.registry = registry;
    let maxStateId = 0;
    for (const block of registry.blocksArray) {
      if (block.maxStateId > maxStateId) maxStateId = block.maxStateId;
    }
    const size = maxStateId + 1;
    this.computed = new Uint8Array(size);
    this.flags = new Uint16Array(size);
    this.supportTop = new Float64Array(size);
    this.waterTop = new Float64Array(size);
    this.names = new Array<string>(size).fill("air");
    this.shapes = new Array(size);
  }

  ensure(stateId: number): void {
    if (this.computed[stateId] !== 0) return;
    this.computed[stateId] = 1;
    const block = this.registry.blocksByStateId[stateId];
    if (!block) {
      this.flags[stateId] = FLAG_EMPTY;
      this.shapes[stateId] = [];
      return;
    }
    const name = block.name;
    this.names[stateId] = name;
    const offset = stateId - block.minStateId;
    const colShapes = this.registry.blockCollisionShapes;
    const shapeEntry = colShapes?.blocks[name];
    const shapeId = Array.isArray(shapeEntry) ? (shapeEntry[offset] ?? shapeEntry[0]) : shapeEntry;
    const boxes: readonly Shape[] = (shapeId !== undefined ? colShapes?.shapes[String(shapeId)] : undefined) ?? [];
    this.shapes[stateId] = boxes;

    if (name === "water") {
      const level = readWaterLevel(block, offset);
      this.waterTop[stateId] = level === 0 || level >= 8 ? WATER_SURFACE_SOURCE : (8 - level) / 9;
      this.flags[stateId] = FLAG_WATER | FLAG_EMPTY;
      return;
    }
    if (name === "lava") {
      this.flags[stateId] = FLAG_LAVA | FLAG_EMPTY;
      return;
    }

    let f = 0;
    if (name.endsWith("_door")) {
      const info = readDoorState(block, offset);
      if (info.open) {
        f |= FLAG_OPEN_DOOR;
      } else if (name === "iron_door") {
        f |= info.lower ? FLAG_CLOSED_IRON_LOWER_DOOR : FLAG_CLOSED_IRON_UPPER_DOOR;
      } else if (info.lower) {
        f |= FLAG_CLOSED_LOWER_DOOR;
      }
    } else if (name.endsWith("_fence_gate")) {
      if (!readGateOpen(block, offset)) {
        f |= FLAG_CLOSED_GATE;
      }
    } else if (name === "pointed_dripstone") {
      if (isUpwardDripstoneTip(block, offset)) {
        f |= FLAG_UPWARD_DRIPSTONE_TIP;
      }
    }

    let top = 0;
    for (const box of boxes) {
      if (
        box[0] < BODY_MAX - EPSILON &&
        box[3] > BODY_MIN + EPSILON &&
        box[2] < BODY_MAX - EPSILON &&
        box[5] > BODY_MIN + EPSILON &&
        box[4] > top
      ) {
        top = box[4];
      }
    }
    this.supportTop[stateId] = top;

    if (boxes.length === 0) {
      f |= FLAG_EMPTY;
    } else if (
      f === 0 &&
      boxes.length === 1 &&
      boxes[0][0] === 0 &&
      boxes[0][1] === 0 &&
      boxes[0][2] === 0 &&
      boxes[0][3] === 1 &&
      boxes[0][4] === 1 &&
      boxes[0][5] === 1
    ) {
      f |= FLAG_FULL_CUBE;
    }
    this.flags[stateId] = f;
  }
}

function propValue(def: BlockStateDef, index: number): string | boolean | number {
  if (def.type === "enum" || def.values) return def.values?.[index] ?? index;
  if (def.type === "bool") return index === 0;
  return index;
}

function readWaterLevel(block: RegistryBlock, offset: number): number {
  const states = block.states;
  if (!states) return 0;
  let data = offset;
  for (let i = states.length - 1; i >= 0; i--) {
    const def = states[i];
    const idx = data % def.num_values;
    data = Math.floor(data / def.num_values);
    if (def.name === "level") return Number(propValue(def, idx));
  }
  return 0;
}

function readDoorState(block: RegistryBlock, offset: number): { open: boolean; lower: boolean } {
  const states = block.states;
  if (!states) return { open: true, lower: false };
  let data = offset;
  let open = true;
  let lower = false;
  for (let i = states.length - 1; i >= 0; i--) {
    const def = states[i];
    const idx = data % def.num_values;
    data = Math.floor(data / def.num_values);
    if (def.name === "open") open = propValue(def, idx) === true;
    else if (def.name === "half") lower = propValue(def, idx) === "lower";
  }
  return { open, lower };
}

function readGateOpen(block: RegistryBlock, offset: number): boolean {
  const states = block.states;
  if (!states) return true;
  let data = offset;
  for (let i = states.length - 1; i >= 0; i--) {
    const def = states[i];
    const idx = data % def.num_values;
    data = Math.floor(data / def.num_values);
    if (def.name === "open") return propValue(def, idx) === true;
  }
  return true;
}

function isUpwardDripstoneTip(block: RegistryBlock, offset: number): boolean {
  const states = block.states;
  if (!states) return false;
  let data = offset;
  let up = false;
  let tip = false;
  for (let i = states.length - 1; i >= 0; i--) {
    const def = states[i];
    const idx = data % def.num_values;
    data = Math.floor(data / def.num_values);
    if (def.name === "vertical_direction") up = propValue(def, idx) === "up";
    else if (def.name === "thickness") tip = propValue(def, idx) === "tip";
  }
  return up && tip;
}

const lutCache = new WeakMap<object, BlockLut>();

function getBlockLut(bot: Bot): BlockLut {
  const registry = bot.registry as unknown as RegistryLike;
  let lut = lutCache.get(registry);
  if (!lut) {
    lut = new BlockLut(registry);
    lutCache.set(registry, lut);
  }
  return lut;
}

function dropLevelsOf(dropHeight: number): number {
  if (dropHeight <= 0.2 + EPSILON) return 0;
  return Math.max(0, Math.ceil(dropHeight - 0.2 - EPSILON));
}

function matchesStepY(footY: number, stepY: number): boolean {
  return Math.floor(footY - 0.2 + EPSILON) <= stepY && stepY <= Math.floor(footY + 0.2 + EPSILON);
}

export type FootState = {
  x: number;
  y: number;
  z: number;
  footY: number;
  isWater: boolean;
};

export type StepCheck =
  | {
      ok: true;
      y: number;
      footY: number;
      isWater: boolean;
      /** 開いた扉の板を避けるための横方向のずらし（+で+軸側、-で-軸側、不要なら0）。 */
      doorLateralShift: number;
    }
  | { ok: false; cause: "unknown"; x: number; z: number }
  | { ok: false; cause: "door"; x: number; y: number; z: number; blockName: string; isIron: boolean }
  | { ok: false; cause: "changed"; actualY: number }
  | { ok: false; cause: "blocked"; detail: string };

type Hit = { kind: "lava" | "block"; x: number; y: number; z: number; name: string };

export class TerrainReader {
  private readonly world: WorldLike;
  private readonly lut: BlockLut;
  private readonly minY: number;
  private readonly maxY: number;
  private readonly cursor = { x: 0, y: 0, z: 0 };

  constructor(bot: Bot) {
    this.world = bot.world as unknown as WorldLike;
    this.lut = getBlockLut(bot);
    const game = bot.game as { minY?: number; height?: number };
    this.minY = game.minY ?? -64;
    this.maxY = this.minY + (game.height ?? 384);
  }

  private getColumn(cx: number, cz: number): ChunkColumnLike | null {
    return this.world.getColumn(cx, cz) ?? null;
  }

  private stateInCol(col: ChunkColumnLike, lx: number, y: number, lz: number): number {
    if (y < this.minY || y >= this.maxY) return 0;
    this.cursor.x = lx;
    this.cursor.y = y;
    this.cursor.z = lz;
    const stateId = col.getBlockStateId(this.cursor);
    if (this.lut.computed[stateId] === 0) this.lut.ensure(stateId);
    return stateId;
  }

  /** findPathの「出発のマス」と同じ決まりで、いま足が入るマスの座標を返す。 */
  currentCell(pos: PathPosition): PathPosition {
    const sx = Math.floor(pos.x);
    let sy = Math.floor(pos.y + EPSILON);
    const sz = Math.floor(pos.z);
    const col = this.getColumn(sx >> 4, sz >> 4);
    if (col === null) return { x: sx, y: sy, z: sz };
    const lx = sx & 15;
    const lz = sz & 15;
    const curState = this.stateInCol(col, lx, sy, lz);
    if ((this.lut.flags[curState] & FLAG_WATER) !== 0) {
      while (sy + 1 < this.maxY) {
        const above = this.stateInCol(col, lx, sy + 1, lz);
        if ((this.lut.flags[above] & FLAG_WATER) === 0) break;
        sy++;
      }
    }
    return { x: sx, y: sy, z: sz };
  }

  /** 現在位置の足の高さと水の中かどうかを求める。 */
  resolveFoot(pos: PathPosition): FootState {
    const sx = Math.floor(pos.x);
    let sy = Math.floor(pos.y + EPSILON);
    const sz = Math.floor(pos.z);
    const col = this.getColumn(sx >> 4, sz >> 4);
    if (col === null) return { x: sx, y: sy, z: sz, footY: pos.y, isWater: false };
    const lx = sx & 15;
    const lz = sz & 15;
    const flags = this.lut.flags;
    const curState = this.stateInCol(col, lx, sy, lz);

    if ((flags[curState] & FLAG_WATER) !== 0) {
      let topState = curState;
      while (sy + 1 < this.maxY) {
        const above = this.stateInCol(col, lx, sy + 1, lz);
        if ((flags[above] & FLAG_WATER) === 0) break;
        sy++;
        topState = above;
      }
      return { x: sx, y: sy, z: sz, footY: sy + this.lut.waterTop[topState], isWater: true };
    }

    const curTop = this.lut.supportTop[curState];
    if (curTop > 0 && curTop < 1) {
      return { x: sx, y: sy, z: sz, footY: sy + curTop, isWater: false };
    }
    const belowState = this.stateInCol(col, lx, sy - 1, lz);
    const belowTop = this.lut.supportTop[belowState];
    if (belowTop >= 1) {
      return { x: sx, y: sy, z: sz, footY: sy - 1 + belowTop, isWater: false };
    }
    for (let by = sy - 1; by >= this.minY; by--) {
      const st = this.stateInCol(col, lx, by, lz);
      const f = flags[st];
      if ((f & FLAG_WATER) !== 0) {
        return { x: sx, y: by, z: sz, footY: by + this.lut.waterTop[st], isWater: true };
      }
      const top = this.lut.supportTop[st];
      if (top > 0) {
        return { x: sx, y: sy, z: sz, footY: by + top, isWater: false };
      }
    }
    return { x: sx, y: sy, z: sz, footY: pos.y, isWater: false };
  }

  private hasBottom(col: ChunkColumnLike, lx: number, y: number, lz: number): boolean {
    const flags = this.lut.flags;
    for (let by = y - 1; by >= this.minY; by--) {
      if ((flags[this.stateInCol(col, lx, by, lz)] & FLAG_EMPTY) === 0) return true;
    }
    return false;
  }

  private findHitInColumn(
    col: ChunkColumnLike,
    wx: number,
    wz: number,
    minY: number,
    maxY: number,
    hx0: number,
    hx1: number,
    hz0: number,
    hz1: number,
    exemptIronY: number,
    exemptIronUpper: boolean,
  ): Hit | null {
    const lx = wx & 15;
    const lz = wz & 15;
    const flags = this.lut.flags;
    // フェンスや塀は1つ上のマスまで当たり判定が伸びるため、1つ下から調べる。
    const yStart = Math.floor(minY) - 1;
    const yEnd = Math.floor(maxY - EPSILON);
    for (let by = yStart; by <= yEnd; by++) {
      const st = this.stateInCol(col, lx, by, lz);
      const f = flags[st];
      if ((f & FLAG_LAVA) !== 0) {
        if (by + 1 > minY + EPSILON && by < maxY - EPSILON) {
          return { kind: "lava", x: wx, y: by, z: wz, name: this.lut.names[st] };
        }
        continue;
      }
      if ((f & FLAG_CLOSED_IRON_DOOR) !== 0) {
        const isExempt =
          by === exemptIronY || (exemptIronUpper && by === exemptIronY + 1 && (f & FLAG_CLOSED_IRON_UPPER_DOOR) !== 0);
        if (!isExempt && by < maxY - EPSILON && by + 1 > minY + EPSILON) {
          return { kind: "block", x: wx, y: by, z: wz, name: this.lut.names[st] };
        }
        continue;
      }
      if ((f & FLAG_EMPTY) !== 0) continue;
      if ((f & FLAG_FULL_CUBE) !== 0) {
        if (by < maxY - EPSILON && by + 1 > minY + EPSILON) {
          return { kind: "block", x: wx, y: by, z: wz, name: this.lut.names[st] };
        }
        continue;
      }
      const boxes = this.lut.shapes[st];
      if (!boxes) continue;
      for (const b of boxes) {
        if (
          b[0] < hx1 - EPSILON &&
          b[3] > hx0 + EPSILON &&
          b[2] < hz1 - EPSILON &&
          b[5] > hz0 + EPSILON &&
          by + b[1] < maxY - EPSILON &&
          by + b[4] > minY + EPSILON
        ) {
          return { kind: "block", x: wx, y: by, z: wz, name: this.lut.names[st] };
        }
      }
    }
    return null;
  }

  /** 開いた扉の板が横端にあるとき、板から離れる向きの横ずらし量を返す。 */
  private openDoorLateralShift(col: ChunkColumnLike, lx: number, y: number, lz: number, dir: Direction): number {
    const st = this.stateInCol(col, lx, y, lz);
    if ((this.lut.flags[st] & FLAG_OPEN_DOOR) === 0) return 0;
    const boxes = this.lut.shapes[st];
    if (!boxes || boxes.length === 0) return 0;
    const alongX = dir === "east" || dir === "west";
    let nearLow = false;
    let nearHigh = false;
    for (const b of boxes) {
      const lo = alongX ? b[2] : b[0];
      const hi = alongX ? b[5] : b[3];
      if (lo <= 0.05 && hi <= 0.3) nearLow = true;
      if (hi >= 0.95 && lo >= 0.7) nearHigh = true;
    }
    if (nearLow && !nearHigh) return 0.06;
    if (nearHigh && !nearLow) return -0.06;
    return 0;
  }

  /** いまのマスから次のstepsのマスへ進めるかを、findPathの決まりとsteps.yで判定する。 */
  evaluateStep(from: FootState, dir: Direction, step: PathPosition): StepCheck {
    const dstCol = this.getColumn(step.x >> 4, step.z >> 4);
    if (dstCol === null) return { ok: false, cause: "unknown", x: step.x, z: step.z };
    const srcCol = this.getColumn(from.x >> 4, from.z >> 4);
    if (srcCol === null) return { ok: false, cause: "unknown", x: from.x, z: from.z };

    const slx = from.x & 15;
    const slz = from.z & 15;
    const dlx = step.x & 15;
    const dlz = step.z & 15;
    const flags = this.lut.flags;

    // 次のstepsのマスに閉じた扉の下半分かフェンスゲートがあれば、板に触れない向きでも止まる。
    const targetState = this.stateInCol(dstCol, dlx, step.y, dlz);
    const targetFlags = flags[targetState];
    if ((targetFlags & (FLAG_CLOSED_LOWER_DOOR | FLAG_CLOSED_IRON_LOWER_DOOR | FLAG_CLOSED_GATE)) !== 0) {
      return {
        ok: false,
        cause: "door",
        x: step.x,
        y: step.y,
        z: step.z,
        blockName: this.lut.names[targetState],
        isIron: (targetFlags & FLAG_CLOSED_IRON_LOWER_DOOR) !== 0,
      };
    }

    const srcState = this.stateInCol(srcCol, slx, from.y, slz);
    const srcFlags = flags[srcState];
    const srcExemptIronY = (srcFlags & FLAG_CLOSED_IRON_DOOR) !== 0 ? from.y : Number.NaN;
    const srcExemptIronUpper = (srcFlags & FLAG_CLOSED_IRON_LOWER_DOOR) !== 0;

    const dirInfo = DIRECTION_INFO[dir];
    const srcBox = SRC_BOXES[dirInfo.index];
    const dstBox = DST_BOXES[dirInfo.index];

    const maxRise = from.isWater ? STEP_UP_WATER : STEP_UP_NORMAL;
    const maxFootY = from.footY + maxRise + EPSILON;
    const minFootY = from.footY - (MAX_DROP_NORMAL + 0.2) - EPSILON;
    const topY = Math.min(this.maxY - 1, Math.floor(maxFootY));
    const lowY = Math.max(this.minY, Math.floor(minFootY));

    type Candidate = { y: number; footY: number; isWater: boolean; doorLateralShift: number };
    const valid: Candidate[] = [];
    let lavaY: number | null = null;
    let firstHit: Hit | null = null;
    let tooDeepDrop = false;

    for (let y2 = topY; y2 >= lowY; y2--) {
      const rawState = this.stateInCol(dstCol, dlx, y2, dlz);
      const rawFlags = flags[rawState];
      if ((rawFlags & FLAG_LAVA) !== 0) {
        lavaY ??= y2;
        break;
      }
      if ((rawFlags & (FLAG_CLOSED_LOWER_DOOR | FLAG_CLOSED_IRON_DOOR)) !== 0) {
        firstHit ??= { kind: "block", x: step.x, y: y2, z: step.z, name: this.lut.names[rawState] };
        break;
      }

      let toFootY = Number.NaN;
      let toWater = false;
      let isDripstoneTip = false;
      let stopBelow = false;

      if ((rawFlags & FLAG_WATER) !== 0) {
        const aboveState = this.stateInCol(dstCol, dlx, y2 + 1, dlz);
        if ((flags[aboveState] & FLAG_WATER) === 0 && this.hasBottom(dstCol, dlx, y2, dlz)) {
          toFootY = y2 + this.lut.waterTop[rawState];
          toWater = true;
        }
        stopBelow = true;
      } else {
        const curTop = this.lut.supportTop[rawState];
        if (curTop > 0) {
          if (curTop < 1) {
            toFootY = y2 + curTop;
            isDripstoneTip = (rawFlags & FLAG_UPWARD_DRIPSTONE_TIP) !== 0;
          }
          stopBelow = true;
        } else {
          const belowState = this.stateInCol(dstCol, dlx, y2 - 1, dlz);
          const belowFlags = flags[belowState];
          if ((belowFlags & FLAG_LAVA) !== 0) {
            lavaY ??= y2 - 1;
            stopBelow = true;
          } else {
            const belowTop = this.lut.supportTop[belowState];
            if (belowTop >= 1 && belowTop < 2) {
              toFootY = y2 - 1 + belowTop;
              isDripstoneTip = (belowFlags & FLAG_UPWARD_DRIPSTONE_TIP) !== 0;
              stopBelow = true;
            }
          }
        }
      }

      if (!Number.isNaN(toFootY) && toFootY <= maxFootY && toFootY >= minFootY) {
        const diff = toFootY - from.footY;
        const dropLevels = diff < 0 ? dropLevelsOf(-diff) : 0;
        const maxDrop = isDripstoneTip ? MAX_DROP_DRIPSTONE : MAX_DROP_NORMAL;
        if (dropLevels > maxDrop) {
          tooDeepDrop = true;
        } else {
          const headY = Math.max(toFootY, from.footY) + BODY_HEIGHT;
          const dstHit = this.findHitInColumn(
            dstCol,
            step.x,
            step.z,
            toFootY,
            headY,
            dstBox[0],
            dstBox[1],
            dstBox[2],
            dstBox[3],
            Number.NaN,
            false,
          );
          const srcHit =
            dstHit === null
              ? this.findHitInColumn(
                  srcCol,
                  from.x,
                  from.z,
                  from.footY,
                  headY,
                  srcBox[0],
                  srcBox[1],
                  srcBox[2],
                  srcBox[3],
                  srcExemptIronY,
                  srcExemptIronUpper,
                )
              : null;
          if (dstHit === null && srcHit === null) {
            const shift =
              this.openDoorLateralShift(dstCol, dlx, y2, dlz, dir) ||
              this.openDoorLateralShift(srcCol, slx, from.y, slz, dir);
            valid.push({ y: y2, footY: toFootY, isWater: toWater, doorLateralShift: shift });
          } else {
            firstHit ??= dstHit ?? srcHit;
          }
        }
      }

      if (stopBelow) break;
    }

    if (valid.length > 0) {
      const matched = valid.find((v) => v.y === step.y) ?? valid.find((v) => matchesStepY(v.footY, step.y));
      if (matched) {
        return {
          ok: true,
          y: matched.y,
          footY: matched.footY,
          isWater: matched.isWater,
          doorLateralShift: matched.doorLateralShift,
        };
      }
      return { ok: false, cause: "changed", actualY: valid[0].y };
    }

    // 進めない理由を特定する。
    const bodyHit =
      firstHit ??
      this.findHitInColumn(
        dstCol,
        step.x,
        step.z,
        from.footY,
        from.footY + BODY_HEIGHT,
        dstBox[0],
        dstBox[1],
        dstBox[2],
        dstBox[3],
        Number.NaN,
        false,
      ) ??
      this.findHitInColumn(
        srcCol,
        from.x,
        from.z,
        from.footY,
        from.footY + BODY_HEIGHT,
        srcBox[0],
        srcBox[1],
        srcBox[2],
        srcBox[3],
        srcExemptIronY,
        srcExemptIronUpper,
      );

    if (bodyHit) {
      if (bodyHit.kind === "lava") {
        return {
          ok: false,
          cause: "blocked",
          detail: `(${bodyHit.x}, ${bodyHit.y}, ${bodyHit.z})に溶岩（${bodyHit.name}）がある。`,
        };
      }
      return {
        ok: false,
        cause: "blocked",
        detail: `(${bodyHit.x}, ${bodyHit.y}, ${bodyHit.z})の${bodyHit.name}にさえぎられている。`,
      };
    }

    if (lavaY !== null) {
      return {
        ok: false,
        cause: "blocked",
        detail: `(${step.x}, ${lavaY}, ${step.z})に溶岩（lava）がある。`,
      };
    }

    if (tooDeepDrop || this.hasSolidBelow(dstCol, dlx, lowY - 1, dlz)) {
      return { ok: false, cause: "blocked", detail: "段差が高すぎて下りられない。" };
    }

    return { ok: false, cause: "blocked", detail: "足場がない。" };
  }

  private hasSolidBelow(col: ChunkColumnLike, lx: number, fromY: number, lz: number): boolean {
    const flags = this.lut.flags;
    for (let by = fromY; by >= this.minY; by--) {
      const st = this.stateInCol(col, lx, by, lz);
      if ((flags[st] & (FLAG_WATER | FLAG_LAVA)) !== 0) return true;
      if (this.lut.supportTop[st] > 0) return true;
    }
    return false;
  }
}
