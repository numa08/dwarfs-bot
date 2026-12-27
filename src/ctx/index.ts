// パーツがボットを操作する窓口。
// パーツからbotをたどれないように、返すのはクロージャと、毎回作り直すただの値だけにする。
// 同じプロセスで動くので、mineflayerや組み込みの処理を書き換えるパーツは防げない。
import type { Bot } from "mineflayer";

type Position = { x: number; y: number; z: number };
type Control = "forward" | "back" | "left" | "right" | "jump" | "sprint" | "sneak";
type Result = { ok: true } | { ok: false; reason: string };

export type Ctx = {
  /** ボットの足元の位置。単位はブロックで、整数とは限らない。 */
  position(): Position;
  /** 体力（0〜20）。 */
  health(): number;
  /** 空腹（0〜20）。大きいほど満腹。 */
  food(): number;
  /** 持ち物の名前と個数。 */
  inventory(): { name: string; count: number }[];
  /** その位置のブロックの名前。ボットに見えていない範囲ならnull。 */
  blockAt(pos: Position): string | null;
  /** 周りのエンティティ。ボット自身は含めない。プレイヤーのnameはプレイヤー名。 */
  entities(): { id: number; type: string; name: string; position: Position }[];
  /** キーを押す（true）、離す（false）。離すまで押したままになる。 */
  setControl(control: Control, on: boolean): void;
  /** その位置を向く。位置が数値でなければ例外にする。 */
  lookAt(pos: Position): Promise<void>;
  /**
   * その位置のブロックを掘る。拒否や失敗は例外にせず、理由を返す。
   * okは掘る操作を送り終えたという意味で、サーバーが取り消すこともある。確かめるにはblockAtで読み直す。
   */
  dig(pos: Position): Promise<Result>;
  /** idはentities()のもの。今はいつも拒否し、例外にせず理由を返す。 */
  attack(id: number): Promise<Result>;
};

/** 掘ってよいブロック。ここにないものはすべて拒否する。 */
const DIGGABLE: ReadonlySet<string> = new Set(["dirt", "grass_block"]);
/** 掘り始める前に向きを変えるのを待つ上限。 */
const LOOK_LIMIT_MS = 5000;
/** 掘る時間を過ぎても終わらないときに、あきらめるまでの余裕。 */
const DIG_MARGIN_MS = 5000;

const refuse = (reason: string): Result => ({ ok: false, reason });
const copy = ({ x, y, z }: Position): Position => ({ x, y, z });
const isFinitePosition = ({ x, y, z }: Position) => [x, y, z].every(Number.isFinite);

/** 呼び出し元があとで書き換えても影響しないように、数値として写し取る。 */
const numbersOf = (pos: Position): Position => ({ x: Number(pos.x), y: Number(pos.y), z: Number(pos.z) });
const cellOf = ({ x, y, z }: Position): Position => ({ x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) });

const toVec = (bot: Bot, { x, y, z }: Position) => bot.entity.position.clone().set(x, y, z);

/** 掘れない理由。掘れるならnull。 */
function digProblem(bot: Bot, block: ReturnType<Bot["blockAt"]>): string | null {
  if (!block) return "見えていない位置のブロックは掘れない";
  if (!DIGGABLE.has(block.name)) return `${block.name}を掘ることは許可していない`;
  if (!bot.canDigBlock(block)) return `${block.name}が遠くて届かない`;
  return null;
}

