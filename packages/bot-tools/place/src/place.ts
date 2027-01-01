import type { Bot } from "mineflayer";
import {
  type Block,
  canPlaceInto,
  type FaceVector,
  isReplaceable,
  placedBlockNames,
  wouldModifyNeighbor,
} from "./blocks.ts";
import { findPlacementTarget, type PlacementTarget, type Position, type SupportCandidate } from "./sight.ts";

export type PlaceResult = {
  /** 置いたブロックの名前。`minecraft:`を除いたもの。例: "dirt" */
  block: string;
  /** 置いた座標 */
  x: number;
  y: number;
  z: number;
  /** 持ち物に残っている、置いたものと同じアイテムの個数。手に持っている分だけでなく、ほかの欄の分も含む */
  remaining: number;
};

/** サーバーからの返事を待つ最長の時間。 */
const WAIT_MS = 5_000;
/** 付けられる面が届く距離。人間のプレイヤーが届く距離。 */
const REACH = 4.5;

/** 隣のブロックを探す向きと、そのブロックから置く場所へ向く面（block_placeのdirectionと組にする）。 */
const NEIGHBORS: readonly { offset: FaceVector; face: FaceVector; direction: number }[] = [
  { offset: [0, -1, 0], face: [0, 1, 0], direction: 1 },
  { offset: [0, 1, 0], face: [0, -1, 0], direction: 0 },
  { offset: [0, 0, -1], face: [0, 0, 1], direction: 3 },
  { offset: [0, 0, 1], face: [0, 0, -1], direction: 2 },
  { offset: [-1, 0, 0], face: [1, 0, 0], direction: 5 },
  { offset: [1, 0, 0], face: [-1, 0, 0], direction: 4 },
];

const queues = new WeakMap<Bot, Promise<void>>();

/** 指定した座標に、今手に持っているブロックを1つ置く。呼び出しが重なったら受け取った順に1つずつ置く。 */
export function place(bot: Bot, x: number, y: number, z: number): Promise<PlaceResult> {
  if (![x, y, z].every(Number.isInteger)) {
    return Promise.reject(new Error(`座標が整数でない: (${x}, ${y}, ${z})。x、y、zを整数にして、もう一度呼ぶこと。`));
  }
  const previous = queues.get(bot) ?? Promise.resolve();
  const run = previous.then(() => placeOnce(bot, x, y, z));
  queues.set(
    bot,
    run.then(
      () => {},
      () => {},
    ),
  );
  return run;
}

async function placeOnce(bot: Bot, x: number, y: number, z: number): Promise<PlaceResult> {
  if (bot._client.ended) {
    throw new Error("ボットはサーバーから切断されているため、置けない。もう一度joinしてから呼ぶこと。");
  }
  // bot.isAliveは、ディメンションを移動しただけでもfalseになる。
  if (bot.health <= 0) {
    throw new Error("ボットは死亡しているため、置けない。復活を待ってから呼ぶこと。");
  }

  const held = bot.heldItem;
  if (!held) {
    throw new Error("手に何も持っていないため、置けない。置きたいブロックを手に持ってから、もう一度呼ぶこと。");
  }
  const expectedBlocks = placedBlockNames(bot, held.name);
  if (!expectedBlocks) {
    throw new Error(
      `手に持っている${held.name}は、ブロックとして置けないアイテムである。置けるブロックを手に持ってから、もう一度呼ぶこと。`,
    );
  }

  const position = bot.entity.position.clone().set(x, y, z);
  const current = bot.blockAt(position);
  if (!current) {
    throw new Error(
      `${position}の地形を、まだ受け取っていない。近くまで移動するか、少し待ってから、もう一度呼ぶこと。`,
    );
  }
  if (!canPlaceInto(current, held.name)) {
    throw new Error(
      `${position}はすでに${current.name}で埋まっているため、置けない。空いている場所の座標を渡すか、先に掘ること。`,
    );
  }

  const target = selectTarget(bot, position, held.name);
  // mineflayerは向いている方向を基準に歩くので、歩いている途中に向きを変えると、進む方向が変わる。
  const walking = (["forward", "back", "left", "right"] as const).some((control) => bot.getControlState(control));
  if (!walking) void bot.lookAt(target.point, true);

  return sendAndWait(bot, position, target, held.name, expectedBlocks);
}

