import type { Bot } from "mineflayer";

export type Block = NonNullable<ReturnType<Bot["blockAt"]>>;
export type FaceVector = readonly [x: number, y: number, z: number];

const AIR = new Set(["air", "cave_air", "void_air"]);

/** ほかのブロックを置くと消えて置き換わるブロック。1層の雪は状態も見る必要があるため別に扱う。 */
const REPLACEABLE = new Set([
  ...AIR,
  "water",
  "lava",
  "bubble_column",
  "short_grass",
  "tall_grass",
  "fern",
  "large_fern",
  "dead_bush",
  "bush",
  "short_dry_grass",
  "tall_dry_grass",
  "seagrass",
  "tall_seagrass",
  "fire",
  "soul_fire",
  "vine",
  "glow_lichen",
  "leaf_litter",
  "crimson_roots",
  "warped_roots",
  "nether_sprouts",
  "hanging_roots",
  "light",
  "structure_void",
]);

/** 同じ名前のブロックがないが、置くとブロックになるアイテムと、置かれたときのブロック名。 */
const ITEM_TO_BLOCK: Readonly<Record<string, string>> = {
  redstone: "redstone_wire",
  string: "tripwire",
  wheat_seeds: "wheat",
  beetroot_seeds: "beetroots",
  pumpkin_seeds: "pumpkin_stem",
  melon_seeds: "melon_stem",
  torchflower_seeds: "torchflower_crop",
  pitcher_pod: "pitcher_crop",
  carrot: "carrots",
  potato: "potatoes",
  sweet_berries: "sweet_berry_bush",
  glow_berries: "cave_vines",
  cocoa_beans: "cocoa",
};

/** 同じアイテムを付けても重ねられる多面ブロック。 */
const MULTIFACE_BLOCKS = new Set(["sculk_vein", "glow_lichen", "resin_clump"]);

/**
 * アイテムを置いたときにサーバーが知らせ得るブロック名の集合を返す。
 * ブロックとして置けないアイテムならundefinedを返す。
 */
export function placedBlockNames(bot: Bot, itemName: string): Set<string> | undefined {
  const mapped = ITEM_TO_BLOCK[itemName];
  if (mapped) return new Set([mapped]);
  if (AIR.has(itemName) || !bot.registry.blocksByName[itemName]) return undefined;

  const names = new Set([itemName]);
  if (itemName === "torch") names.add("wall_torch");
  const wallMatch =
    /^(.+)_(hanging_sign)$/.exec(itemName) ?? /^(.+)_(torch|sign|banner|head|skull|fan)$/.exec(itemName);
  if (wallMatch) names.add(`${wallMatch[1]}_wall_${wallMatch[2]}`);
  if (itemName.endsWith("_concrete_powder")) names.add(itemName.replace(/_powder$/, ""));
  if (itemName === "sponge") names.add("wet_sponge");
  if (itemName === "wet_sponge") names.add("sponge");
  if (itemName === "bamboo") names.add("bamboo_sapling");
  return names;
}

/** 空気や草、1層の雪など、ほかのブロックを置くと置き換わるブロックか。 */
export function isReplaceable(block: Block): boolean {
  if (REPLACEABLE.has(block.name)) return true;
  if (block.name === "snow") return Number(block.getProperties().layers) === 1;
  return false;
}

/** 指定したブロックのある座標に、itemNameを置けるか。同じブロックへの重ね置きは許さない。 */
export function canPlaceInto(block: Block, itemName: string): boolean {
  if (AIR.has(block.name)) return true;
  if (block.name === itemName) return false;
  return isReplaceable(block);
}

/**
 * 隣のブロックのfaceにitemNameを付けると、指定座標に置く代わりに隣のブロックを変えてしまうか。
 * 下半分のハーフブロックの上面に同じハーフブロックを置くと2枚重ねになるような場合を除くために使う。
 */
export function wouldModifyNeighbor(neighbor: Block, face: FaceVector, itemName: string): boolean {
  if (neighbor.name !== itemName) return false;
  const props = neighbor.getProperties();
  if (props.type === "bottom" && face[1] === 1) return true;
  if (props.type === "top" && face[1] === -1) return true;
  if (neighbor.name === "snow" && Number(props.layers) < 8 && face[1] === 1) return true;
  if (props.candles !== undefined && Number(props.candles) < 4) return true;
  if (props.pickles !== undefined && Number(props.pickles) < 4) return true;
  if (props.eggs !== undefined && Number(props.eggs) < 4) return true;
  if (props.segment_amount !== undefined && Number(props.segment_amount) < 4) return true;
  if (MULTIFACE_BLOCKS.has(neighbor.name)) return true;
  return false;
}
