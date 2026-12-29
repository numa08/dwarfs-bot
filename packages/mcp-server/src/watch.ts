// ボットに起きた出来事を検出する。表示される文ではなく、サーバーが送る情報の種類で見分ける。
import { getState } from "@dwarfs-bot/bot-tools-get-state";
import type { Bot } from "./leases.ts";

export type GameEventType = "chat" | "death" | "respawn" | "advancement" | "left";

/** 型定義にない、mineflayerの内部の値。join.tsで、mineflayerとMinecraftの版を固定している。 */
type ChatTypes = { chatFormattingById: Record<number, { name: string } | undefined> };
type PlayerChat = { type: { chatType: number }; sender?: string; senderName: string; plainMessage: string };
type ChatMessage = Bot["tablist"]["header"];
type ChatMessageClass = { fromNotch(component: unknown): ChatMessage };

/** 出来事が起きるたびにemitを呼ぶ。返した関数を呼ぶか、ボットがいなくなると、検出をやめる。 */
export function watchBot(bot: Bot, emit: (type: GameEventType, data: object) => void): () => void {
  const client = bot._client;
  // mineflayerは、このクラスを公開していない。ボットが必ず持っている値から取り出す。
  const { fromNotch } = bot.tablist.header.constructor as unknown as ChatMessageClass;
  let deathMessage = "";
  /** 死亡を伝えたあと、まだ復活していない。 */
  let dead = false;

  const onPlayerChat = ({ type, sender, senderName, plainMessage }: PlayerChat) => {
    const { chatFormattingById } = bot.registry as unknown as ChatTypes;
    if (chatFormattingById[type.chatType]?.name !== "minecraft:chat" || sender === client.uuid) return;
    // 表示名には、チームの飾りが付くことがある。プレイヤーの一覧に出ない発言者だけ、表示名を使う。
    const player = Object.values(bot.players).find(({ uuid }) => uuid === sender);
    emit("chat", { player: player?.username ?? fromNotch(senderName).toString(), text: plainMessage });
  };
  // 死亡した本人にだけ、deathの前に届く。
  const onDeathMessage = ({ message }: { message: unknown }) => {
    deathMessage = fromNotch(message).toString();
  };
  const onDeath = () => {
    dead = true;
    const { position } = getState(bot);
    // 死因が空のときは、JSONにするときに省かれる。
    emit("death", { message: deathMessage || undefined, position, dimension: bot.game.dimension });
    deathMessage = "";
  };
  // ネザーなどに移動したときにも起きる。
  const onSpawn = () => {
    if (dead) emit("respawn", {});
    dead = false;
  };
  const onMessage = (message: ChatMessage, position: string) => {
    if (position !== "system" || !message.translate?.startsWith("chat.type.advancement.")) return;
    if (uuidOf(message.json.with?.[0]) === client.uuid) emit("advancement", { message: message.toString() });
  };
  const onEnd = () => {
    stop();
    emit("left", {});
  };

  client.on("playerChat", onPlayerChat as never);
  client.on("death_combat_event", onDeathMessage);
  bot.on("death", onDeath);
  bot.on("spawn", onSpawn);
  bot.on("message", onMessage);
  bot.on("end", onEnd);

  function stop(): void {
    client.off("playerChat", onPlayerChat);
    client.off("death_combat_event", onDeathMessage);
    bot.off("death", onDeath);
    bot.off("spawn", onSpawn);
    bot.off("message", onMessage);
    bot.off("end", onEnd);
  }
  return stop;
}

/** プレイヤーを表す部分から、UUIDを読む。UUIDは、4つの32ビット整数で届く。 */
function uuidOf(component: { hover_event?: { uuid?: unknown } } | undefined): string | undefined {
  const uuid = component?.hover_event?.uuid;
  if (!Array.isArray(uuid)) return undefined;
  const hex = uuid.map((part: number) => (part >>> 0).toString(16).padStart(8, "0")).join("");
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}
