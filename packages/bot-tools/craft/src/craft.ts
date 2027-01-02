import type { Bot } from "mineflayer";
import {
  findRecipes,
  formatRecipeMismatchError,
  matchRecipe,
  type ParsedRecipe,
  requiredMaterials,
} from "./recipes.ts";
import { countInventory, countItem, hasSpaceForCrafts, returnsContainer } from "./space.ts";

export type CraftResult = {
  /** 作ったアイテムの名前。`minecraft:`を除いたもの。例: "stick" */
  item: string;
  /** 実際に作った個数。頼んだ個数より多いことがある */
  count: number;
};

type Block = NonNullable<ReturnType<Bot["blockAt"]>>;
type Position = Bot["entity"]["position"];
type InternalBot = Bot & {
  _syncWindow(window: Bot["inventory"]): Promise<void>;
};

/** 一度の呼び出しで作れる最大の回数。 */
const MAX_CRAFTS = 64;
/** 目から作業台に手が届く最大距離。 */
const REACH = 4.5;
/** サーバーとの同期完了を待つ最長の時間。mineflayerのonceの既定値と同じ。 */
const SYNC_TIMEOUT_MS = 20_000;

/** 同じボットへの同時呼び出しを順番に処理するための待ち行列。 */
const queues = new WeakMap<Bot, Promise<void>>();

/** 持ち物にある材料から、指定されたアイテムをボットに作らせる。 */
export function craft(bot: Bot, item: string, count: number, ingredients: string[]): Promise<CraftResult> {
  return serialize(bot, () => operate(bot, item, count, ingredients));
}

async function serialize<T>(bot: Bot, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(bot);
  const current = Promise.withResolvers<void>();
  queues.set(bot, current.promise);
  try {
    await previous;
    return await task();
  } finally {
    if (queues.get(bot) === current.promise) queues.delete(bot);
    current.resolve();
  }
}

function isDisconnected(bot: Bot): boolean {
  return bot._client.ended || Boolean(bot._client.socket?.destroyed);
}

function assertBotReady(bot: Bot): void {
  if (isDisconnected(bot)) {
    throw new Error("ボットはサーバーから切断されているため、クラフトできない。もう一度joinしてから呼び直すこと。");
  }
  // bot.isAliveは、ディメンションを移動しただけでもfalseになる。
  if (bot.health <= 0) {
    throw new Error("ボットは死亡しているため、クラフトできない。復活を待ってから呼び直すこと。");
  }
}

async function operate(bot: Bot, item: string, count: number, ingredients: string[]): Promise<CraftResult> {
  assertBotReady(bot);

  if (!Number.isInteger(count) || count < 1) {
    throw new Error(`countは1以上の整数で渡すこと。渡された値: ${count}`);
  }

  if (!Object.hasOwn(bot.registry.itemsByName, item)) {
    throw new Error(
      `「${item}」という名前のアイテムは存在しない。minecraft:を除いた正しいアイテム名を確認して呼び直すこと。`,
    );
  }
  const itemData = bot.registry.itemsByName[item];

  const recipes = findRecipes(bot, itemData.id);
  if (recipes.length === 0) {
    throw new Error(`「${item}」の作り方のデータがないため、クラフトできない。`);
  }

  const inventoryCounts = countInventory(bot);
  const matched = matchRecipe(recipes, ingredients);
  if (!matched) {
    throw new Error(formatRecipeMismatchError(item, ingredients, recipes, inventoryCounts));
  }

  const times = Math.ceil(count / matched.recipe.result.count);
  if (times > MAX_CRAFTS) {
    const maxCount = MAX_CRAFTS * matched.recipe.result.count;
    throw new Error(
      `一度に作れるのは${MAX_CRAFTS}回までである。${item}は一度に最大${maxCount}個まで頼めるので、${maxCount}以下にして呼び直すこと。`,
    );
  }

  const needed = requiredMaterials(matched, item, times);
  const missing: string[] = [];
  for (const [name, required] of needed) {
    const have = inventoryCounts.get(name) ?? 0;
    if (have < required) missing.push(`${name}（必要: ${required}、所持: ${have}）`);
  }
  if (missing.length > 0) {
    throw new Error(
      `材料が足りないため、${item}を${count}個作れない: ${missing.join("、")}。メインとホットバーに必要な材料をそろえてから呼び直すこと。`,
    );
  }

  let table: Block | undefined;
  if (matched.recipe.requiresTable) {
    if (bot.getControlState("sneak")) {
      throw new Error(`しゃがんでいると作業台を使えないため、${item}を作れない。しゃがむのをやめてから呼び直すこと。`);
    }
    table = findNearestTable(bot);
    if (!table) {
      throw new Error(
        `${item}を作るには作業台が必要だが、目から${REACH}ブロック以内に作業台がない。作業台に近づくか、作業台を置いてから呼び直すこと。`,
      );
    }
  }

  if (!hasSpaceForCrafts(bot, item, matched, times)) {
    const target = returnsContainer(matched) ? "完成品や材料から戻る容器" : "完成品";
    throw new Error(
      `持ち物に空きが足りないため、${item}を${count}個作れない。${target}を入れる空きを確保してから呼び直すこと。`,
    );
  }

  return executeCrafts(bot, item, matched, times, table);
}

