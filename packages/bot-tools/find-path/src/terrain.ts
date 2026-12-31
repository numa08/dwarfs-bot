import type { Bot } from "mineflayer";

export const EPSILON = 1e-6;
export const BODY_HEIGHT = 1.8;
const BODY_MIN = 0.2;
const BODY_MAX = 0.8;
const STEP_UP_NORMAL = 1.2;
const STEP_UP_WATER = 0.2;
const MAX_DROP_NORMAL = 22;
const MAX_DROP_DRIPSTONE = 10;
const WATER_SURFACE_SOURCE = 8 / 9;

export const CARDINALS = [
  { name: "north", dx: 0, dz: -1 },
  { name: "east", dx: 1, dz: 0 },
  { name: "south", dx: 0, dz: 1 },
  { name: "west", dx: -1, dz: 0 },
] as const;

export type CardinalDirection = (typeof CARDINALS)[number]["name"];

/** 方向 d に進むとき、移動元のマス内で体が通る水平範囲 [x0, x1, z0, z1]。 */
const SRC_BOXES: readonly (readonly [number, number, number, number])[] = [
  [BODY_MIN, BODY_MAX, 0, BODY_MAX], // north (dz = -1)
  [BODY_MIN, 1, BODY_MIN, BODY_MAX], // east  (dx = +1)
  [BODY_MIN, BODY_MAX, BODY_MIN, 1], // south (dz = +1)
  [0, BODY_MAX, BODY_MIN, BODY_MAX], // west  (dx = -1)
];

/** 方向 d に進むとき、移動先のマス内で体が通る水平範囲 [x0, x1, z0, z1]。 */
const DST_BOXES: readonly (readonly [number, number, number, number])[] = [
  [BODY_MIN, BODY_MAX, BODY_MIN, 1], // north (dz = -1)
  [0, BODY_MAX, BODY_MIN, BODY_MAX], // east  (dx = +1)
  [BODY_MIN, BODY_MAX, 0, BODY_MAX], // south (dz = +1)
  [BODY_MIN, 1, BODY_MIN, BODY_MAX], // west  (dx = -1)
];

const FLAG_EMPTY = 1 << 0;
const FLAG_FULL_CUBE = 1 << 1;
const FLAG_WATER = 1 << 2;
const FLAG_LAVA = 1 << 3;
const FLAG_CLOSED_LOWER_DOOR = 1 << 4;
const FLAG_CLOSED_UPPER_DOOR = 1 << 5;
const FLAG_CLOSED_GATE = 1 << 6;
const FLAG_UPWARD_DRIPSTONE_TIP = 1 << 7;
const FLAG_CLOSED_IRON_LOWER_DOOR = 1 << 8;
const FLAG_CLOSED_IRON_UPPER_DOOR = 1 << 9;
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

/** ブロック状態IDごとの当たり判定と属性をキャッシュするテーブル。 */
export class BlockLut {
  readonly registry: RegistryLike;
  readonly computed: Uint8Array;
  readonly flags: Uint16Array;
  readonly supportTop: Float64Array;
  readonly waterTop: Float64Array;
  readonly openedState: Int32Array;
  readonly typeId: Int32Array;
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
    this.openedState = new Int32Array(size).fill(-1);
    this.typeId = new Int32Array(size);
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
    this.typeId[stateId] = block.id;
    const offset = stateId - block.minStateId;
    const colShapes = this.registry.blockCollisionShapes;
    const shapeEntry = colShapes?.blocks[block.name];
    const shapeId = Array.isArray(shapeEntry) ? (shapeEntry[offset] ?? shapeEntry[0]) : shapeEntry;
    const boxes: readonly Shape[] = (shapeId !== undefined ? colShapes?.shapes[String(shapeId)] : undefined) ?? [];
    this.shapes[stateId] = boxes;

