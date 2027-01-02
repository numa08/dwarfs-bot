import type { Bot } from "mineflayer";
import { z } from "zod";
import { consume } from "./consume.ts";

export { consume };

export const consumeTool = {
  name: "consume",
  description:
    "今右手に持っているものを、1つ食べるか飲む。ポーションと牛乳も飲める。持ち替えはhold_itemで行う。終わるまで約1.6秒かかる。2.5秒以内に終わらなければ、エラーになる。空腹度、体力、残りの個数は返さない。get_stateで分かる。満腹のときはエラーになる。ただし、ポーション、牛乳、金のリンゴ、エンチャントされた金のリンゴは、満腹でも使える。食べも飲みもしないものを持って呼ぶと、エラーになるが、そのものが使われることがある。たとえば、スプラッシュポーションとエンダーパールは投げられ、防具は身につく。途中で持ち替えると、食べるのをやめ、エラーになる。",
  args: z.object({}),
  run: (bot: Bot) => consume(bot),
};
