// パーツがボットを操作する窓口。形と決まりはGOAL.mdを参照。
import type { Bot } from "mineflayer";

type Position = { x: number; y: number; z: number };
type Control = "forward" | "back" | "left" | "right" | "jump" | "sprint" | "sneak";
type Result = { ok: true } | { ok: false; reason: string };

export type Ctx = {
  position(): Position;
  health(): number;
  food(): number;
  inventory(): { name: string; count: number }[];
  blockAt(pos: Position): string | null;
  entities(): { id: number; type: string; name: string; position: Position }[];
  setControl(control: Control, on: boolean): void;
  lookAt(pos: Position): Promise<void>;
  dig(pos: Position): Promise<Result>;
  attack(id: number): Promise<Result>;
};

export function createCtx(_bot: Bot): Ctx {
  throw new Error("createCtxは未実装");
}
