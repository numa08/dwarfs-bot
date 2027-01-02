import type { Bot } from "mineflayer";

export type HeldItem = {
  /** 手に持っているアイテムの名前。`minecraft:`を除いたもの。例: "iron_pickaxe" */
  item: string;
  /** 手に持っているスロットの個数。ほかのスロットにある同じアイテムは含めない */
  count: number;
  /** 壊れるまでの残りの耐久値。耐久値のないアイテムはnull */
  remainingDurability: number | null;
};

const MIN_INDEX = 9;
const HOTBAR_START = 36;
const MAX_INDEX = 44;
/** サーバーが持ち替えを処理したことを確かめるまでの最長の待ち時間。 */
const CONFIRM_TIMEOUT_MS = 5_000;

/** 前のholdItemが終わる前に次が呼ばれたら、呼ばれた順に処理するための待ち行列。 */
const queues = new WeakMap<Bot, Promise<void>>();

/** インベントリのインデックスで指定されたアイテムを、ボットの右手に持たせる。 */
export async function holdItem(bot: Bot, index: number): Promise<HeldItem> {
  if (!Number.isInteger(index) || index < MIN_INDEX || index > MAX_INDEX) {
    throw new Error(
      `指定されたインデックス（${index}）は範囲外です。get_inventoryが返す${MIN_INDEX}〜${MAX_INDEX}の整数を指定してください。`,
    );
  }
  assertBotReady(bot);
  return serialize(bot, () => operate(bot, index));
}

function assertBotReady(bot: Bot): void {
  if (isDisconnected(bot)) {
    throw new Error(
      "ボットはサーバーから切断されているため、アイテムを持てません。もう一度joinしてから呼んでください。",
    );
  }
  // bot.isAliveは、ディメンションを移動しただけでもfalseになる。
  if (bot.health <= 0) {
    throw new Error("ボットは死亡しているため、アイテムを持てません。復活を待ってから呼んでください。");
  }
}

function isDisconnected(bot: Bot): boolean {
  return bot._client.ended || Boolean(bot._client.socket?.destroyed);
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

async function operate(bot: Bot, index: number): Promise<HeldItem> {
  assertBotReady(bot);

  const target = bot.inventory.slots[index];
  if (!target) {
    throw new Error(
      `インデックス${index}のスロットは空です。get_inventoryで持ち物を確認し、アイテムがあるインデックスを指定してください。`,
    );
  }

  const hotbarSlot = bot.quickBarSlot ?? 0;
  const currentIndex = HOTBAR_START + hotbarSlot;

  try {
    if (index >= HOTBAR_START) {
      if (index !== currentIndex) bot.setQuickBarSlot(index - HOTBAR_START);
    } else {
      // bot.equipは同じ名前のアイテムをホットバーのスタックと混ぜるため、数字キー入れ替えと同じ操作を使う。
      await bot.clickWindow(index, hotbarSlot, 2);
    }
  } catch (error) {
    if (isDisconnected(bot)) {
      throw new Error("持ち替えの送信中にサーバーから切断されました。もう一度joinしてから呼んでください。");
    }
    throw error;
  }

  await waitForServerSync(bot);
  assertBotReady(bot);

  const held = bot.heldItem;
  if (!held || held.name !== target.name) {
    const actual = held ? held.name : "何も持っていない状態";
    throw new Error(
      `インデックス${index}の${target.name}を持とうとしましたが、確認した時点で手に持っているのは${actual}でした。get_inventoryで持ち物を確認してから、もう一度呼んでください。`,
    );
  }

  return {
    item: held.name,
    count: held.count,
    remainingDurability:
      typeof held.maxDurability === "number" ? held.maxDurability - (held.durabilityUsed ?? 0) : null,
  };
}

/** 統計要求を送って返事を待つことで、直前までに送った持ち替えをサーバーが処理し終えたことを確かめる。 */
function waitForServerSync(bot: Bot): Promise<void> {
  const client = bot._client;
  assertBotReady(bot);

  return new Promise<void>((resolve, reject) => {
    let settled = false;

    const cleanUp = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.removeListener("statistics", onStatistics);
      bot.removeListener("health", onHealth);
      bot.removeListener("end", onEnd);
    };

    const onStatistics = () => {
      cleanUp();
      resolve();
    };
    // deathイベントは、ディメンションを移動した直後の死亡では出ない。
    const onHealth = () => {
      if (bot.health <= 0) {
        cleanUp();
        reject(new Error("持ち替えの確認中にボットが死亡しました。復活を待ってからもう一度呼んでください。"));
      }
    };
    const onEnd = () => {
      cleanUp();
      reject(new Error("持ち替えの確認中にサーバーから切断されました。もう一度joinしてから呼んでください。"));
    };

    const timer = setTimeout(() => {
      cleanUp();
      reject(
        new Error(
          "持ち替えを送ってから5秒たってもサーバーの応答を確認できませんでした。get_inventoryで持ち物を確認してから、もう一度呼んでください。",
        ),
      );
    }, CONFIRM_TIMEOUT_MS);

    client.on("statistics", onStatistics);
    bot.on("health", onHealth);
    bot.on("end", onEnd);

    try {
      client.write("client_command", { actionId: 1 });
    } catch {
      cleanUp();
      if (isDisconnected(bot)) {
        reject(new Error("持ち替えの確認中にサーバーから切断されました。もう一度joinしてから呼んでください。"));
        return;
      }
      reject(new Error("サーバーへの確認要求を送れませんでした。ボットの状態を確認してから、もう一度呼んでください。"));
    }
  });
}
