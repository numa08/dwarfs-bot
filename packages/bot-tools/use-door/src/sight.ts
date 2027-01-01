import type { Bot } from "mineflayer";

export type Block = NonNullable<ReturnType<Bot["blockAt"]>>;
export type Position = Bot["entity"]["position"];

type Point = [x: number, y: number, z: number];
type Box = { min: Point; max: Point };
type Face = 0 | 1 | 2 | 3 | 4 | 5;

export type VisibleHit = {
  block: Block;
  point: Position;
  face: Face;
};

export type VisibilityResult =
  ({ status: "visible" } & VisibleHit) | { status: "far"; distance: number } | { status: "hidden" };

const AXES = [0, 1, 2] as const;
/** 開いたフェンスゲートなど当たり判定のないブロックに使う1ブロック分の範囲。 */
const FULL_BLOCK: Block["shapes"] = [[0, 0, 0, 1, 1, 1]];
/** 各軸のマイナス面・プラス面に対応するblock_placeのdirection。 */
const FACE_BY_AXIS: readonly [minus: Face, plus: Face][] = [
  [4, 5],
  [0, 1],
  [2, 3],
];
/** 面を調べる点の間隔は、面の幅をこの数で割ったもの。 */
const GRID = 16;
/** 面の縁に接するだけの隣のブロックに当たらないように、点を縁から内側へずらす幅。 */
const INSET = 1e-3;
/** 視線がブロックに接しているだけなのを、計算誤差で通り抜けたとみなさないための余裕。 */
const EPSILON = 1e-6;

export function eyePosition(bot: Bot): Position {
  // eyeHeightは、mineflayerが実行時に持つが、型定義にない。
  const { position, eyeHeight } = bot.entity as Bot["entity"] & { eyeHeight: number };
  return position.offset(0, eyeHeight, 0);
}

/**
 * 目からreach以内に、ほかのブロックにさえぎられずに見える表面の点を、対象のマス群から探す。
 * 見える点が複数あれば、向きの誤差で外れにくいように、そのマスの中央に近い点を返す。
 */
export function findVisibleHit(bot: Bot, parts: readonly Block[], reach: number): VisibilityResult {
  const eye = eyePosition(bot).toArray();
  const partBoxes = parts.map((block) => ({
    block,
    boxes: toBoxes(block.position, block.shapes.length > 0 ? block.shapes : FULL_BLOCK),
  }));

  let minBoxDistance = Number.POSITIVE_INFINITY;
  for (const { block, boxes } of partBoxes) {
    for (const box of boxes) {
      const dist = distance(eye, box);
      if (dist === 0) {
        return { status: "visible", block, point: block.position.offset(0.5, 0.5, 0.5), face: 1 };
      }
      if (dist < minBoxDistance) minBoxDistance = dist;
    }
  }
  if (minBoxDistance > reach) return { status: "far", distance: minBoxDistance };

  const obstacles = obstaclesBetween(bot, eye, parts);
  let best: (VisibleHit & { centerDistance: number }) | undefined;
  let minVisibleFarDistance = Number.POSITIVE_INFINITY;

  for (const { block, boxes } of partBoxes) {
    const center = block.position.offset(0.5, 0.5, 0.5);
    for (const box of boxes) {
      for (const { point, face } of facingPoints(eye, box)) {
        if (obstacles.some((obstacle) => passesThrough(eye, point, obstacle))) continue;
        const dist = Math.hypot(point[0] - eye[0], point[1] - eye[1], point[2] - eye[2]);
        if (dist > reach) {
          if (dist < minVisibleFarDistance) minVisibleFarDistance = dist;
          continue;
        }
        const position = block.position.clone().set(...point);
        const centerDistance = position.distanceTo(center);
        if (!best || centerDistance < best.centerDistance) {
          best = { block, point: position, face, centerDistance };
        }
      }
    }
  }

  if (best) return { status: "visible", block: best.block, point: best.point, face: best.face };
  if (Number.isFinite(minVisibleFarDistance)) return { status: "far", distance: minVisibleFarDistance };
  return { status: "hidden" };
}

function toBoxes({ x, y, z }: Position, shapes: Block["shapes"]): Box[] {
  return shapes.map(([x0, y0, z0, x1, y1, z1]) => ({
    min: [x + x0, y + y0, z + z0],
    // フェンスとフェンスゲートの当たり判定は見た目より高く1.5ブロックあるが、操作できる範囲は1ブロック以内。
    max: [x + x1, y + Math.min(y1, 1), z + z1],
  }));
}

function distance(from: Point, { min, max }: Box): number {
  return Math.hypot(...AXES.map((i) => Math.max(min[i] - from[i], 0, from[i] - max[i])));
}

/** 目と対象マス群の間にある、対象以外のブロックの当たり判定。 */
function obstaclesBetween(bot: Bot, eye: Point, parts: readonly Block[]): Box[] {
  const reference = parts[0].position;
  const low: Point = [Math.floor(eye[0]), Math.floor(eye[1]), Math.floor(eye[2])];
  const high: Point = [Math.floor(eye[0]), Math.floor(eye[1]), Math.floor(eye[2])];
  for (const part of parts) {
    const at = part.position.toArray();
    for (const i of AXES) {
      if (at[i] < low[i]) low[i] = at[i];
      if (at[i] > high[i]) high[i] = at[i];
    }
  }

  const found: Box[] = [];
  for (let y = low[1]; y <= high[1]; y++) {
    for (let z = low[2]; z <= high[2]; z++) {
      for (let x = low[0]; x <= high[0]; x++) {
        const cell = reference.clone().set(x, y, z);
        if (parts.some((part) => part.position.equals(cell))) continue;
        found.push(...toBoxes(cell, bot.blockAt(cell, false)?.shapes ?? []));
      }
    }
  }
  return found;
}

/** 目のほうを向いている面の上の格子状の点と面の向き。目に一番近い点も含む。 */
function facingPoints(eye: Point, { min, max }: Box): { point: Point; face: Face }[] {
  const samples = AXES.map((i) => {
    const [low, high] = [min[i] + INSET, max[i] - INSET];
    const grid = Array.from({ length: GRID + 1 }, (_, n) => low + ((high - low) * n) / GRID);
    return [...grid, Math.min(Math.max(eye[i], low), high)];
  });

  return AXES.flatMap((axis) => {
    if (eye[axis] >= min[axis] && eye[axis] <= max[axis]) return [];
    const minus = eye[axis] < min[axis];
    const plane = [minus ? min[axis] : max[axis]];
    const face = FACE_BY_AXIS[axis][minus ? 0 : 1];
    const [xs, ys, zs] = AXES.map((i) => (i === axis ? plane : samples[i]));
    return xs.flatMap((x) => ys.flatMap((y) => zs.map((z) => ({ point: [x, y, z] as Point, face }))));
  });
}

/** 2点を結ぶ線が、範囲の中を通るか。 */
function passesThrough(from: Point, to: Point, { min, max }: Box): boolean {
  let near = 0;
  let far = 1;
  for (const i of AXES) {
    const delta = to[i] - from[i];
    if (Math.abs(delta) < EPSILON) {
      if (from[i] <= min[i] || from[i] >= max[i]) return false;
      continue;
    }
    const a = (min[i] - from[i]) / delta;
    const b = (max[i] - from[i]) / delta;
    near = Math.max(near, Math.min(a, b));
    far = Math.min(far, Math.max(a, b));
  }
  return far - near > EPSILON;
}
