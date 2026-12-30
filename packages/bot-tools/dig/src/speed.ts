import type { Bot } from "mineflayer";
import { type Block, eyePosition } from "./sight.ts";

type Item = NonNullable<Bot["heldItem"]>;

/** 水そのものか、いつも水を含んでいるブロック。 */
const WATERY = new Set(["water", "bubble_column", "seagrass", "tall_seagrass", "kelp", "kelp_plant"]);

/** 今の道具、効果、姿勢のまま、最初から最後まで掘るのにかかるミリ秒。 */
export function digMilliseconds(bot: Bot, block: Block): number {
  // minecraft-dataの26.1では、鉱石や黒曜石などのmaterialが誤っていて、ツルハシの速さが計算に入らない。
  if (block.material === "incorrect_for_wooden_tool") block.material = "mineable/pickaxe";
  return block.digTime(
    bot.heldItem?.type ?? null,
    bot.game.gameMode === "creative",
    isEyeInWater(bot),
    !bot.entity.onGround,
    [...enchantments(bot, bot.heldItem), ...enchantments(bot, bot.inventory.slots[bot.getEquipmentDestSlot("head")])],
    bot.entity.effects,
  );
}

/** 今の道具で掘ると、素材が落ちる見込みか。 */
export function dropsItems(bot: Bot, block: Block): boolean {
  return (block.drops?.length ?? 0) > 0 && Boolean(block.canHarvest(bot.heldItem?.type ?? null));
}

/** Item.enchantsは、26.1では番号のままのデータを返し、digTimeに渡すと例外になるので、名前に直す。 */
function enchantments(bot: Bot, item: Item | null | undefined): { name: string; lvl: number }[] {
  type Component = { data?: { enchantments?: { id: number; level: number }[] } };
  const components = (item as { componentMap?: Map<string, Component> } | null | undefined)?.componentMap;
  const list = components?.get("enchantments")?.data?.enchantments ?? [];
  return list.map(({ id, level }) => ({ name: bot.registry.enchantments[id]?.name ?? "", lvl: level }));
}

function isEyeInWater(bot: Bot): boolean {
  const eye = eyePosition(bot);
  const block = bot.blockAt(eye, false);
  if (!block || !hasWater(block)) return false;
  const above = bot.blockAt(eye.offset(0, 1, 0), false);
  if (above && hasWater(above)) return true;
  // 水面は、水源と落ちる水では9分の8の高さで、流れて遠くなるほど低い。
  const level = block.name === "water" ? block.metadata : 0;
  const surface = (level < 8 ? 8 - level : 8) / 9;
  return eye.y - Math.floor(eye.y) < surface;
}

const hasWater = (block: Block) => WATERY.has(block.name) || block.isWaterlogged === true;