    let f = 0;
    const name = block.name;
    if (name === "water") {
      f |= FLAG_WATER | FLAG_EMPTY;
      const level = readWaterLevel(block, offset);
      this.waterTop[stateId] = level === 0 || level >= 8 ? WATER_SURFACE_SOURCE : (8 - level) / 9;
      this.flags[stateId] = f;
      return;
    }
    if (name === "lava") {
      this.flags[stateId] = FLAG_LAVA | FLAG_EMPTY;
      return;
    }

    if (name.endsWith("_door")) {
      const info = readDoorState(block, stateId, offset);
      if (!info.open) {
        if (name === "iron_door") {
          f |= info.lower ? FLAG_CLOSED_IRON_LOWER_DOOR : FLAG_CLOSED_IRON_UPPER_DOOR;
        } else {
          f |= info.lower ? FLAG_CLOSED_LOWER_DOOR : FLAG_CLOSED_UPPER_DOOR;
          this.openedState[stateId] = info.openedStateId;
        }
      }
    } else if (name.endsWith("_fence_gate")) {
      const info = readGateState(block, stateId, offset);
      if (!info.open) {
        f |= FLAG_CLOSED_GATE;
        this.openedState[stateId] = info.openedStateId;
      }
    } else if (name === "pointed_dripstone") {
      if (isUpwardDripstoneTip(block, offset)) {
        f |= FLAG_UPWARD_DRIPSTONE_TIP;
      }
    }