/** 1つのブロックを掘る。例外にせず、必ず結果を返す。 */
function digCell(bot: Bot, cell: Position): Promise<Result> {
  return new Promise((resolve) => {
    let done = false;
    let started = false;
    let timer: NodeJS.Timeout | undefined;
    let name = "ブロック";
    let updateEvent: "blockUpdate:(x, y, z)" | undefined;

    const finish = (result: Result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      bot.removeListener("death", onDeath);
      bot.removeListener("end", onEnd);
      bot.removeListener("respawn", onRespawn);
      if (updateEvent) bot.removeListener(updateEvent, onUpdate);
      if (started && !result.ok) {
        try {
          bot.stopDigging();
        } catch {
          // 切断したあとは、中止を送れなくてもよい。
        }
      }
      resolve(result);
    };
    const onDeath = () => finish(refuse(`死亡したので、${name}を掘るのをやめた`));
    // 切断すると、bot.digは終わらないままになる。
    const onEnd = () => finish(refuse(`切断されたので、${name}を掘るのをやめた`));
    const onRespawn = () => finish(refuse(`ワールドが変わったので、${name}を掘るのをやめた`));
    const onUpdate = (_old: unknown, block: ReturnType<Bot["blockAt"]>) => {
      // 空気になったのは掘り終わったときなので、bot.digに任せる。
      if (block?.name === "air") return;
      if (!block) finish(refuse(`${name}が見えなくなったので、掘るのをやめた`));
      else if (!DIGGABLE.has(block.name)) finish(refuse(`掘っている間に${block.name}に置き換わった`));
    };
    const fail = (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      finish(refuse(`${name}を掘れなかった: ${message}`));
    };

    const run = async () => {
      const first = bot.blockAt(toVec(bot, cell));
      name = first?.name ?? name;
      const problem = digProblem(bot, first);
      if (problem) return finish(refuse(problem));

      bot.on("death", onDeath);
      bot.on("end", onEnd);
      bot.on("respawn", onRespawn);
      timer = setTimeout(() => finish(refuse(`${name}の方を向けなかった`)), LOOK_LIMIT_MS);
      // bot.digの中で向きを変えると、待つ間に置き換わったブロックを掘るので、先に向いておく。
      await bot.lookAt(toVec(bot, { x: cell.x + 0.5, y: cell.y + 0.5, z: cell.z + 0.5 }));
      if (done) return;

      // ここからbot.digが掘り始めを送るまで、awaitを挟まない。
      const block = bot.blockAt(toVec(bot, cell));
      const changed = digProblem(bot, block);
      if (!block || changed) return finish(refuse(changed ?? `${name}が見えなくなった`));
      name = block.name;
      updateEvent = `blockUpdate:${block.position}` as "blockUpdate:(x, y, z)";
      bot.on(updateEvent, onUpdate);
      clearTimeout(timer);
      timer = setTimeout(
        () => finish(refuse(`時間内に${name}を掘り終わらなかった`)),
        bot.digTime(block) + DIG_MARGIN_MS,
      );
      started = true;
      await bot.dig(block, "ignore");
      finish({ ok: true });
    };
    run().catch(fail);
  });
}

export function createCtx(bot: Bot): Ctx {
  let ended = false;
  let digging = false;
  bot.once("end", () => {
    ended = true;
  });

  return {
    position: () => copy(bot.entity.position),
    health: () => bot.health,
    food: () => bot.food,
    inventory: () => bot.inventory.items().map(({ name, count }) => ({ name, count })),
    blockAt(pos) {
      return bot.blockAt(toVec(bot, cellOf(numbersOf(pos))))?.name ?? null;
    },
    entities() {
      return Object.values(bot.entities)
        .filter((entity) => entity.id !== bot.entity.id && entity.name)
        .map(({ id, type, name, username, position }) => {
          return { id, type, name: username ?? name ?? "", position: copy(position) };
        });
    },
    setControl(control, on) {
      bot.setControlState(control, on);
    },
    async lookAt(pos) {
      const target = numbersOf(pos);
      // 数値でない向きを送ると、サーバーから切断される。
      if (!isFinitePosition(target)) throw new Error("lookAtの位置が数値ではない");
      await bot.lookAt(toVec(bot, target));
    },
    async dig(pos) {
      let cell: Position;
      try {
        cell = cellOf(numbersOf(pos));
      } catch {
        return refuse("掘る位置を読めない");
      }
      if (!isFinitePosition(cell)) return refuse("掘る位置が数値ではない");
      if (ended) return refuse("切断されているので掘れない");
      if (bot.health <= 0) return refuse("死亡しているので掘れない");
      // 同時に掘ると、前の掘る操作が打ち切られる。
      if (digging) return refuse("別のブロックを掘っている途中");
      digging = true;
      try {
        return await digCell(bot, cell);
      } finally {
        digging = false;
      }
    },
    async attack(_id) {
      return refuse("攻撃は許可していない");
    },
  };
}
