import type { Bot } from "mineflayer";
import type { Block, FaceVector } from "./blocks.ts";

export type Position = Bot["entity"]["position"];

export type SupportCandidate = {
  block: Block;
  face: FaceVector;
  direction: number;
};

export type PlacementTarget = SupportCandidate & {
  point: Position;
};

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

function eyePosition(bot: Bot): Position {
  // eyeHeightは、mineflayerが実行時に持つが、型定義にない。
  const { position, eyeHeight } = bot.entity as Bot["entity"] & { eyeHeight: number };
  return position.offset(0, eyeHeight, 0);
}

/**
 * 付けられる候補の中から、目からreach以内に見える面と狙う点を探す。
 * 見つからないときは、届かないのか、ほかのブロックに隠れているのかを区別して返す。
 */
export function findPlacementTarget(
  bot: Bot,
  candidates: SupportCandidate[],
  reach: number,
): PlacementTarget | "far" | "hidden" {
  const eye = eyePosition(bot).toArray();
  let best: { target: PlacementTarget; centerDistance: number } | undefined;
  let anyHidden = false;

  for (const candidate of candidates) {
    const result = visiblePointOnFace(bot, eye, candidate.block, candidate.face, reach);
    if (result === "hidden") {
      anyHidden = true;
    } else if (result !== "far") {
      if (!best || result.centerDistance < best.centerDistance) {
        best = { target: { ...candidate, point: result.point }, centerDistance: result.centerDistance };
      }
    }
  }
  return best ? best.target : anyHidden ? "hidden" : "far";
}

function visiblePointOnFace(
  bot: Bot,
  eye: Point,
  block: Block,
  face: FaceVector,
  reach: number,
): { point: Position; centerDistance: number } | "far" | "hidden" {
  const axis = face[0] !== 0 ? 0 : face[1] !== 0 ? 1 : 2;
  const sign = face[axis];
  // レバーなど当たり判定がないブロックは、1ブロック分の大きさとみなして面を調べる。
  const targetBoxes = boxes(block.position, block.shapes.length > 0 ? block.shapes : FULL_BLOCK);
  const facePlane = (box: Box) => (sign > 0 ? box.max[axis] : box.min[axis]);

  if (targetBoxes.every((box) => distanceToFace(eye, box, axis, facePlane(box)) > reach)) return "far";

  const obstacles = obstaclesBetween(bot, eye, block.position);
  let best: { point: Position; centerDistance: number } | undefined;
  let visibleFarther = false;

  for (const box of targetBoxes) {
    const plane = facePlane(box);
    if (distanceToFace(eye, box, axis, plane) > reach) continue;
    // 目の反対側を向いた面（足場の側面など）は、ブロック自身に隠れて見えない。
    if ((eye[axis] - plane) * sign <= EPSILON) continue;

    const otherSelfBoxes = targetBoxes.filter((other) => other !== box);
    const center = faceCenter(box, axis, plane);
    for (const point of facePoints(eye, box, axis, plane)) {
      if (obstacles.some((obstacle) => passesThrough(eye, point, obstacle))) continue;
      if (otherSelfBoxes.some((obstacle) => passesThrough(eye, point, obstacle))) continue;
      if (Math.hypot(...AXES.map((i) => point[i] - eye[i])) > reach) {
        visibleFarther = true;
        continue;
      }
      const centerDistance = Math.hypot(...AXES.map((i) => point[i] - center[i]));
      if (!best || centerDistance < best.centerDistance) {
        best = { point: block.position.clone().set(...point), centerDistance };
      }
    }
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

function distanceToFace(from: Point, { min, max }: Box, axis: 0 | 1 | 2, plane: number): number {
  return Math.hypot(
    ...AXES.map((i) => (i === axis ? Math.abs(from[i] - plane) : Math.max(min[i] - from[i], 0, from[i] - max[i]))),
  );
}

function faceCenter({ min, max }: Box, axis: 0 | 1 | 2, plane: number): Point {
  return AXES.map((i) => (i === axis ? plane : (min[i] + max[i]) / 2)) as Point;
}

/** 対象の面の上の、格子状の点。目に一番近い点も含む。 */
function facePoints(eye: Point, { min, max }: Box, axis: 0 | 1 | 2, plane: number): Point[] {
  const samples = AXES.map((i) => {
    if (i === axis) return [plane];
    const inset = Math.min(INSET, (max[i] - min[i]) / 4);
    const [low, high] = [min[i] + inset, max[i] - inset];
    const grid = Array.from({ length: GRID + 1 }, (_, n) => low + ((high - low) * n) / GRID);
    return [...grid, Math.min(Math.max(eye[i], low), high)];
  });
  const [xs, ys, zs] = samples;
  return xs.flatMap((x) => ys.flatMap((y) => zs.map((z): Point => [x, y, z])));
}

/** 目と付ける相手のブロックの間にある、ほかのブロックの当たり判定。 */
function obstaclesBetween(bot: Bot, eye: Point, support: Position): Box[] {
  const at = support.toArray();
  const low = AXES.map((i) => Math.min(Math.floor(eye[i]), at[i]));
  const high = AXES.map((i) => Math.max(Math.floor(eye[i]), at[i]));
  const found: Box[] = [];
  for (let y = low[1]; y <= high[1]; y++) {
    for (let z = low[2]; z <= high[2]; z++) {
      for (let x = low[0]; x <= high[0]; x++) {
        const cell = support.clone().set(x, y, z);
        if (!cell.equals(support)) found.push(...boxes(cell, bot.blockAt(cell, false)?.shapes ?? []));
      }
    }
  }
  return found;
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
