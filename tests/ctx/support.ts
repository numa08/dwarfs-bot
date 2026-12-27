// ctxのテストに共通の処理。
import { EventEmitter } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import type { Bot } from "mineflayer";
import { createCtx } from "../../src/ctx/index.ts";

/** createCtxが未実装のままなら、それを理由に失敗させる。 */
export function requireCtx(): void {
  try {
    createCtx(new EventEmitter() as unknown as Bot);
  } catch (err) {
    // 本物のbotではないので、実装があっても例外になることがある。未実装のときだけ失敗させる。
    if (err instanceof Error && err.message.includes("未実装")) throw new Error(`作る機能がない: ${err.message}`);
  }
}

/** 条件を満たすまで待つ。満たさなければ、最後の説明を付けて失敗させる。checkは満たしたらnullを返す。 */
export async function eventually(check: () => Promise<string | null> | string | null, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const problem = await check();
    if (problem === null) return;
    if (Date.now() >= deadline) throw new Error(`${timeoutMs}ミリ秒待っても満たさない: ${problem}`);
    await sleep(50);
  }
}

const isObject = (value: unknown): value is object =>
  (typeof value === "object" && value !== null) || typeof value === "function";

/** ボットと、ボットが直接持つオブジェクトや関数。ctxからどれか1つでもたどれたら、漏れている。 */
function internalsOf(bot: Bot): Set<object> {
  const found = new Set<object>([bot]);
  const addValues = (owner: object) => {
    for (const key of Reflect.ownKeys(owner)) {
      const value = Object.getOwnPropertyDescriptor(owner, key)?.value;
      if (isObject(value)) found.add(value);
    }
  };
  addValues(bot);
  addValues(bot.inventory);
  for (const entity of Object.values(bot.entities)) {
    found.add(entity);
    addValues(entity);
  }
  for (const item of bot.inventory.items()) found.add(item);
  return found;
}

/** rootからプロパティ、ゲッター、プロトタイプをたどり、ボットの内部に届いたら、その道筋を返す。 */
export function findLeak(root: unknown, bot: Bot): string | null {
  const internals = internalsOf(bot);
  const seen = new Set<object>();
  const queue: [unknown, string][] = [[root, "ctx"]];
  for (const [value, trail] of queue) {
    if (!isObject(value) || seen.has(value)) continue;
    if (internals.has(value)) return trail;
    seen.add(value);
    queue.push([Object.getPrototypeOf(value), `${trail}.__proto__`]);
    for (const key of Reflect.ownKeys(value)) {
      try {
        queue.push([Reflect.get(value, key), `${trail}.${String(key)}`]);
      } catch {
        // Function.prototype.callerのように、読むだけで例外になるもの
      }
    }
  }
  return null;
}

/** 普通のオブジェクト、配列、プリミティブだけでできていなければ、その場所を返す。 */
export function findNotPlain(value: unknown, trail = "戻り値"): string | null {
  if (typeof value === "function") return `${trail}が関数`;
  if (!isObject(value)) return null;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) {
    return `${trail}が${proto.constructor?.name}のインスタンス`;
  }
  for (const key of Reflect.ownKeys(value)) {
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (property?.get || property?.set) return `${trail}.${String(key)}がゲッターかセッター`;
    const problem = findNotPlain(property?.value, `${trail}.${String(key)}`);
    if (problem) return problem;
  }
  return null;
}

/** 中の値をすべて書き換える。凍結されていて書き換えられなければ、そのままにする。 */
export function scramble(value: unknown): void {
  if (!isObject(value)) return;
  for (const key of Object.keys(value)) {
    const child = Reflect.get(value, key);
    if (isObject(child)) scramble(child);
    else Reflect.set(value, key, typeof child === "number" ? 999 : "書き換えた");
  }
  if (Array.isArray(value) && !Object.isFrozen(value)) value.length = 0;
}
