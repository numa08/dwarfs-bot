import type { Bot } from "mineflayer";
import { type Block, distanceToCell, findVisiblePoint, type Position } from "./sight.ts";
import { digMilliseconds, dropsItems } from "./speed.ts";

export type DigResult = {
  /** 掘っているブロックの名前。`minecraft:`を除いたもの。例: "stone" */
  block: string;
  /** 掘り終わったか。サーバーが、そのブロックがなくなったと知らせたときだけtrue */
  done: boolean;
  /** 掘り終わるまでの残りの秒数。小数第1位まで。掘り終わっていれば0 */
  remainingSeconds: number;
  /** 今の道具で掘ると、素材が落ちる見込みか。ガラスのように、もともと落ちないブロックはfalse */
  drops: boolean;
};

/** 1回の呼び出しで待つ最長の時間。 */
const WAIT_MS = 5_000;
/** 掘り始められる距離。人間のプレイヤーが届く距離。 */
const REACH = 4.5;
/** 掘り続けられる距離。サーバーが掘る操作を受け付ける限界。 */
const MAX_DISTANCE = 5.5;
/** 掘り終わりの操作への返事のあと、サーバーの処理の遅れを見込んで、壊れるのを待つ時間。 */
const BREAK_DELAY_MS = 3_000;
const TICK_MS = 50;
const SWING_TICKS = 6;

/** block_digのstatus。 */
const START = 0;
const CANCEL = 1;
const FINISH = 2;

const AIR = new Set(["air", "cave_air", "void_air"]);
const LIQUID = new Set(["water", "lava", "bubble_column"]);

type Digging = {
  position: Position;
  /** 掘り終わると解決し、掘れなくなると拒否される。 */
  ended: Promise<DigResult>;
  progress(): DigResult;
  cancel(reason: string): void;
};

const diggings = new WeakMap<Bot, Digging>();

/** 指定した座標のブロックを掘り、掘り終わるか、5秒たつまで待つ。5秒で終わらなければ、戻ったあとも掘り続ける。 */
export async function dig(bot: Bot, x: number, y: number, z: number): Promise<DigResult> {
  if (![x, y, z].every(Number.isInteger)) {
    throw new Error(`座標が整数でない: (${x}, ${y}, ${z})。x、y、zを整数にして、もう一度呼ぶこと。`);
  }
  if (bot._client.ended) {
    throw new Error("ボットはサーバーから切断されているため、掘れない。もう一度joinしてから呼ぶこと。");
  }
  // bot.isAliveは、ディメンションを移動しただけでもfalseになる。
  if (bot.health <= 0) {
    throw new Error("ボットは死亡しているため、掘れない。復活を待ってから呼ぶこと。");
  }

  const position = bot.entity.position.clone().set(x, y, z);
  const current = diggings.get(bot);
  if (current?.position.equals(position)) return wait(current);

  const block = diggableBlock(bot, position);
  const point = visiblePoint(bot, block);
  current?.cancel(`別のブロック${position}を掘り始めたため、${current.position}を掘るのをやめた。進み具合は失われた。`);
  // mineflayerは向いている方向を基準に歩くので、歩いている途中に向きを変えると、進む方向が変わる。
  const walking = (["forward", "back", "left", "right"] as const).some((control) => bot.getControlState(control));
  if (!walking) void bot.lookAt(point, true);
  return wait(start(bot, block));
}

function diggableBlock(bot: Bot, position: Position): Block {
  const block = bot.blockAt(position);
  if (!block) {
    throw new Error(
      `${position}の地形を、まだ受け取っていない。近くまで移動するか、少し待ってから、もう一度呼ぶこと。`,
    );
  }
  if (AIR.has(block.name) || LIQUID.has(block.name) || block.hardness < 0) {
    throw new Error(
      `${position}には、掘れるブロックがない（今は${block.name}）。すでに掘り終わったか、座標が違うか、壊せないブロックである。ほかのブロックの座標を渡すこと。`,
    );
  }
  return block;
}

function visiblePoint(bot: Bot, block: Block): Position {
  const point = findVisiblePoint(bot, block, REACH);
  if (point === "far") {
    const distance = distanceToCell(bot, block.position).toFixed(1);
    throw new Error(
      `${block.position}の${block.name}は遠くて届かない（目から${distance}ブロック）。目から${REACH}ブロック以内に近づいてから、もう一度呼ぶこと。`,
    );
  }
  if (point === "hidden") {
    throw new Error(
      `${block.position}の${block.name}は、ほかのブロックに隠れていて掘れない。見える場所へ移動するか、手前のブロックを先に掘ること。`,
    );
  }
  return point;
}

