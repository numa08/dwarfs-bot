import type { Bot } from "mineflayer";
import { CARDINALS, Terrain, type Transition } from "./terrain.ts";
import type { FindPathResult, PathLeg, PathStep } from "./tool.ts";

const MIN_DISTANCE = 1;
const MAX_DISTANCE = 128;
const DEFAULT_DISTANCE = 64;
const MAX_EXPANDED = 20_000;

const REL_OFFSET = 32_768;
const REL_STRIDE = 65_536;
const Y_OFFSET = 2_048;
const Y_STRIDE = 4_096;

/** (f, h, id) の順で最小を取り出す二分ヒープ。遅延削除でO(log N)の更新を行う。 */
class OpenHeap {
  private ids: number[] = [];
  private fs: number[] = [];
  private hs: number[] = [];
  size = 0;

  push(id: number, f: number, h: number): void {
    let i = this.size++;
    const ids = this.ids;
    const fs = this.fs;
    const hs = this.hs;
    while (i > 0) {
      const p = (i - 1) >> 1;
      const pf = fs[p];
      if (f > pf || (f === pf && (h > hs[p] || (h === hs[p] && id >= ids[p])))) break;
      ids[i] = ids[p];
      fs[i] = pf;
      hs[i] = hs[p];
      i = p;
    }
    ids[i] = id;
    fs[i] = f;
    hs[i] = h;
  }

  pop(): number {
    const ids = this.ids;
    const fs = this.fs;
    const hs = this.hs;
    const top = ids[0];
    const n = --this.size;
    if (n > 0) {
      const id = ids[n];
      const f = fs[n];
      const h = hs[n];
      let i = 0;
      const half = n >> 1;
      while (i < half) {
        let c = (i << 1) + 1;
        const r = c + 1;
        if (r < n && (fs[r] < fs[c] || (fs[r] === fs[c] && (hs[r] < hs[c] || (hs[r] === hs[c] && ids[r] < ids[c]))))) {
          c = r;
        }
        const cf = fs[c];
        if (f < cf || (f === cf && (h < hs[c] || (h === hs[c] && id <= ids[c])))) break;
        ids[i] = ids[c];
        fs[i] = cf;
        hs[i] = hs[c];
        i = c;
      }
      ids[i] = id;
      fs[i] = f;
      hs[i] = h;
    }
    return top;
  }
}

export function validateInput(bot: Bot, x: number, y: number, z: number, maxDistance: number): void {
  if (![x, y, z].every(Number.isInteger)) {
    throw new Error(`座標が整数でない: (${x}, ${y}, ${z})。x、y、zを整数にして、もう一度呼ぶこと。`);
  }
  if (typeof maxDistance !== "number" || !(maxDistance >= MIN_DISTANCE && maxDistance <= MAX_DISTANCE)) {
    throw new Error(
      `maxDistanceが正しくない: ${maxDistance}。${MIN_DISTANCE}以上${MAX_DISTANCE}以下の数を渡して、もう一度呼ぶこと。`,
    );
  }
  if (bot._client.ended) {
    throw new Error("ボットはサーバーから切断されているため、ルートを探せない。もう一度joinしてから呼ぶこと。");
  }
  // bot.isAliveは、ディメンションを移動しただけでもfalseになる。
  if (bot.health <= 0) {
    throw new Error("ボットは死亡しているため、ルートを探せない。復活を待ってから呼ぶこと。");
  }
}

export function buildLegs(dirs: number[]): PathLeg[] {
  const legs: PathLeg[] = [];
  for (let i = 0; i < dirs.length; i++) {
    const direction = CARDINALS[dirs[i]].name;
    const last = legs[legs.length - 1];
    if (last && last.direction === direction) {
      last.steps++;
    } else {
      legs.push({ direction, steps: 1 });
    }
  }
  return legs;
}

