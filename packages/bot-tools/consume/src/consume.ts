import type { Bot } from "mineflayer";

/** サーバーから食べ終わりの通知を待つ最長の時間。 */
const CONSUME_TIMEOUT_MS = 2_500;
/** Minecraftのentity_statusで、アイテムの消費完了を表す番号。 */
const CONSUME_FINISHED_STATUS = 9;
const HOTBAR_SIZE = 9;

/** 同じボットで重ねて呼ばれたときに、あとの呼び出しを拒むための記録。 */
const consuming = new WeakSet<Bot>();

/** ボットが右手に持っているものを1つ食べる、または飲む。 */
export async function consume(bot: Bot): Promise<void> {
  if (isDisconnected(bot)) {
    throw new Error(
      "ボットはサーバーから切断されているため、食べたり飲んだりできません。もう一度joinしてから呼んでください。",
    );
  }
  // bot.isAliveは、ディメンションを移動しただけでもfalseになる。
  if (bot.health <= 0) {
    throw new Error("ボットは死亡しているため、食べたり飲んだりできません。復活を待ってから、もう一度呼んでください。");
  }
  if (consuming.has(bot)) {
    const heldName = bot.heldItem?.name;
    const message = heldName
      ? `前のものを食べているか飲んでいる途中のため、${heldName}を続けて使うことはできません。前の動作が終わるまで待ってから、もう一度呼んでください。`
      : "前のものを食べているか飲んでいる途中のため、続けて実行できません。前の動作が終わるまで待ってから、もう一度呼んでください。";
    throw new Error(message);
  }
  const heldItem = bot.heldItem;
  if (!heldItem) {
    throw new Error("右手に何も持っていません。hold_itemで食べ物や飲み物を手に持ってから、もう一度呼んでください。");
  }

  await runConsume(bot, heldItem.name);
}

function isDisconnected(bot: Bot): boolean {
  return bot._client.ended || Boolean(bot._client.socket?.destroyed);
}

function cancelBySlotSwitch(bot: Bot): void {
  const currentSlot = bot.quickBarSlot;
  if (typeof currentSlot !== "number" || currentSlot < 0 || currentSlot >= HOTBAR_SIZE) {
    throw new Error("選んでいるホットバーのスロットが分かりません。");
  }
  // bot.deactivateItemを使うと弓の矢が飛ぶため、スロットを切り替えてすぐ戻すことで中断する。
  bot.setQuickBarSlot((currentSlot + 1) % HOTBAR_SIZE);
  bot.setQuickBarSlot(currentSlot);
}

function runConsume(bot: Bot, itemName: string): Promise<void> {
  const client = bot._client;
  consuming.add(bot);

  return new Promise<void>((resolve, reject) => {
    let settled = false;

    const cleanUp = (): boolean => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      client.removeListener("entity_status", onEntityStatus);
      bot.removeListener("health", onHealth);
      bot.removeListener("end", onEnd);
      consuming.delete(bot);
      return true;
    };

    const failDisconnected = () => {
      if (cleanUp()) {
        reject(
          new Error("食べているか飲んでいる途中でサーバーから切断されました。もう一度joinしてから呼んでください。"),
        );
      }
    };

    const failDead = () => {
      if (cleanUp()) {
        reject(
          new Error("食べているか飲んでいる途中でボットが死亡しました。復活を待ってから、もう一度呼んでください。"),
        );
      }
    };

    const onEntityStatus = (packet: { entityId?: number; entityStatus?: number }) => {
      if (bot.entity && packet.entityId === bot.entity.id && packet.entityStatus === CONSUME_FINISHED_STATUS) {
        if (cleanUp()) resolve();
      }
    };

    // deathイベントは、ディメンションを移動した直後の死亡では出ない。
    const onHealth = () => {
      if (bot.health <= 0) failDead();
    };

    const onEnd = () => {
      failDisconnected();
    };

    const onTimeout = () => {
      if (!cleanUp()) return;
      if (isDisconnected(bot)) {
        reject(
          new Error("食べているか飲んでいる途中でサーバーから切断されました。もう一度joinしてから呼んでください。"),
        );
        return;
      }
      try {
        cancelBySlotSwitch(bot);
      } catch (error) {
        if (isDisconnected(bot)) {
          reject(
            new Error("食べているか飲んでいる途中でサーバーから切断されました。もう一度joinしてから呼んでください。"),
          );
          return;
        }
        const reason = error instanceof Error ? error.message : String(error);
        reject(new Error(`食べるのをやめさせられませんでした: ${reason}`, { cause: error }));
        return;
      }
      reject(
        new Error(
          `${itemName}の食べ終わり・飲み終わりを2.5秒以内に確かめられなかったため、中断しました。食べも飲みもしないものを持っている、途中で持ち替えた、サーバーが遅い、のいずれかが考えられます。get_stateやget_inventoryで状態を確認してから、必要ならもう一度呼んでください。`,
        ),
      );
    };

    const timer = setTimeout(onTimeout, CONSUME_TIMEOUT_MS);
    client.on("entity_status", onEntityStatus);
    bot.on("health", onHealth);
    bot.on("end", onEnd);

    // bot.consumeの満腹判定と使用開始を使う。持ち物変化などで先に解決しても、entity_statusの9番を待つ。
    void bot.consume().catch((error: unknown) => {
      if (settled) return;
      if (error instanceof Error && error.message === "Food is full") {
        if (cleanUp()) {
          reject(
            new Error(
              `満腹のため、${itemName}を食べたり飲んだりできません。空腹度が減ってから呼ぶか、満腹でも使えるポーション・牛乳・金のリンゴなどを使ってください。`,
            ),
          );
        }
        return;
      }
      if (isDisconnected(bot)) {
        failDisconnected();
        return;
      }
      if (bot.health <= 0) {
        failDead();
        return;
      }
      if (cleanUp()) reject(error);
    });
  });
}