async function wait({ ended, progress }: Digging): Promise<DigResult> {
  const timeout = Promise.withResolvers<DigResult>();
  const timer = setTimeout(() => timeout.resolve(progress()), WAIT_MS);
  try {
    return await Promise.race([ended, timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

function start(bot: Bot, block: Block): Digging {
  const { position, name } = block;
  const target = `${position}の${name}`;
  const client = bot._client;
  const blockUpdate = `blockUpdate:${position}` as "blockUpdate:(x, y, z)";
  const ended = Promise.withResolvers<DigResult>();
  // だれも待っていない間に掘れなくなっても、処理されないエラーにしない。
  ended.promise.catch(() => {});

  const startedAt = performance.now();
  let ticks = 0;
  /** 掘り終わりの操作に付けた番号。 */
  let finishSequence: number | undefined;
  /** 掘り終わりの操作に、返事が届いた時刻。 */
  let acknowledgedAt: number | undefined;
  /** 掘り終わりの操作から返事までの間に、元のブロックのままだという通知が届いたか。 */
  let unchanged = false;

  // サーバーは、掘り始めてからの時間すべてを、その時点の道具や効果の速さで掘ったとみなす。
  const remaining = () => Math.max(0, digMilliseconds(bot, block) - (performance.now() - startedAt));
  const progress = (): DigResult => ({
    block: name,
    done: false,
    remainingSeconds: finishSequence === undefined ? Math.round(remaining() / 100) / 10 : 0,
    drops: dropsItems(bot, block),
  });

  const send = (status: number, sequence: number) =>
    client.write("block_dig", { status, location: position, face: 1, sequence });
  const nextSequence = () => (bot as Bot & { _nextSequence(): number })._nextSequence();

  const cleanUp = () => {
    clearInterval(timer);
    bot.removeListener(blockUpdate, onBlockUpdate);
    bot.removeListener("health", onHealth);
    bot.removeListener("end", onEnd);
    client.removeListener("acknowledge_player_digging", onAcknowledge);
    diggings.delete(bot);
  };
  const abandon = (reason: string) => {
    cleanUp();
    ended.reject(new Error(reason));
  };
  const cancel = (reason: string) => {
    send(CANCEL, 0);
    abandon(reason);
  };
  const reject = () =>
    cancel(
      `${target}を掘り終えたが、サーバーが認めなかったため、壊れていない。保護された場所、ワールドの境界の外、掘れないゲームモードなどが考えられる。ほかの場所のブロックを掘ること。`,
    );

  const onBlockUpdate = (_before: Block | null, after: Block | null) => {
    // mineflayerは、ディメンションを移ると、地形を捨ててnullを知らせる。
    if (!after) {
      abandon(`別のディメンションへ移ったため、${target}を掘るのをやめた。今いる場所のブロックを掘ること。`);
    } else if (AIR.has(after.name) || after.name === "water") {
      cleanUp();
      ended.resolve({ ...progress(), done: true, remainingSeconds: 0 });
    } else if (after.name !== name) {
      cancel(
        `${target}が、途中で${after.name}に変わったため、掘るのをやめた。${after.name}を壊してよければ、同じ座標でもう一度呼ぶこと。`,
      );
    } else if (finishSequence !== undefined && acknowledgedAt === undefined) {
      unchanged = true;
    }
  };
  const onAcknowledge = ({ sequenceId }: { sequenceId: number }) => {
    if (finishSequence === undefined || acknowledgedAt !== undefined || sequenceId < finishSequence) return;
    acknowledgedAt = performance.now();
    if (unchanged) reject();
  };
  // deathイベントは、ディメンションを移動した直後の死亡では出ない。
  const onHealth = () => {
    if (bot.health <= 0) {
      abandon(`ボットが死亡したため、${target}を掘るのをやめた。復活を待ち、近くへ戻ってから、もう一度呼ぶこと。`);
    }
  };
  const onEnd = () => abandon(`サーバーから切断されたため、${target}を掘るのをやめた。もう一度joinしてから呼ぶこと。`);
  const onTick = () => {
    if (finishSequence !== undefined) {
      if (acknowledgedAt !== undefined && performance.now() - acknowledgedAt >= BREAK_DELAY_MS) reject();
    } else if (distanceToCell(bot, position) > MAX_DISTANCE) {
      cancel(
        `${target}から離れて、目から${MAX_DISTANCE}ブロックを超えたため、掘るのをやめた。進み具合は失われた。目から${REACH}ブロック以内に近づいてから、もう一度呼ぶこと。`,
      );
    } else if (remaining() === 0) {
      finishSequence = nextSequence();
      send(FINISH, finishSequence);
    } else if (ticks++ % SWING_TICKS === 0) {
      bot.swingArm("right");
    }
  };

  const timer = setInterval(onTick, TICK_MS);
  bot.on(blockUpdate, onBlockUpdate);
  bot.on("health", onHealth);
  bot.on("end", onEnd);
  client.on("acknowledge_player_digging", onAcknowledge);
  send(START, nextSequence());

  const digging: Digging = { position, ended: ended.promise, progress, cancel };
  diggings.set(bot, digging);
  return digging;
}