async function executeCrafts(
  bot: Bot,
  item: string,
  entry: ParsedRecipe,
  times: number,
  initialTable: Block | undefined,
): Promise<CraftResult> {
  const selfIngredient = entry.ingredients.has(item);
  const initialResultCount = countItem(bot, item);
  let crafted = 0;
  let table = initialTable;

  // 自動復活が有効だと、bot.craftが失敗を返すころにはbot.healthが戻っているため、イベントで記録する。
  let died = false;
  let disconnected = false;
  const onHealth = () => {
    if (bot.health <= 0) died = true;
  };
  const onDeath = () => {
    died = true;
  };
  const onEnd = () => {
    disconnected = true;
  };

  bot.on("health", onHealth);
  bot.on("death", onDeath);
  bot.on("end", onEnd);

  try {
    for (let round = 0; round < times; round++) {
      if (round > 0) {
        if (disconnected || isDisconnected(bot)) {
          throw new Error("クラフトの途中で切断された");
        }
        if (died || bot.health <= 0) {
          throw new Error("クラフトの途中で死亡した");
        }
        if (entry.recipe.requiresTable) {
          if (bot.getControlState("sneak")) {
            throw new Error("クラフトの途中でしゃがんだ");
          }
          if (!table || !isReachableTable(bot, table.position)) {
            table = findNearestTable(bot);
            if (!table) throw new Error("クラフトの途中で作業台が使えなくなった");
          }
        }
      }

      // bot.craftに複数回をまとめて渡すと3×3で不足やタイムアウトが起きるため、1回ずつ呼ぶ。
      await bot.craft(entry.recipe, 1, table);

      if (disconnected || isDisconnected(bot)) {
        throw new Error("クラフトの途中で切断された");
      }
      if (died || bot.health <= 0) {
        throw new Error("クラフトの途中で死亡した");
      }

      await closeAndSyncInventory(bot);
      crafted += entry.recipe.result.count;
    }
    return { item, count: crafted };
  } catch {
    await closeOpenWindow(bot, disconnected);

    let synced = false;
    if (!disconnected && !isDisconnected(bot) && !died && bot.health > 0) {
      try {
        await closeAndSyncInventory(bot);
        synced = true;
      } catch {
        // 同期中に死亡・切断した場合は、下の判定で適切なエラーを返す。
      }
    }

    const confirmed = synced && !selfIngredient ? Math.max(0, countItem(bot, item) - initialResultCount) : crafted;

    if (disconnected || isDisconnected(bot)) {
      throw new Error(
        `${item}のクラフト中にサーバーから切断された（すでにできたことを確認できた個数: ${confirmed}個）。もう一度joinしてから呼び直すこと。`,
      );
    }
    if (died || bot.health <= 0) {
      throw new Error(
        `${item}のクラフト中にボットが死亡した（すでにできたことを確認できた個数: ${confirmed}個）。復活を待ってから呼び直すこと。`,
      );
    }
    const hint = entry.recipe.requiresTable ? "作業台がなくなったか離れた可能性がある。" : "";
    throw new Error(
      `${item}のクラフト中に失敗した（すでにできた個数: ${confirmed}個）。${hint}状況と持ち物を確認してから呼び直すこと。`,
    );
  } finally {
    bot.removeListener("health", onHealth);
    bot.removeListener("death", onDeath);
    bot.removeListener("end", onEnd);
  }
}

async function closeOpenWindow(bot: Bot, disconnected: boolean): Promise<void> {
  if (!bot.currentWindow) return;
  if (disconnected || isDisconnected(bot)) {
    bot.currentWindow = null;
    return;
  }
  try {
    await bot.closeWindow(bot.currentWindow);
  } catch {
    bot.currentWindow = null;
  }
}

