import type { Bot } from "mineflayer";

const HALF_WIDTH = 0.3;
const HEIGHT = 1.8;
/** この高さまでの段差は、mineflayerの物理計算が跳ばずに上る。 */
const STEP_HEIGHT = 0.6;
/** 跳んで上れる段差の高さ。跳ぶと約1.25上がる。フェンスの1.5は超えない。 */
const JUMP_HEIGHT = 1.2;
/** ぶつかっている障害物を探す距離。 */
const REACH = 0.05;
/** 接しているだけのブロックを、計算誤差で重なっているとみなさないための余裕。 */
const EPSILON = 1e-4;

type Box = { min: [x: number, y: number, z: number]; max: [x: number, y: number, z: number] };

/** mineflayerが実行時に持つが、型定義にない値。 */
type Physical = { isInWater?: boolean; isInLava?: boolean; isCollidedHorizontally?: boolean };

/** yawの向きに歩いているボットが、いま跳ぶ操作をするべきか。 */
export function shouldJump(bot: Bot, yaw: number): boolean {
  const entity = bot.entity as Bot["entity"] & Physical;
  if (entity.isInWater || entity.isInLava) return true;
  if (!entity.onGround || !entity.isCollidedHorizontally) return false;
  // 斜めに歩くときは、片方の軸だけが段差に当たることがあるので、軸ごとに調べる。
  const dx = Math.round(-Math.sin(yaw));
  const dz = Math.round(-Math.cos(yaw));
  return (dx !== 0 && canClimb(bot, dx, 0)) || (dz !== 0 && canClimb(bot, 0, dz));
}

/** 指定した軸の向きで当たっている障害物に、跳んで上れるか。 */
function canClimb(bot: Bot, dx: number, dz: number): boolean {
  const obstacles = collisions(bot, body(bot, dx * REACH, 0, dz * REACH));
  const rise = Math.max(...obstacles.map(({ max }) => max[1])) - bot.entity.position.y;
  if (!(rise > STEP_HEIGHT && rise <= JUMP_HEIGHT)) return false;

  const rising = body(bot, 0, 0, 0);
  rising.max[1] += rise;
  // 体の幅だけ進んだ場所で調べ、段差の奥にある壁やフェンスにも気づけるようにする。
  const landing = body(bot, dx * HALF_WIDTH * 2, rise, dz * HALF_WIDTH * 2);
  return collisions(bot, rising).length === 0 && collisions(bot, landing).length === 0;
}

/** いまの位置からずらした、ボットの体の範囲。 */
function body(bot: Bot, dx: number, dy: number, dz: number): Box {
  const { x, y, z } = bot.entity.position.offset(dx, dy, dz);
  return { min: [x - HALF_WIDTH, y, z - HALF_WIDTH], max: [x + HALF_WIDTH, y + HEIGHT, z + HALF_WIDTH] };
}

/** 範囲と重なる、ブロックの当たり判定。 */
function collisions(bot: Bot, area: Box): Box[] {
  const found: Box[] = [];
  const cursor = bot.entity.position.clone();
  // フェンスと塀の当たり判定は1つ上のブロックまで伸びるので、1つ下から調べる。
  for (let y = Math.floor(area.min[1]) - 1; y <= Math.floor(area.max[1]); y++) {
    for (let z = Math.floor(area.min[2]); z <= Math.floor(area.max[2]); z++) {
      for (let x = Math.floor(area.min[0]); x <= Math.floor(area.max[0]); x++) {
        // 地形を受け取っていない場所は、mineflayerの物理計算と同じく、何もないとみなす。
        for (const [x0, y0, z0, x1, y1, z1] of bot.blockAt(cursor.set(x, y, z), false)?.shapes ?? []) {
          const box: Box = { min: [x + x0, y + y0, z + z0], max: [x + x1, y + y1, z + z1] };
          if (overlaps(box, area)) found.push(box);
        }
      }
    }
  }
  return found;
}

function overlaps(a: Box, b: Box): boolean {
  return ([0, 1, 2] as const).every((i) => a.min[i] < b.max[i] - EPSILON && a.max[i] > b.min[i] + EPSILON);
}
