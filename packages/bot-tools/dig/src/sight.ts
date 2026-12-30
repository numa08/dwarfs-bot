import type { Bot } from "mineflayer";

export type Block = NonNullable<ReturnType<Bot["blockAt"]>>;
export type Position = Bot["entity"]["position"];

type Point = [x: number, y: number, z: number];
type Box = { min: Point; max: Point };

const AXES = [0, 1, 2] as const;
const FULL_BLOCK: Block["shapes"] = [[0, 0, 0, 1, 1, 1]];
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

/** 目から、その座標の1ブロック分の範囲までの距離。サーバーが、掘る操作を受け付けるかを決める距離と同じ。 */
export function distanceToCell(bot: Bot, at: Position): number {
  return distance(eyePosition(bot).toArray(), boxes(at, FULL_BLOCK)[0]);
}

/**
 * 目からreach以内に見える、ブロックの表面の点を探す。
 * 見える点が複数あれば、向きの誤差で外れにくいように、ブロックの中央に近い点を返す。
 */
export function findVisiblePoint(bot: Bot, block: Block, reach: number): Position | "far" | "hidden" {
  const eye = eyePosition(bot).toArray();
  // 草のように当たり判定がないブロックは、1ブロック分の大きさとみなして狙う。
  const targets = boxes(block.position, block.shapes.length > 0 ? block.shapes : FULL_BLOCK);
  if (targets.every((box) => distance(eye, box) > reach)) return "far";

  const center = block.position.offset(0.5, 0.5, 0.5);
  if (targets.some((box) => distance(eye, box) === 0)) return center;

  const obstacles = obstaclesBetween(bot, eye, block.position);
  let best: Position | undefined;
  let visibleFarther = false;
  for (const point of targets.flatMap((box) => facingPoints(eye, box))) {
    if (obstacles.some((box) => passesThrough(eye, point, box))) continue;
    const position = block.position.clone().set(...point);
    if (Math.hypot(...AXES.map((i) => point[i] - eye[i])) > reach) visibleFarther = true;
    else if (!best || position.distanceTo(center) < best.distanceTo(center)) best = position;
  }
  return best ?? (visibleFarther ? "far" : "hidden");
}

function boxes({ x, y, z }: Position, shapes: Block["shapes"]): Box[] {
  return shapes.map(([x0, y0, z0, x1, y1, z1]) => ({
    min: [x + x0, y + y0, z + z0],
    // フェンスと塀の当たり判定は、見た目より高く、1つ上のブロックまで伸びる。
    max: [x + x1, y + Math.min(y1, 1), z + z1],
  }));
}

function distance(from: Point, { min, max }: Box): number {
  return Math.hypot(...AXES.map((i) => Math.max(min[i] - from[i], 0, from[i] - max[i])));
}

/** 目と対象のブロックの間にある、ほかのブロックの当たり判定。 */
function obstaclesBetween(bot: Bot, eye: Point, target: Position): Box[] {
  const at = target.toArray();
  const low = AXES.map((i) => Math.min(Math.floor(eye[i]), at[i]));
  const high = AXES.map((i) => Math.max(Math.floor(eye[i]), at[i]));
  const found: Box[] = [];
  for (let y = low[1]; y <= high[1]; y++) {
    for (let z = low[2]; z <= high[2]; z++) {
      for (let x = low[0]; x <= high[0]; x++) {
        const cell = target.clone().set(x, y, z);
        if (!cell.equals(target)) found.push(...boxes(cell, bot.blockAt(cell, false)?.shapes ?? []));
      }
    }
  }
  return found;
}

/** 目のほうを向いている面の上の、格子状の点。目に一番近い点も含む。 */
function facingPoints(eye: Point, { min, max }: Box): Point[] {
  const samples = AXES.map((i) => {
    const [low, high] = [min[i] + INSET, max[i] - INSET];
    const grid = Array.from({ length: GRID + 1 }, (_, n) => low + ((high - low) * n) / GRID);
    return [...grid, Math.min(Math.max(eye[i], low), high)];
  });
  return AXES.flatMap((axis) => {
    if (eye[axis] >= min[axis] && eye[axis] <= max[axis]) return [];
    const plane = [eye[axis] < min[axis] ? min[axis] : max[axis]];
    const [xs, ys, zs] = AXES.map((i) => (i === axis ? plane : samples[i]));
    return xs.flatMap((x) => ys.flatMap((y) => zs.map((z): Point => [x, y, z])));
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
