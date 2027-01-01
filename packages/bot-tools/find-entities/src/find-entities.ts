import type { Bot } from "mineflayer";

export type Direction = "north" | "northeast" | "east" | "southeast" | "south" | "southwest" | "west" | "northwest";

export type FoundEntity = {
  /** 一致した名前。引数のnameと同じ文字列。例: "cow" */
  name: string;
  /** エンティティがいるマスの座標。整数 */
  x: number;
  y: number;
  z: number;
  /** ボットのマスからの直線距離（ブロック）。小数第1位まで */
  distance: number;
  /** ボットから見た水平の方向。真上、真下、ボットと同じマスならnull */
  direction: Direction | null;
};

export type FindEntitiesOptions = {
  maxDistance?: number;
  maxCount?: number;
};

export const DISTANCE_ERROR = "maxDistanceには、1〜64の数を渡してください。";
export const COUNT_ERROR = "maxCountには、1〜100の整数を渡してください。";
const DISCONNECTED_ERROR =
  "ボットはサーバーから切断されているため、エンティティを探せない。もう一度joinしてから呼ぶこと。";
const DEAD_ERROR = "ボットは死亡しているため、エンティティを探せない。復活してからもう一度呼ぶこと。";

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

type Entity = Bot["entities"][string];

type Candidate = {
  x: number;
  y: number;
  z: number;
  square: number;
};

/** 指定した名前のエンティティをボットの周りから探し、近い順に返す。 */
export function findEntities(bot: Bot, name: string, options: FindEntitiesOptions = {}): FoundEntity[] {
  // mineflayerは切断後も最後のエンティティを残すため、切断済みならエラーにする。
  if (bot._client.ended) {
    throw new Error(DISCONNECTED_ERROR);
  }
  // bot.isAliveはディメンション移動だけでもfalseになるため、体力で死亡を判定する。
  if (bot.health <= 0) {
    throw new Error(DEAD_ERROR);
  }

  const maxDistance = options.maxDistance ?? 32;
  if (typeof maxDistance !== "number" || !Number.isFinite(maxDistance) || maxDistance < 1 || maxDistance > 64) {
    throw new Error(DISTANCE_ERROR);
  }
  const maxCount = options.maxCount ?? 10;
  if (typeof maxCount !== "number" || !Number.isInteger(maxCount) || maxCount < 1 || maxCount > 100) {
    throw new Error(COUNT_ERROR);
  }

  if (name === "") return [];

  const self = bot.entity;
  const bx = Math.floor(self.position.x);
  const by = Math.floor(self.position.y);
  const bz = Math.floor(self.position.z);

  const candidates: Candidate[] = [];
  for (const entity of Object.values(bot.entities)) {
    if (entity === self || entity.id === self.id) continue;
    if (entityNameOf(entity) !== name) continue;

    const x = Math.floor(entity.position.x) || 0;
    const y = Math.floor(entity.position.y) || 0;
    const z = Math.floor(entity.position.z) || 0;
    const dx = x - bx;
    const dy = y - by;
    const dz = z - bz;
    const square = dx * dx + dy * dy + dz * dz;
    if (Math.sqrt(square) > maxDistance) continue;

    candidates.push({ x, y, z, square });
  }

  candidates.sort((a, b) => a.square - b.square || a.x - b.x || a.y - b.y || a.z - b.z);

  return candidates.slice(0, maxCount).map(({ x, y, z, square }) => ({
    name,
    x,
    y,
    z,
    distance: Math.round(Math.sqrt(square) * 10) / 10,
    direction: directionOf(x - bx, z - bz),
  }));
}

function entityNameOf(entity: Entity): string | null {
  if (entity.type === "player") {
    return entity.username ?? null;
  }
  if (entity.name === "item" || entity.name === "Item" || entity.name === "item_stack") {
    try {
      return entity.getDroppedItem()?.name ?? null;
    } catch {
      // spawn_entityの直後はアイテムのmetadataがまだ届いておらず、getDroppedItem()が例外を投げる。
      return null;
    }
  }
  return entity.name ?? null;
}

function directionOf(dx: number, dz: number): Direction | null {
  if (dx === 0 && dz === 0) return null;
  const index = (Math.round(Math.atan2(dx, -dz) / (Math.PI / 4)) + 8) % 8;
  return DIRECTIONS[index] ?? null;
}
