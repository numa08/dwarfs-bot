import type { Bot } from "mineflayer";
import { type Block, findVisibleHit, type Position, type VisibleHit } from "./sight.ts";

export type UseDoorResult = {
  /** 扉かフェンスゲートの名前。`minecraft:`を除いたもの。例: "oak_door" */
  block: string;
  /** 扉なら下半分の座標。フェンスゲートなら、そのマスの座標 */
  x: number;
  y: number;
  z: number;
  /** 呼び出しが終わったときの状態。開いていればtrue */
  open: boolean;
};

/** 目から操作できる最大距離。人間のプレイヤーが届く距離。 */
const REACH = 4.5;
/** 操作を送ってから結果が届くのを待つ最長の時間。 */
const TIMEOUT_MS = 5_000;
const WALK_CONTROLS = ["forward", "back", "left", "right"] as const;

type Target = {
  kind: "door" | "fence_gate";
  name: string;
  base: Position;
  parts: Block[];
  open: boolean;
};

/** 同じ扉・フェンスゲートへの同時呼び出しを順番に処理するための待ち行列。 */
const queues = new WeakMap<Bot, Map<string, Promise<void>>>();

/** 指定した座標の扉またはフェンスゲートを1つ開閉する。 */
export async function useDoor(bot: Bot, x: number, y: number, z: number, open?: boolean): Promise<UseDoorResult> {
  if (![x, y, z].every(Number.isInteger)) {
    throw new Error(`座標が整数でない: (${x}, ${y}, ${z})。x、y、zを整数にして、もう一度呼ぶこと。`);
  }
  assertBotReady(bot);

  const position = bot.entity.position.clone().set(x, y, z);
  const initial = resolveTarget(bot, position);
  const key = `${initial.base.x},${initial.base.y},${initial.base.z}`;

  return serialize(bot, key, () => operate(bot, position, open));
}

function assertBotReady(bot: Bot): void {
  if (bot._client.ended || bot._client.socket?.destroyed) {
    throw new Error("ボットはサーバーから切断されているため、開閉できない。もう一度joinしてから呼ぶこと。");
  }
  // bot.isAliveは、ディメンションを移動しただけでもfalseになる。
  if (bot.health <= 0) {
    throw new Error("ボットは死亡しているため、開閉できない。復活を待ってから呼ぶこと。");
  }
}

function isOperableDoor(name: string): boolean {
  return name.endsWith("_door") && name !== "iron_door";
}

function isFenceGate(name: string): boolean {
  return name.endsWith("_fence_gate");
}

function isSameKind(kind: Target["kind"], name: string): boolean {
  return kind === "door" ? isOperableDoor(name) : isFenceGate(name);
}

function resolveTarget(bot: Bot, position: Position): Target {
  const block = bot.blockAt(position);
  if (!block) {
    throw new Error(
      `${position}の地形を、まだ受け取っていない。近くまで移動するか、少し待ってから、もう一度呼ぶこと。`,
    );
  }
  if (block.name === "iron_door") {
    throw new Error(`${position}のiron_doorは手では開閉できない。レッドストーン信号を使うか、ほかの出入口を使うこと。`);
  }
  if (isFenceGate(block.name)) {
    return {
      kind: "fence_gate",
      name: block.name,
      base: block.position,
      parts: [block],
      open: Boolean(block.getProperties().open),
    };
  }
  if (!isOperableDoor(block.name)) {
    throw new Error(
      `${position}には、開閉できる扉もフェンスゲートもない（今は${block.name}）。木の扉、銅の扉、フェンスゲートの座標を渡すこと。`,
    );
  }

  const isUpper = block.getProperties().half === "upper";
  const lowerPos = isUpper ? block.position.offset(0, -1, 0) : block.position;
  const upperPos = isUpper ? block.position : block.position.offset(0, 1, 0);
  const lower = isUpper ? bot.blockAt(lowerPos) : block;
  const upper = isUpper ? block : bot.blockAt(upperPos);

  const parts: Block[] = [];
  if (lower && isOperableDoor(lower.name) && lower.getProperties().half === "lower") parts.push(lower);
  if (upper && isOperableDoor(upper.name) && upper.getProperties().half === "upper") parts.push(upper);
  if (parts.length === 0) parts.push(block);

  const reference = parts[0];
  return {
    kind: "door",
    name: reference.name,
    base: lowerPos,
    parts,
    open: Boolean(reference.getProperties().open),
  };
}

async function serialize<T>(bot: Bot, key: string, task: () => Promise<T>): Promise<T> {
  let byDoor = queues.get(bot);
  if (!byDoor) {
    byDoor = new Map();
    queues.set(bot, byDoor);
  }
  const previous = byDoor.get(key);
  const current = Promise.withResolvers<void>();
  byDoor.set(key, current.promise);
  try {
    if (previous) await previous;
    return await task();
  } finally {
    if (byDoor.get(key) === current.promise) byDoor.delete(key);
    current.resolve();
  }
}

function operate(bot: Bot, position: Position, open?: boolean): Promise<UseDoorResult> {
  assertBotReady(bot);
  const target = resolveTarget(bot, position);
  const desired = open ?? !target.open;

  if (open !== undefined && target.open === open) {
    return Promise.resolve({
      block: target.name,
      x: target.base.x,
      y: target.base.y,
      z: target.base.z,
      open: target.open,
    });
  }

  const hit = requireVisibleHit(bot, target);
  // mineflayerは向いている方向を基準に歩くので、歩いている途中に向きを変えると、進む方向が変わる。
  const walking = WALK_CONTROLS.some((control) => bot.getControlState(control));
  if (!walking) void bot.lookAt(hit.point, true);

  return sendAndWait(bot, target, hit, desired);
}