function selectTarget(bot: Bot, position: Position, itemName: string): PlacementTarget {
  const candidates: SupportCandidate[] = [];
  for (const { offset, face, direction } of NEIGHBORS) {
    const neighbor = bot.blockAt(position.offset(offset[0], offset[1], offset[2]));
    if (!neighbor || isReplaceable(neighbor)) continue;
    if (wouldModifyNeighbor(neighbor, face, itemName)) continue;
    candidates.push({ block: neighbor, face, direction });
  }
  if (candidates.length === 0) {
    throw new Error(`${position}の隣に、付けられるブロックがない。隣にブロックがある場所の座標を渡すこと。`);
  }

  const target = findPlacementTarget(bot, candidates, REACH);
  if (target === "far") {
    throw new Error(
      `${position}の隣のブロックの面は遠くて届かない。目から${REACH}ブロック以内に近づいてから、もう一度呼ぶこと。`,
    );
  }
  if (target === "hidden") {
    throw new Error(
      `${position}の隣のブロックの面は、ほかのブロックに隠れていて見えない。面が見える場所へ移動してから、もう一度呼ぶこと。`,
    );
  }
  return target;
}

function sendAndWait(
  bot: Bot,
  position: Position,
  target: PlacementTarget,
  itemName: string,
  expectedBlocks: Set<string>,
): Promise<PlaceResult> {
  const client = bot._client;
  const blockUpdate = `blockUpdate:${position}` as "blockUpdate:(x, y, z)";
  const sequence = (bot as Bot & { _nextSequence(): number })._nextSequence();
  const deferred = Promise.withResolvers<PlaceResult>();
  let placedBlock: string | undefined;

  const cleanUp = () => {
    clearTimeout(timer);
    bot.removeListener(blockUpdate, onBlockUpdate);
    bot.removeListener("health", onHealth);
    bot.removeListener("end", onEnd);
    client.removeListener("acknowledge_player_digging", onAcknowledge);
  };
  const fail = (message: string) => {
    cleanUp();
    deferred.reject(new Error(message));
  };

  const onBlockUpdate = (_before: Block | null, after: Block | null) => {
    if (!after) {
      fail(`別のディメンションへ移ったため、${position}に${itemName}が置かれたかどうか分からない。`);
    } else if (placedBlock === undefined && expectedBlocks.has(after.name)) {
      placedBlock = after.name;
    }
  };
  const onAcknowledge = ({ sequenceId }: { sequenceId: number }) => {
    if (sequenceId < sequence) return;
    if (placedBlock !== undefined) {
      cleanUp();
      deferred.resolve({
        block: placedBlock,
        x: position.x,
        y: position.y,
        z: position.z,
        remaining: countItem(bot, itemName),
      });
    } else {
      fail(
        `${position}に${itemName}を置けなかった（サーバーが認めなかった）。アドベンチャーモード、ワールドの境界の外、置く場所にプレイヤーやモブがいる、そのブロックを支えられない場所などが考えられる。`,
      );
    }
  };
  // deathイベントは、ディメンションを移動した直後の死亡では出ない。
  const onHealth = () => {
    if (bot.health <= 0) {
      fail(`ボットが死亡したため、${position}への配置を中止した。復活を待ってから、もう一度呼ぶこと。`);
    }
  };
  const onEnd = () => fail(`サーバーから切断されたため、${position}への配置を中止した。もう一度joinしてから呼ぶこと。`);

  const timer = setTimeout(
    () =>
      fail(
        `5秒たってもサーバーから返事がなく、${position}に${itemName}が置かれたかどうか分からない。周囲の状態を確認してから、必要ならもう一度呼ぶこと。`,
      ),
    WAIT_MS,
  );

  bot.on(blockUpdate, onBlockUpdate);
  bot.on("health", onHealth);
  bot.on("end", onEnd);
  client.on("acknowledge_player_digging", onAcknowledge);

  // チェストやレバーなど右クリックで動くブロックを作動させないため、置く瞬間だけしゃがむ。
  const shouldSneak = !bot.getControlState("sneak");
  if (shouldSneak) bot.setControlState("sneak", true);
  try {
    client.write("block_place", {
      hand: 0,
      location: target.block.position,
      direction: target.direction,
      cursorX: clamp01(target.point.x - target.block.position.x),
      cursorY: clamp01(target.point.y - target.block.position.y),
      cursorZ: clamp01(target.point.z - target.block.position.z),
      insideBlock: false,
      worldBorderHit: false,
      sequence,
    });
    bot.swingArm("right");
  } finally {
    if (shouldSneak && !client.ended) bot.setControlState("sneak", false);
  }

  return deferred.promise;
}

function clamp01(value: number): number {
  return Math.min(Math.max(value, 0), 1);
}

/** 防具と左手を除く持ち物のすべての欄から、指定したアイテムの個数を合計する。 */
function countItem(bot: Bot, itemName: string): number {
  let total = 0;
  for (const item of bot.inventory.slots.slice(9, 45)) {
    if (item?.name === itemName) total += item.count;
  }
  return total;
}