/**
 * 2×2のクラフト欄や戻る容器をサーバー側で持ち物へ確定させ、ボット側の持ち物をサーバーと一致させる。
 * 最後のクリックでstateIdがずれて余分なwindow_itemsが返った場合も、統計応答まで待つことで
 * 遅延したwindow_itemsが次の回のクラフトに混ざるのを防ぐ。
 */
async function closeAndSyncInventory(bot: Bot): Promise<void> {
  if (bot.currentWindow) {
    await bot.closeWindow(bot.currentWindow);
  }
  await bot.closeWindow(bot.inventory);
  const sync = (bot as InternalBot)._syncWindow(bot.inventory);
  const barrier = waitForStatistics(bot);
  const [syncResult, barrierResult] = await Promise.allSettled([sync, barrier]);
  if (syncResult.status === "rejected") throw syncResult.reason;
  if (barrierResult.status === "rejected") throw barrierResult.reason;
}

/** 統計要求を送って返事を待つことで、直前までに送った操作の応答をすべて受け取り終えたことを確かめる。 */
function waitForStatistics(bot: Bot): Promise<void> {
  const client = bot._client;
  return new Promise<void>((resolve, reject) => {
    let settled = false;

    const cleanUp = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.removeListener("statistics", onStatistics);
      bot.removeListener("health", onHealth);
      bot.removeListener("death", onDeath);
      bot.removeListener("end", onEnd);
    };

    const onStatistics = () => {
      cleanUp();
      resolve();
    };
    const onHealth = () => {
      if (bot.health <= 0) {
        cleanUp();
        reject(new Error("同期の確認中にボットが死亡した"));
      }
    };
    const onDeath = () => {
      cleanUp();
      reject(new Error("同期の確認中にボットが死亡した"));
    };
    const onEnd = () => {
      cleanUp();
      reject(new Error("同期の確認中にサーバーから切断された"));
    };

    const timer = setTimeout(() => {
      cleanUp();
      reject(new Error("サーバーとの同期確認が時間内に終わらなかった"));
    }, SYNC_TIMEOUT_MS);

    client.on("statistics", onStatistics);
    bot.on("health", onHealth);
    bot.on("death", onDeath);
    bot.on("end", onEnd);

    try {
      client.write("client_command", { actionId: 1 });
    } catch (error) {
      cleanUp();
      reject(error);
    }
  });
}

function eyePosition(bot: Bot): Position {
  // eyeHeightは、mineflayerが実行時に持つが、型定義にない。
  const { position, eyeHeight } = bot.entity as Bot["entity"] & { eyeHeight: number };
  return position.offset(0, eyeHeight, 0);
}

function distanceToBlock(eye: Position, bx: number, by: number, bz: number): number {
  const dx = Math.max(bx - eye.x, 0, eye.x - (bx + 1));
  const dy = Math.max(by - eye.y, 0, eye.y - (by + 1));
  const dz = Math.max(bz - eye.z, 0, eye.z - (bz + 1));
  return Math.hypot(dx, dy, dz);
}

function isReachableTable(bot: Bot, pos: Position): boolean {
  const eye = eyePosition(bot);
  if (distanceToBlock(eye, pos.x, pos.y, pos.z) > REACH) return false;
  return bot.blockAt(pos)?.name === "crafting_table";
}

function findNearestTable(bot: Bot): Block | undefined {
  const eye = eyePosition(bot);
  const minX = Math.floor(eye.x - REACH) - 1;
  const maxX = Math.floor(eye.x + REACH);
  const minY = Math.floor(eye.y - REACH) - 1;
  const maxY = Math.floor(eye.y + REACH);
  const minZ = Math.floor(eye.z - REACH) - 1;
  const maxZ = Math.floor(eye.z + REACH);

  let nearest: Block | undefined;
  let nearestDistance = Number.POSITIVE_INFINITY;

  for (let by = minY; by <= maxY; by++) {
    for (let bz = minZ; bz <= maxZ; bz++) {
      for (let bx = minX; bx <= maxX; bx++) {
        const dist = distanceToBlock(eye, bx, by, bz);
        if (dist > REACH || dist >= nearestDistance) continue;
        const block = bot.blockAt(eye.clone().set(bx, by, bz));
        if (block?.name === "crafting_table") {
          nearest = block;
          nearestDistance = dist;
        }
      }
    }
  }
  return nearest;
}
