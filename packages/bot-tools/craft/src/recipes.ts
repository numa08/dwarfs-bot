import type { Bot } from "mineflayer";

export type Recipe = ReturnType<Bot["recipesAll"]>[number];

export type ParsedRecipe = {
  recipe: Recipe;
  /** 1回に必要な材料の名前ごとの個数。 */
  ingredients: Map<string, number>;
};

const MAX_RECIPE_EXAMPLES = 5;

/**
 * アイテムのすべてのレシピを取得し、1回に必要な材料の個数をまとめる。
 * deltaは完成品と材料が同じレシピ（鍛冶型など）で相殺されるため、inShapeとingredientsから直接数える。
 */
export function findRecipes(bot: Bot, itemId: number): ParsedRecipe[] {
  return bot.recipesAll(itemId, null, true).map((recipe) => ({
    recipe,
    ingredients: extractIngredients(bot, recipe),
  }));
}

function extractIngredients(bot: Bot, recipe: Recipe): Map<string, number> {
  const counts = new Map<string, number>();
  const add = (id: number) => {
    if (id === -1) return;
    const name = bot.registry.items[id]?.name;
    if (!name) return;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  };
  if (recipe.inShape) {
    for (const row of recipe.inShape) {
      for (const cell of row) add(cell.id);
    }
  }
  if (recipe.ingredients) {
    for (const cell of recipe.ingredients) add(cell.id);
  }
  return counts;
}

/** 材料の名前の集合が過不足なく一致するレシピを返す。 */
export function matchRecipe(
  recipes: readonly ParsedRecipe[],
  ingredients: readonly string[],
): ParsedRecipe | undefined {
  const requested = new Set(ingredients);
  return recipes.find(
    ({ ingredients: required }) =>
      required.size === requested.size && [...requested].every((name) => required.has(name)),
  );
}

/** 指定された回数を作るために、作り始める時点で持ち物に最低限必要な材料の個数を返す。 */
export function requiredMaterials(entry: ParsedRecipe, item: string, times: number): Map<string, number> {
  const needed = new Map<string, number>();
  const produced = entry.recipe.result.count;
  for (const [name, perCraft] of entry.ingredients) {
    if (name === item) {
      // 鍛冶型の複製のように完成品が材料にもなるレシピは、1回作ると完成品が戻って次の材料になる。
      needed.set(name, produced >= perCraft ? perCraft : perCraft + (perCraft - produced) * (times - 1));
    } else {
      needed.set(name, perCraft * times);
    }
  }
  return needed;
}

/** ingredientsに合うレシピがないときのエラー文を組み立てる。 */
export function formatRecipeMismatchError(
  item: string,
  ingredients: readonly string[],
  recipes: readonly ParsedRecipe[],
  inventoryCounts: ReadonlyMap<string, number>,
): string {
  const canCraftOnce = (entry: ParsedRecipe) =>
    [...entry.ingredients].every(([name, qty]) => (inventoryCounts.get(name) ?? 0) >= qty);

  const craftable = recipes.filter(canCraftOnce);
  const others = recipes.filter((entry) => !canCraftOnce(entry));
  const shown = [...craftable, ...others].slice(0, MAX_RECIPE_EXAMPLES);
  const craftableShown = shown.slice(0, craftable.length);
  const otherShown = shown.slice(craftable.length);

  const formatEntry = ({ recipe, ingredients: required }: ParsedRecipe) => {
    const materials = [...required].map(([name, qty]) => `${name}×${qty}`).join(" + ");
    return `${materials} → ${item}×${recipe.result.count}`;
  };

  const parts = [`${item}は${JSON.stringify(ingredients)}では作れない。`];
  if (craftableShown.length > 0) {
    parts.push(`今の持ち物で作れるレシピ: ${craftableShown.map(formatEntry).join("、")}。`);
  }
  if (otherShown.length > 0) {
    const label = craftableShown.length > 0 ? "ほかのレシピ" : "レシピ";
    parts.push(`${label}: ${otherShown.map(formatEntry).join("、")}。`);
  }
  parts.push(`材料の違うレシピが全部で${recipes.length}通りある。ingredientsに材料の名前を過不足なく渡すこと。`);
  return parts.join("");
}