    let top = 0;
    for (let i = 0; i < boxes.length; i++) {
      const box = boxes[i];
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

function readDoorState(
  block: RegistryBlock,
  stateId: number,
  offset: number,
): { open: boolean; lower: boolean; openedStateId: number } {
  const states = block.states;
  if (!states) return { open: true, lower: false, openedStateId: stateId };
  let data = offset;
  let stride = 1;
  let open = true;
  let lower = false;
  let openStride = 0;
  for (let i = states.length - 1; i >= 0; i--) {
    const def = states[i];
    const idx = data % def.num_values;
    data = Math.floor(data / def.num_values);
    if (def.name === "open") {
      open = propValue(def, idx) === true;
      openStride = stride;
    } else if (def.name === "half") {
      lower = propValue(def, idx) === "lower";
    }
    stride *= def.num_values;
  }
  // minecraft-dataのbool状態は0がtrue、1がfalseのため、strideを引くとopen=trueの状態になる。
  return { open, lower, openedStateId: open ? stateId : stateId - openStride };
}

function readGateState(
  block: RegistryBlock,
  stateId: number,
  offset: number,
): { open: boolean; openedStateId: number } {
  const states = block.states;
  if (!states) return { open: true, openedStateId: stateId };
  let data = offset;
  let stride = 1;
  let open = true;
  let openStride = 0;
  for (let i = states.length - 1; i >= 0; i--) {
    const def = states[i];
    const idx = data % def.num_values;
    data = Math.floor(data / def.num_values);
    if (def.name === "open") {
      open = propValue(def, idx) === true;
      openStride = stride;
    }
    stride *= def.num_values;
  }
  return { open, openedStateId: open ? stateId : stateId - openStride };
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

export function getBlockLut(bot: Bot): BlockLut {
  const registry = bot.registry as unknown as RegistryLike;
  let lut = lutCache.get(registry);
  if (!lut) {
    lut = new BlockLut(registry);
    lutCache.set(registry, lut);
  }
  return lut;
}

export type StandingInfo = {
  footY: number;
  isWater: boolean;
  isDripstoneTip: boolean;
  opened: boolean;
};

export type StartInfo = {
  x: number;
  y: number;
  z: number;
  footY: number;
  isWater: boolean;
};

export type Transition = {
  x: number;
  y: number;
  z: number;
  footY: number;
  isWater: boolean;
  openDoor: boolean;
  dropLevels: number;
  cost: number;
  dir: number;
};

const CHUNK_OFFSET = 2_000_000;
const CHUNK_STRIDE = 4_194_304;

export function dropLevelsOf(dropHeight: number): number {
  if (dropHeight <= 0.2 + EPSILON) return 0;
  return Math.max(0, Math.ceil(dropHeight - 0.2 - EPSILON));
}

export function stepCost(openDoor: boolean, toWater: boolean, dropLevels: number): number {
  let cost = 1;
  if (openDoor) cost += 3;
  if (toWater) cost += 8;
  if (dropLevels >= 2) {
    cost += dropLevels <= 3 ? 10 : 10 * (dropLevels - 2);
  }
  return cost;
}

/** 1回のfindPath呼び出し中に地形を読む軽量ラッパー。チャンク参照だけをキャッシュする。 */
export class Terrain {
  readonly world: WorldLike;
  readonly lut: BlockLut;
  readonly minY: number;
  readonly maxY: number;
  private readonly chunkCache = new Map<number, ChunkColumnLike | null>();
  private lastCx = Number.NaN;
  private lastCz = Number.NaN;
  private lastCol: ChunkColumnLike | null = null;
  private readonly cursor = { x: 0, y: 0, z: 0 };

  constructor(bot: Bot) {
    this.world = bot.world as unknown as WorldLike;
    this.lut = getBlockLut(bot);
    const game = bot.game as { minY?: number; height?: number };
    this.minY = game.minY ?? -64;
    this.maxY = this.minY + (game.height ?? 384);
  }

  private getColumn(cx: number, cz: number): ChunkColumnLike | null {
    if (cx === this.lastCx && cz === this.lastCz) return this.lastCol;
    const key = (cx + CHUNK_OFFSET) * CHUNK_STRIDE + (cz + CHUNK_OFFSET);
    let col = this.chunkCache.get(key);
    if (col === undefined) {
      col = this.world.getColumn(cx, cz) ?? null;
      this.chunkCache.set(key, col);
    }
    this.lastCx = cx;
    this.lastCz = cz;
    this.lastCol = col;
    return col;
  }

  isChunkLoaded(x: number, z: number): boolean {
    return this.getColumn(x >> 4, z >> 4) !== null;
  }

  /** 指定座標のブロック状態IDを返す。チャンク未読込なら-1、範囲外Yは0（空気）。 */
  stateAt(x: number, y: number, z: number): number {
    const col = this.getColumn(x >> 4, z >> 4);
    if (col === null) return -1;
    if (y < this.minY || y >= this.maxY) return 0;
    const cursor = this.cursor;
    cursor.x = x & 15;
    cursor.y = y;
    cursor.z = z & 15;
    const stateId = col.getBlockStateId(cursor);
    if (this.lut.computed[stateId] === 0) this.lut.ensure(stateId);
    return stateId;
  }

  /** チャンク読込済み前提で状態IDを読む。 */
  private stateInCol(col: ChunkColumnLike, lx: number, y: number, lz: number): number {
    if (y < this.minY || y >= this.maxY) return 0;
    const cursor = this.cursor;
    cursor.x = lx;
    cursor.y = y;
    cursor.z = lz;
    const stateId = col.getBlockStateId(cursor);
    if (this.lut.computed[stateId] === 0) this.lut.ensure(stateId);
    return stateId;
  }

  /** 出発のマスを特定する。溶岩の中か真下に底がないか未読込ならnull。 */
  resolveStart(posX: number, posY: number, posZ: number): StartInfo | null {
    const sx = Math.floor(posX);
    let sy = Math.floor(posY + EPSILON);
    const sz = Math.floor(posZ);
    const col = this.getColumn(sx >> 4, sz >> 4);
    if (col === null) return null;
    const lx = sx & 15;
    const lz = sz & 15;
    const flags = this.lut.flags;

    const curState = this.stateInCol(col, lx, sy, lz);
    if ((flags[curState] & FLAG_LAVA) !== 0) return null;

    if ((flags[curState] & FLAG_WATER) !== 0) {
      // 水の中なら水面まで上がる。
      let topState = curState;
      while (sy + 1 < this.maxY) {
        const above = this.stateInCol(col, lx, sy + 1, lz);
        if ((flags[above] & FLAG_WATER) === 0) break;
        sy++;
        topState = above;
      }
      const footY = sy + this.lut.waterTop[topState];
      if (!this.hasBottom(col, lx, sy, lz)) return null;
      if (this.hasLavaInRange(col, lx, lz, footY, footY + BODY_HEIGHT)) return null;
      return { x: sx, y: sy, z: sz, footY, isWater: true };
    }

    // 体の真下で最初に当たる面を探す。
    let footY = Number.NaN;
    let isWater = false;
    const curTop = this.lut.supportTop[curState];
    if (curTop > 0 && curTop < 1) {
      footY = sy + curTop;
    } else {
      const belowState = this.stateInCol(col, lx, sy - 1, lz);
      const belowTop = this.lut.supportTop[belowState];
      if (belowTop >= 1) {
        footY = sy - 1 + belowTop;
      } else {
        for (let by = sy - 1; by >= this.minY; by--) {
          const st = this.stateInCol(col, lx, by, lz);
          const f = flags[st];
          if ((f & FLAG_LAVA) !== 0) return null;
          if ((f & FLAG_WATER) !== 0) {
            if (!this.hasBottom(col, lx, by, lz)) return null;
            footY = by + this.lut.waterTop[st];
            isWater = true;
            break;
          }
          const top = this.lut.supportTop[st];
          if (top > 0) {
            footY = by + top;
            break;
          }
        }
      }
    }
    if (Number.isNaN(footY)) return null;
    if (this.hasLavaInRange(col, lx, lz, footY, footY + BODY_HEIGHT)) return null;
    return { x: sx, y: sy, z: sz, footY, isWater };
  }

  private hasBottom(col: ChunkColumnLike, lx: number, y: number, lz: number): boolean {
    const flags = this.lut.flags;
    for (let by = y - 1; by >= this.minY; by--) {
      const st = this.stateInCol(col, lx, by, lz);
      if ((flags[st] & FLAG_EMPTY) === 0) return true;
    }
    return false;
  }

  private hasLavaInRange(col: ChunkColumnLike, lx: number, lz: number, minY: number, maxY: number): boolean {
    const flags = this.lut.flags;
    const yStart = Math.floor(minY);
    const yEnd = Math.floor(maxY - EPSILON);
    for (let by = yStart; by <= yEnd; by++) {
      const st = this.stateInCol(col, lx, by, lz);
      if ((flags[st] & FLAG_LAVA) !== 0 && by + 1 > minY + EPSILON) return true;
    }
    return false;
  }

  /**
   * マス (x, y, z) に立てるか調べる。
   * allowOpenがtrueなら、閉じた開けられる扉・フェンスゲートを開けた後の形で判定する。
   */
  standingAt(x: number, y: number, z: number, allowOpen: boolean): StandingInfo | null {
    const col = this.getColumn(x >> 4, z >> 4);
    if (col === null) return null;
    const lx = x & 15;
    const lz = z & 15;
    const flags = this.lut.flags;
    const rawState = this.stateInCol(col, lx, y, lz);
    const rawFlags = flags[rawState];

    if ((rawFlags & FLAG_LAVA) !== 0) return null;

    let opened = false;
    let openedDoorType = -1;
    let curState = rawState;
    let curFlags = rawFlags;

    if (allowOpen) {
      if ((rawFlags & FLAG_CLOSED_IRON_DOOR) !== 0) return null;
      if ((rawFlags & (FLAG_CLOSED_LOWER_DOOR | FLAG_CLOSED_GATE)) !== 0) {
        opened = true;
        curState = this.lut.openedState[rawState];
        if (this.lut.computed[curState] === 0) this.lut.ensure(curState);
        curFlags = flags[curState];
        if ((rawFlags & FLAG_CLOSED_LOWER_DOOR) !== 0) {
          openedDoorType = this.lut.typeId[rawState];
        }
      }
    }

    let footY: number;
    let isWater = false;
    let isDripstoneTip = false;

    if ((curFlags & FLAG_WATER) !== 0) {
      const aboveState = this.stateInCol(col, lx, y + 1, lz);
      if ((flags[aboveState] & FLAG_WATER) !== 0) return null;
      if (!this.hasBottom(col, lx, y, lz)) return null;
      footY = y + this.lut.waterTop[curState];
      isWater = true;
    } else {
      const curTop = this.lut.supportTop[curState];
      if (curTop > 0) {
        if (curTop >= 1) return null;
        footY = y + curTop;
        isDripstoneTip = (curFlags & FLAG_UPWARD_DRIPSTONE_TIP) !== 0;
      } else {
        const belowState = this.stateInCol(col, lx, y - 1, lz);
        const belowTop = this.lut.supportTop[belowState];
        if (belowTop < 1 || belowTop >= 2) return null;
        footY = y - 1 + belowTop;
        isDripstoneTip = (flags[belowState] & FLAG_UPWARD_DRIPSTONE_TIP) !== 0;
      }
    }

    const exemptIronY = !allowOpen && (rawFlags & FLAG_CLOSED_IRON_DOOR) !== 0 ? y : Number.NaN;
    const exemptIronUpper = !allowOpen && (rawFlags & FLAG_CLOSED_IRON_LOWER_DOOR) !== 0;

    if (
      !this.isColumnClear(
        col,
        lx,
        lz,
        footY,
        footY + BODY_HEIGHT,
        BODY_MIN,
        BODY_MAX,
        BODY_MIN,
        BODY_MAX,
        opened ? y : Number.NaN,
        openedDoorType,
        exemptIronY,
        exemptIronUpper,
      )
    ) {
      return null;
    }

    return { footY, isWater, isDripstoneTip, opened };
  }

  /**
   * 1本の列内で、高さ [minY, maxY]・水平 [hx0, hx1]×[hz0, hz1] に当たり判定と溶岩がないか調べる。
   * openedYが数値なら、その高さ（扉の下半分なら1つ上の上半分も）を開けた後の状態として扱う。
   * exemptIronYが数値なら、その高さ（下半分なら1つ上の上半分も）の閉じた鉄の扉を今の形で判断する。
   */
  private isColumnClear(
    col: ChunkColumnLike,
    lx: number,
    lz: number,
    minY: number,
    maxY: number,
    hx0: number,
    hx1: number,
    hz0: number,
    hz1: number,
    openedY: number,
    openedDoorType: number,
    exemptIronY: number,
    exemptIronUpper: boolean,
  ): boolean {
    const flags = this.lut.flags;
    // フェンスや塀は1つ上のマスまで当たり判定が伸びるため、1つ下から調べる。
    const yStart = Math.floor(minY) - 1;
    const yEnd = Math.floor(maxY - EPSILON);
    for (let by = yStart; by <= yEnd; by++) {
      let st = this.stateInCol(col, lx, by, lz);
      let f = flags[st];
      if (by === openedY && (f & (FLAG_CLOSED_LOWER_DOOR | FLAG_CLOSED_GATE)) !== 0) {
        st = this.lut.openedState[st];
        if (this.lut.computed[st] === 0) this.lut.ensure(st);
        f = flags[st];
      } else if (
        openedDoorType >= 0 &&
        by === openedY + 1 &&
        (f & FLAG_CLOSED_UPPER_DOOR) !== 0 &&
        this.lut.typeId[st] === openedDoorType
      ) {
        st = this.lut.openedState[st];
        if (this.lut.computed[st] === 0) this.lut.ensure(st);
        f = flags[st];
      }

      if ((f & FLAG_LAVA) !== 0) {
        if (by + 1 > minY + EPSILON && by < maxY - EPSILON) return false;
        continue;
      }
      if ((f & FLAG_CLOSED_IRON_DOOR) !== 0) {
        const isExempt =
          by === exemptIronY || (exemptIronUpper && by === exemptIronY + 1 && (f & FLAG_CLOSED_IRON_UPPER_DOOR) !== 0);
        if (!isExempt) {
          if (by < maxY - EPSILON && by + 1 > minY + EPSILON) return false;
          continue;
        }
      }
      if ((f & FLAG_EMPTY) !== 0) continue;
      if ((f & FLAG_FULL_CUBE) !== 0) {
        if (by < maxY - EPSILON && by + 1 > minY + EPSILON) return false;
        continue;
      }

      const boxes = this.lut.shapes[st];
      if (!boxes) continue;
      for (let i = 0; i < boxes.length; i++) {
        const b = boxes[i];
        if (
          b[0] < hx1 - EPSILON &&
          b[3] > hx0 + EPSILON &&
          b[2] < hz1 - EPSILON &&
          b[5] > hz0 + EPSILON &&
          by + b[1] < maxY - EPSILON &&
          by + b[4] > minY + EPSILON
        ) {
          return false;
        }
      }
    }
    return true;
  }

  /**
   * マス (x1, y1, z1) から東西南北の隣へ1歩で進めるすべての遷移をoutに追加する。
   * fromOpenedは、出発マスではなく閉じた扉・フェンスゲートを開けて入ったマスならtrue。
   */
  collectNeighbors(
    x1: number,
    y1: number,
    z1: number,
    fromFootY: number,
    fromWater: boolean,
    fromOpened: boolean,
    fromStart: boolean,
    out: Transition[],
  ): void {
    const srcCol = this.getColumn(x1 >> 4, z1 >> 4);
    if (srcCol === null) return;
    const slx = x1 & 15;
    const slz = z1 & 15;
    const flags = this.lut.flags;

    let srcOpenedDoorType = -1;
    let srcExemptIronY = Number.NaN;
    let srcExemptIronUpper = false;
    if (fromOpened || fromStart) {
      const srcState = this.stateInCol(srcCol, slx, y1, slz);
      const srcFlags = flags[srcState];
      if (fromOpened && (srcFlags & FLAG_CLOSED_LOWER_DOOR) !== 0) {
        srcOpenedDoorType = this.lut.typeId[srcState];
      }
      if (fromStart && (srcFlags & FLAG_CLOSED_IRON_DOOR) !== 0) {
        srcExemptIronY = y1;
        srcExemptIronUpper = (srcFlags & FLAG_CLOSED_IRON_LOWER_DOOR) !== 0;
      }
    }
    const srcOpenedY = fromOpened ? y1 : Number.NaN;

    const maxRise = fromWater ? STEP_UP_WATER : STEP_UP_NORMAL;
    const maxFootY = fromFootY + maxRise + EPSILON;
    const minFootY = fromFootY - (MAX_DROP_NORMAL + 0.2) - EPSILON;
    const topY = Math.min(this.maxY - 1, Math.floor(maxFootY));
    const lowY = Math.max(this.minY, Math.floor(minFootY));

    for (let dir = 0; dir < 4; dir++) {
      const c = CARDINALS[dir];
      const x2 = x1 + c.dx;
      const z2 = z1 + c.dz;
      const dstCol = this.getColumn(x2 >> 4, z2 >> 4);
      if (dstCol === null) continue;
      const dlx = x2 & 15;
      const dlz = z2 & 15;
      const srcBox = SRC_BOXES[dir];
      const dstBox = DST_BOXES[dir];

      for (let y2 = topY; y2 >= lowY; y2--) {
        const rawState = this.stateInCol(dstCol, dlx, y2, dlz);
        const rawFlags = flags[rawState];
        if ((rawFlags & (FLAG_LAVA | FLAG_CLOSED_IRON_DOOR)) !== 0) break;

        let openDoor = false;
        let dstOpenedDoorType = -1;
        let curState = rawState;
        let curFlags = rawFlags;
        if ((rawFlags & (FLAG_CLOSED_LOWER_DOOR | FLAG_CLOSED_GATE)) !== 0) {
          openDoor = true;
          curState = this.lut.openedState[rawState];
          if (this.lut.computed[curState] === 0) this.lut.ensure(curState);
          curFlags = flags[curState];
          if ((rawFlags & FLAG_CLOSED_LOWER_DOOR) !== 0) {
            dstOpenedDoorType = this.lut.typeId[rawState];
          }
        }

        let toFootY = Number.NaN;
        let toWater = false;
        let isDripstoneTip = false;
        let stopBelow = false;

        if ((curFlags & FLAG_WATER) !== 0) {
          const aboveState = this.stateInCol(dstCol, dlx, y2 + 1, dlz);
          if ((flags[aboveState] & FLAG_WATER) === 0 && this.hasBottom(dstCol, dlx, y2, dlz)) {
            toFootY = y2 + this.lut.waterTop[curState];
            toWater = true;
          }
          // 水面より下へ潜ることはない。
          stopBelow = true;
        } else {
          const curTop = this.lut.supportTop[curState];
          if (curTop > 0) {
            if (curTop < 1) {
              toFootY = y2 + curTop;
              isDripstoneTip = (curFlags & FLAG_UPWARD_DRIPSTONE_TIP) !== 0;
            }
            // このマスに足場になる当たり判定があるため、さらに下へは落ちられない。
            stopBelow = true;
          } else {
            const belowState = this.stateInCol(dstCol, dlx, y2 - 1, dlz);
            const belowFlags = flags[belowState];
            const belowTop = this.lut.supportTop[belowState];
            if (belowTop >= 1 && belowTop < 2) {
              toFootY = y2 - 1 + belowTop;
              isDripstoneTip = (belowFlags & FLAG_UPWARD_DRIPSTONE_TIP) !== 0;
              // 閉じたフェンスゲートの上なら、1つ下で開けて通る道もあるため続ける。
              if ((belowFlags & FLAG_CLOSED_GATE) === 0) {
                stopBelow = true;
              }
            }
          }
        }

        if (!Number.isNaN(toFootY) && toFootY <= maxFootY && toFootY >= minFootY) {
          const diff = toFootY - fromFootY;
          const dropLevels = diff < 0 ? dropLevelsOf(-diff) : 0;
          const maxDrop = isDripstoneTip ? MAX_DROP_DRIPSTONE : MAX_DROP_NORMAL;
          if (dropLevels <= maxDrop) {
            const headY = Math.max(toFootY, fromFootY) + BODY_HEIGHT;
            const srcOk = this.isColumnClear(
              srcCol,
              slx,
              slz,
              fromFootY,
              headY,
              srcBox[0],
              srcBox[1],
              srcBox[2],
              srcBox[3],
              srcOpenedY,
              srcOpenedDoorType,
              srcExemptIronY,
              srcExemptIronUpper,
            );
            if (srcOk) {
              const dstOk = this.isColumnClear(
                dstCol,
                dlx,
                dlz,
                toFootY,
                headY,
                dstBox[0],
                dstBox[1],
                dstBox[2],
                dstBox[3],
                openDoor ? y2 : Number.NaN,
                dstOpenedDoorType,
                Number.NaN,
                false,
              );
              if (dstOk) {
                out.push({
                  x: x2,
                  y: y2,
                  z: z2,
                  footY: toFootY,
                  isWater: toWater,
                  openDoor,
                  dropLevels,
                  cost: stepCost(openDoor, toWater, dropLevels),
                  dir,
                });
              }
            }
          }
        }

        if (stopBelow) break;
      }
    }
  }
}
