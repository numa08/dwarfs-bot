import type { Bot } from "mineflayer";
import type { ParsedRecipe } from "./recipes.ts";

/** メイン（9〜35）とホットバー（36〜44）の範囲。左手（45）と防具（5〜8）は含めない。 */
const MAIN_START = 9;
const HOTBAR_START = 36;
const HOTBAR_END = 44;

/**
 * クラフト時に空の容器として持ち物に戻る材料の対応。
 * mineflayerのレシピデータ（delta）には戻る容器が含まれないため、ここで補う。
 */
const RETURNED_CONTAINERS: Record<string, string> = {
  milk_bucket: "bucket",
  water_bucket: "bucket",
  lava_bucket: "bucket",
  powder_snow_bucket: "bucket",
  honey_bottle: "glass_bottle",
  potion: "glass_bottle",
  dragon_breath: "glass_bottle",
};

type SlotItem = NonNullable<Bot["inventory"]["slots"][number]>;

type SimSlot = {
  name: string;
  count: number;
  stackSize: number;
  /** カスタム名やエンチャントなどの追加データがなく、新しく作られるアイテムを重ねられるか。 */
  plain: boolean;
};
/** メインとホットバーの36スロットを、番号の順に並べたもの。 */
type Slots = (SimSlot | null)[];

/** メインとホットバーの36スロットにあるアイテムを、名前ごとの合計個数で返す。 */
export function countInventory(bot: Bot): Map<string, number> {
  const counts = new Map<string, number>();
  for (let index = MAIN_START; index <= HOTBAR_END; index++) {
    const slot = bot.inventory.slots[index];
    if (!slot) continue;
    counts.set(slot.name, (counts.get(slot.name) ?? 0) + slot.count);
  }
  return counts;
}

/** メインとホットバーの36スロットにある、指定したアイテムの合計個数を返す。 */
export function countItem(bot: Bot, name: string): number {
  let total = 0;
  for (let index = MAIN_START; index <= HOTBAR_END; index++) {
    const slot = bot.inventory.slots[index];
    if (slot?.name === name) total += slot.count;
  }
  return total;
}

/** このレシピの材料から戻る容器があるか。 */
export function returnsContainer(entry: ParsedRecipe): boolean {
  for (const name of entry.ingredients.keys()) {
    if (Object.hasOwn(RETURNED_CONTAINERS, name)) return true;
  }
  return false;
}

/**
 * 1回ずつクラフトしたとき、完成品と戻る容器を1つも地面に落とさずに全回分を持ち物へ収められるかを確かめる。
 * bot.craftがスロットを操作する順番をなぞる。材料の余りが別のスロットへ移ると、次の回で空くスロットも変わるため。
 */
export function hasSpaceForCrafts(bot: Bot, item: string, entry: ParsedRecipe, times: number): boolean {
  const slots: Slots = [];
  for (let index = MAIN_START; index <= HOTBAR_END; index++) {
    const slot = bot.inventory.slots[index];
    slots.push(
      slot
        ? {
            name: slot.name,
            count: slot.count,
            stackSize: slot.stackSize,
            plain: isPlainItem(slot),
          }
        : null,
    );
  }

  const newStack = (name: string, count: number): SimSlot => ({
    name,
    count,
    stackSize: bot.registry.itemsByName[name]?.stackSize ?? 64,
    plain: true,
  });
  const placed = placementOrder(bot, entry);
  const containers = placed.filter((name) => Object.hasOwn(RETURNED_CONTAINERS, name));
  const returnOrder = serverInsertOrder(bot);

  for (let round = 0; round < times; round++) {
    if (!placeMaterials(slots, placed)) return false;
    if (!store(slots, newStack(item, entry.recipe.result.count))) return false;
    // 容器は、画面を閉じたときに、サーバーが1つずつ持ち物へ戻す。
    for (const name of containers) {
      if (!store(slots, newStack(RETURNED_CONTAINERS[name], 1), returnOrder)) return false;
    }
  }
  return true;
}

function isPlainItem(item: SlotItem): boolean {
  const detailed = item as SlotItem & { components?: unknown[]; removedComponents?: unknown[] };
  return (
    item.nbt == null && (detailed.components?.length ?? 0) === 0 && (detailed.removedComponents?.length ?? 0) === 0
  );
}

/** bot.craftがクラフト欄に1個ずつ置く順番に、材料の名前を並べる。 */
function placementOrder(bot: Bot, { recipe }: ParsedRecipe): string[] {
  return [...(recipe.inShape ?? []).flat(), ...(recipe.ingredients ?? [])]
    .filter(({ id }) => id !== -1)
    .map(({ id }) => bot.registry.items[id].name);
}

/** サーバーが容器を戻すときに、スロットを調べる順番。手に持つスロット、ホットバー、メインの順になる。 */
function serverInsertOrder(bot: Bot): number[] {
  const hotbar = HOTBAR_START - MAIN_START;
  const indexes = Array.from({ length: HOTBAR_END - MAIN_START + 1 }, (_, i) => i);
  return [hotbar + bot.quickBarSlot, ...indexes.slice(hotbar), ...indexes.slice(0, hotbar)];
}

/**
 * bot.craftと同じ順番で、材料をクラフト欄に置き、余りを持ち物に戻す。
 * 違う材料に持ち替えるときは、手にある余りと、次の材料のスロットの中身が入れ替わる。
 */
function placeMaterials(slots: Slots, placed: readonly string[]): boolean {
  let held: SimSlot | null = null;
  for (const name of placed) {
    if (held?.name !== name) {
      const source = slots.findIndex((slot) => slot?.name === name);
      if (source === -1) return false;
      const taken: SimSlot | null = slots[source];
      slots[source] = held;
      held = taken;
    }
    if (held && --held.count === 0) held = null;
  }
  return !held || store(slots, held);
}

/** 重ねられるスロット、空のスロットの順に入れる。orderは、スロットを調べる順番。全部入ればtrueを返す。 */
function store(slots: Slots, stack: SimSlot, order: readonly number[] = [...slots.keys()]): boolean {
  let remaining = stack.count;
  for (const index of order) {
    const slot = slots[index];
    if (!slot || slot.name !== stack.name || !slot.plain || !stack.plain) continue;
    const added = Math.min(slot.stackSize - slot.count, remaining);
    slot.count += added;
    remaining -= added;
  }
  if (remaining === 0) return true;
  const empty = order.find((index) => slots[index] === null);
  if (empty === undefined) return false;
  slots[empty] = { ...stack, count: remaining };
  return true;
}