function requireVisibleHit(bot: Bot, target: Target): VisibleHit {
  const result = findVisibleHit(bot, target.parts, REACH);
  if (result.status === "far") {
    const distance = result.distance.toFixed(1);
    throw new Error(
      `${target.base}の${target.name}は遠くて届かない（目から${distance}ブロック）。目から${REACH}ブロック以内に近づいてから、もう一度呼ぶこと。`,
    );
  }
  if (result.status === "hidden") {
    throw new Error(
      `${target.base}の${target.name}は、ほかのブロックに隠れていて操作できない。見える場所へ移動してから、もう一度呼ぶこと。`,
    );
  }
  return result;
}

function sendAndWait(bot: Bot, target: Target, hit: VisibleHit, desired: boolean): Promise<UseDoorResult> {
  const client = bot._client;
  const label = `${target.base}の${target.name}`;
  const watched = target.parts.map((part) => part.position);
  const blockUpdateEvents = watched.map((pos) => `blockUpdate:${pos}` as "blockUpdate:(x, y, z)");
  const sequence = (bot as Bot & { _nextSequence(): number })._nextSequence();

  return new Promise<UseDoorResult>((resolve, reject) => {
    let settled = false;

    const cleanUp = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const event of blockUpdateEvents) bot.removeListener(event, onBlockUpdate);
      bot.removeListener("health", onHealth);
      bot.removeListener("end", onEnd);
      client.removeListener("acknowledge_player_digging", onAcknowledge);
    };
    const succeed = (blockName: string) => {
      if (settled) return;
      cleanUp();
      resolve({
        block: blockName,
        x: target.base.x,
        y: target.base.y,
        z: target.base.z,
        open: desired,
      });
    };
    const fail = (message: string) => {
      if (settled) return;
      cleanUp();
      reject(new Error(message));
    };

    const currentBlocks = () => watched.map((pos) => bot.blockAt(pos));
    const isDesired = () => {
      const blocks = currentBlocks();
      if (blocks.some((block) => !block || !isSameKind(target.kind, block.name))) return undefined;
      if (blocks.every((block) => Boolean(block?.getProperties().open) === desired)) {
        return blocks[0]?.name ?? target.name;
      }
      return undefined;
    };

    const onBlockUpdate = (_before: Block | null, after: Block | null) => {
      if (!after) {
        fail(
          `別のディメンションへ移ったか地形が読み込まれなくなったため、${label}の操作をやめた。現在地を確認すること。`,
        );
        return;
      }
      if (!isSameKind(target.kind, after.name)) {
        fail(`${label}が、途中で${after.name}に変わったため、操作をやめた。周囲のブロックを確認すること。`);
        return;
      }
      const confirmedName = isDesired();
      if (confirmedName) succeed(confirmedName);
    };

    const onAcknowledge = ({ sequenceId }: { sequenceId: number }) => {
      if (sequenceId < sequence) return;
      const confirmedName = isDesired();
      if (confirmedName) {
        succeed(confirmedName);
        return;
      }
      const current = bot.blockAt(target.base);
      if (!current) {
        fail(`${label}の地形が読み込まれなくなったため、操作の結果を確認できなかった。現在地を確認すること。`);
        return;
      }
      if (!isSameKind(target.kind, current.name)) {
        fail(`${label}が、途中で${current.name}に変わったため、操作をやめた。周囲のブロックを確認すること。`);
        return;
      }
      const nowOpen = Boolean(current.getProperties().open);
      const action = desired ? "開け" : "閉め";
      const state = nowOpen ? "開いた" : "閉じた";
      fail(
        `${label}を${action}ようとしたが、${state}ままだった。スペクテイターモード、ワールドの境界の外、保護された場所、または直前にほかのプレイヤーが操作したことが考えられる。状況を確認してから、必要ならもう一度呼ぶこと。`,
      );
    };

    // deathイベントは、ディメンションを移動した直後の死亡では出ない。
    const onHealth = () => {
      if (bot.health <= 0) {
        fail(`ボットが死亡したため、${label}の操作をやめた。復活を待ってから、もう一度呼ぶこと。`);
      }
    };
    const onEnd = () => {
      fail(`サーバーから切断されたため、${label}の操作をやめた。もう一度joinしてから呼ぶこと。`);
    };

    const timer = setTimeout(() => {
      fail(
        `${label}を操作してから5秒たっても結果が届かず、開閉したか分からない。openにtrueかfalseを指定して呼び直せば、逆の状態にならない。`,
      );
    }, TIMEOUT_MS);

    for (const event of blockUpdateEvents) bot.on(event, onBlockUpdate);
    bot.on("health", onHealth);
    bot.on("end", onEnd);
    client.on("acknowledge_player_digging", onAcknowledge);

    try {
      client.write("block_place", {
        location: hit.block.position,
        direction: hit.face,
        hand: 0,
        cursorX: hit.point.x - hit.block.position.x,
        cursorY: hit.point.y - hit.block.position.y,
        cursorZ: hit.point.z - hit.block.position.z,
        insideBlock: false,
        sequence,
        worldBorderHit: false,
      });
      bot.swingArm("right");
    } catch (error) {
      cleanUp();
      reject(error);
    }
  });
}