export function findPath(
  bot: Bot,
  x: number,
  y: number,
  z: number,
  options: { maxDistance?: number } = {},
): FindPathResult {
  const maxDistance = options.maxDistance ?? DEFAULT_DISTANCE;
  validateInput(bot, x, y, z, maxDistance);

  const terrain = new Terrain(bot);
  const pos = bot.entity.position;
  // 1〜4の順に調べるため、出発マスの仮座標は先に計算する。
  const rawSx = Math.floor(pos.x);
  const rawSy = Math.floor(pos.y + 1e-6);
  const rawSz = Math.floor(pos.z);

  const start = terrain.resolveStart(pos.x, pos.y, pos.z);
  const sx = start ? start.x : rawSx;
  const sy = start ? start.y : rawSy;
  const sz = start ? start.z : rawSz;

  // 1. 目的地がmaxDistanceより遠い。
  const ddx = x - sx;
  const ddy = y - sy;
  const ddz = z - sz;
  if (ddx * ddx + ddy * ddy + ddz * ddz > maxDistance * maxDistance) {
    return {
      found: false,
      reason: `目的地(${x}, ${y}, ${z})は出発地から直線距離がmaxDistance(${maxDistance})より遠いため、ルートを探せない。途中の地点を目的地にするか、maxDistanceを大きくすること。`,
    };
  }

  // 2. 目的地の地形を受け取っていない。
  if (!terrain.isChunkLoaded(x, z)) {
    return {
      found: false,
      reason: `目的地(${x}, ${y}, ${z})の地形をまだ受け取っていないため、ルートを探せない。近くまで移動するか、少し待ってからもう一度呼ぶこと。`,
    };
  }

  // 3. 目的地に立てない。
  const isSameAsStart = sx === x && sy === y && sz === z;
  if (terrain.standingAt(x, y, z, !isSameAsStart) === null) {
    return {
      found: false,
      reason: `目的地(${x}, ${y}, ${z})には立てない（壁の中、空中、溶岩の中など）。立てるマスの座標を指定すること。`,
    };
  }

  // 4. 出発できない。
  if (start === null) {
    return {
      found: false,
      reason: "ボットが溶岩の中にいるか真下に底がないため、現在地から出発できない。",
    };
  }

  if (isSameAsStart) {
    return { found: true, steps: [], legs: [], length: 0, maxDrop: 0 };
  }

  // A*探索（整数キー＋フラット配列でオブジェクト確保を抑える）
  const nodeKeyToId = new Map<number, number>();
  const nodeX: number[] = [sx];
  const nodeY: number[] = [sy];
  const nodeZ: number[] = [sz];
  const nodeFootY: number[] = [start.footY];
  const nodeWater: number[] = [start.isWater ? 1 : 0];
  const nodeOpened: number[] = [0];
  const nodeG: number[] = [0];
  const nodeParent: number[] = [-1];
  const nodeDrop: number[] = [0];
  const nodeDir: number[] = [-1];
  const nodeClosed: number[] = [0];

  const keyOf = (nx: number, ny: number, nz: number): number =>
    ((nx - sx + REL_OFFSET) * REL_STRIDE + (nz - sz + REL_OFFSET)) * Y_STRIDE + (ny + Y_OFFSET);

  nodeKeyToId.set(keyOf(sx, sy, sz), 0);
  const heap = new OpenHeap();
  const h0 = Math.abs(x - sx) + Math.abs(z - sz);
  heap.push(0, h0, h0);

  const neighbors: Transition[] = [];
  let expanded = 0;

  while (heap.size > 0) {
    const id = heap.pop();
    if (nodeClosed[id] !== 0) continue;

    const nx = nodeX[id];
    const ny = nodeY[id];
    const nz = nodeZ[id];
    if (nx === x && ny === y && nz === z) {
      const steps: PathStep[] = [];
      const dirs: number[] = [];
      let maxDrop = 0;
      let cur = id;
      while (cur > 0) {
        steps.push({
          x: nodeX[cur],
          y: nodeY[cur],
          z: nodeZ[cur],
          action: nodeOpened[cur] !== 0 ? "open-door" : null,
        });
        dirs.push(nodeDir[cur]);
        if (nodeDrop[cur] > maxDrop) maxDrop = nodeDrop[cur];
        cur = nodeParent[cur];
      }
      steps.reverse();
      dirs.reverse();
      return {
        found: true,
        steps,
        legs: buildLegs(dirs),
        length: steps.length,
        maxDrop,
      };
    }

    nodeClosed[id] = 1;
    expanded++;
    if (expanded > MAX_EXPANDED) {
      return {
        found: false,
        reason:
          "調べたマスが20,000を超えたため探索を打ち切った。ルートがないとは限らない。途中の地点を目的地にしてもう一度試すこと。",
      };
    }

    neighbors.length = 0;
    terrain.collectNeighbors(nx, ny, nz, nodeFootY[id], nodeWater[id] !== 0, nodeOpened[id] !== 0, id === 0, neighbors);
    const baseG = nodeG[id];

    for (let i = 0; i < neighbors.length; i++) {
      const t = neighbors[i];
      const key = keyOf(t.x, t.y, t.z);
      const nextG = baseG + t.cost;
      let nId = nodeKeyToId.get(key);
      if (nId === undefined) {
        nId = nodeX.length;
        nodeKeyToId.set(key, nId);
        nodeX.push(t.x);
        nodeY.push(t.y);
        nodeZ.push(t.z);
        nodeFootY.push(t.footY);
        nodeWater.push(t.isWater ? 1 : 0);
        nodeOpened.push(t.openDoor ? 1 : 0);
        nodeG.push(nextG);
        nodeParent.push(id);
        nodeDrop.push(t.dropLevels);
        nodeDir.push(t.dir);
        nodeClosed.push(0);
        const h = Math.abs(x - t.x) + Math.abs(z - t.z);
        heap.push(nId, nextG + h, h);
      } else if (nodeClosed[nId] === 0 && nextG < nodeG[nId]) {
        nodeG[nId] = nextG;
        nodeParent[nId] = id;
        nodeOpened[nId] = t.openDoor ? 1 : 0;
        nodeDrop[nId] = t.dropLevels;
        nodeDir[nId] = t.dir;
        const h = Math.abs(x - t.x) + Math.abs(z - t.z);
        heap.push(nId, nextG + h, h);
      }
    }
  }

  return {
    found: false,
    reason: `目的地(${x}, ${y}, ${z})まで歩いて行けるルートがない。別の目的地を選ぶか、途中の障害物を取り除くこと。`,
  };
}
