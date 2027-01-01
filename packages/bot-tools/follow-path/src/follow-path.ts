import type { Bot } from "mineflayer";
import { DIRECTION_INFO, type Direction, EPSILON, type FootState, type StepCheck, TerrainReader } from "./terrain.ts";
import type { Arrived, PathLeg, PathPosition } from "./tool.ts";

const VALID_DIRECTIONS = new Set<string>(["north", "east", "south", "west"]);
/** 地面の摩擦（0.546）から求めた、操作を離してから滑って止まる距離の係数。 */
const GROUND_COAST = 1.2;
/** 空中の抵抗（0.91）から求めた、落下中に着地点を合わせるための先読み係数。 */
const AIR_LEAD = 8.0;
const STUCK_LIMIT_MS = 2_000;
const STUCK_PROGRESS_MIN = 0.1;
const STILL_TICKS_REQUIRED = 3;

/** followPathを実行中のボット。二重実行を防ぐために使う。 */
const following = new WeakSet<Bot>();

type PhysicalEntity = Bot["entity"] & {
  isInWater?: boolean;
  isInLava?: boolean;
  isCollidedHorizontally?: boolean;
};

type BotWithJumpQueue = Bot & { jumpQueued?: boolean };

function validateRoute(legs: PathLeg[], steps: PathPosition[]): Direction[] {
  if (!Array.isArray(legs)) {
    throw new Error("legsが配列でない。find_pathが返したlegsを配列のまま渡すこと。");
  }
  if (!Array.isArray(steps)) {
    throw new Error("stepsが配列でない。find_pathが返したstepsを配列のまま渡すこと。");
  }

  const directions: Direction[] = [];
  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i] as unknown;
    if (typeof leg !== "object" || leg === null) {
      throw new Error(`legs[${i}]が正しくない。directionとstepsを持つオブジェクトを渡すこと。`);
    }
    const { direction, steps: count } = leg as { direction: unknown; steps: unknown };
    if (typeof direction !== "string" || !VALID_DIRECTIONS.has(direction)) {
      throw new Error(
        `legs[${i}]のdirectionが正しくない: ${String(direction)}。north、east、south、westのどれかを渡すこと。`,
      );
    }
    if (typeof count !== "number" || !Number.isInteger(count) || count < 1) {
      throw new Error(`legs[${i}]のstepsが正しくない: ${String(count)}。1以上の整数を渡すこと。`);
    }
    for (let j = 0; j < count; j++) {
      directions.push(direction as Direction);
    }
  }

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i] as unknown;
    if (typeof step !== "object" || step === null) {
      throw new Error(`steps[${i}]が正しくない。x、y、zを持つオブジェクトを渡すこと。`);
    }
    const { x, y, z } = step as { x: unknown; y: unknown; z: unknown };
    if (
      typeof x !== "number" ||
      !Number.isInteger(x) ||
      typeof y !== "number" ||
      !Number.isInteger(y) ||
      typeof z !== "number" ||
      !Number.isInteger(z)
    ) {
      throw new Error(`steps[${i}]の座標が整数でない: (${String(x)}, ${String(y)}, ${String(z)})。整数で渡すこと。`);
    }
  }

  if (directions.length !== steps.length) {
    throw new Error(
      `legsのマス数の合計（${directions.length}）とstepsの要素数（${steps.length}）が一致しない。同じ範囲のlegsとstepsを渡すこと。`,
    );
  }

  for (let i = 1; i < steps.length; i++) {
    const prev = steps[i - 1];
    const cur = steps[i];
    const dir = directions[i];
    const { dx, dz } = DIRECTION_INFO[dir];
    if (cur.x - prev.x !== dx || cur.z - prev.z !== dz) {
      throw new Error(
        `legsとstepsの向きが食い違っている: steps[${i - 1}](${prev.x}, ${prev.z})からsteps[${i}](${cur.x}, ${cur.z})は${dir}ではない。`,
      );
    }
  }

  return directions;
}

function validateBotState(bot: Bot): void {
  if (bot._client.ended) {
    throw new Error("ボットはサーバーから切断されているため、ルートを歩けない。もう一度joinしてから呼ぶこと。");
  }
  // bot.isAliveは、ディメンションを移動しただけでもfalseになる。
  if (bot.health <= 0) {
    throw new Error("ボットは死亡しているため、ルートを歩けない。復活を待ってから呼ぶこと。");
  }
  if (following.has(bot)) {
    throw new Error("このボットはすでにfollow_pathを実行中である。前の移動が終わるのを待ってから呼ぶこと。");
  }
  if (bot.getControlState("forward")) {
    throw new Error("ボットは前進の操作中であるため、follow_pathを始められない。先に歩行を止めてから呼ぶこと。");
  }
}

function formatCell(cell: PathPosition): string {
  return `(${cell.x}, ${cell.y}, ${cell.z})`;
}

type StopDetail =
  | { cause: "door"; x: number; y: number; z: number; blockName: string; isIron: boolean }
  | { cause: "blocked"; dir: Direction; detail: string }
  | { cause: "changed"; dir: Direction; step: PathPosition; actualY: number }
  | { cause: "unknown"; x: number; z: number }
  | { cause: "stuck"; dir: Direction }
  | { cause: "off" };

function formatStopReason(cell: PathPosition, stop: StopDetail): string {
  const here = formatCell(cell);
  switch (stop.cause) {
    case "door": {
      const doorPos = `(${stop.x}, ${stop.y}, ${stop.z})`;
      if (stop.isIron) {
        return `現在地${here}で止まった。次のマス${doorPos}に閉じた${stop.blockName}がある。鉄の扉は手で開けられないため、別のルートを探すか動力で開けること。`;
      }
      return `現在地${here}で止まった。次のマス${doorPos}に閉じた${stop.blockName}がある。扉やゲートを開けてから、残りのルートを渡すかfind_pathを呼び直すこと。`;
    }
    case "blocked": {
      const dirJa = DIRECTION_INFO[stop.dir].ja;
      return `現在地${here}で止まった。${dirJa}（${stop.dir}）へは通れない。${stop.detail}`;
    }
    case "changed": {
      const dirJa = DIRECTION_INFO[stop.dir].ja;
      return `現在地${here}で止まった。${dirJa}（${stop.dir}）のマス${formatCell(stop.step)}の地形が変わっており、いまの地形で足が入るマスのyは${stop.actualY}である。`;
    }
    case "unknown":
      return `現在地${here}で止まった。次のマス(x=${stop.x}, z=${stop.z})の地形をまだ受け取っていない。`;
    case "stuck": {
      const dirJa = DIRECTION_INFO[stop.dir].ja;
      return `現在地${here}で止まった。${dirJa}（${stop.dir}）へ2秒間進めない。`;
    }
    case "off":
      return `現在地${here}で止まった。ルートから外れた。`;
  }
}

function stepCheckToStop(check: Exclude<StepCheck, { ok: true }>, dir: Direction, step: PathPosition): StopDetail {
  switch (check.cause) {
    case "door":
      return check;
    case "blocked":
      return { cause: "blocked", dir, detail: check.detail };
    case "changed":
      return { cause: "changed", dir, step, actualY: check.actualY };
    case "unknown":
      return check;
  }
}

function releaseControls(bot: Bot): void {
  for (const control of ["forward", "back", "left", "right", "jump"] as const) {
    bot.setControlState(control, false);
  }
  // 切断後にsneakを解除するとソケット書き込みが例外になる場合があるため握りつぶす。
  try {
    bot.setControlState("sneak", false);
  } catch {
    // controlState自体は書き込み前にfalseへ更新済み。
  }
  (bot as BotWithJumpQueue).jumpQueued = false;
}

function setJump(bot: Bot, pressed: boolean): void {
  bot.setControlState("jump", pressed);
  if (!pressed) {
    (bot as BotWithJumpQueue).jumpQueued = false;
  }
}

function setSneak(bot: Bot, pressed: boolean): void {
  if (bot._client.ended) return;
  try {
    bot.setControlState("sneak", pressed);
  } catch {
    // 切断直後の書き込みエラーは無視する。
  }
}

function lookYaw(bot: Bot, yaw: number): void {
  void bot.look(yaw, 0, true).catch(() => {});
}

/** 到着したらArrived。途中で止まったら、その理由を書いた日本語の文。 */
export async function followPath(bot: Bot, legs: PathLeg[], steps: PathPosition[]): Promise<Arrived | string> {
  const directions = validateRoute(legs, steps);
  validateBotState(bot);

  if (steps.length === 0) {
    return "Arrived";
  }

  const terrain = new TerrainReader(bot);
  const firstDir = directions[0];
  const firstVec = DIRECTION_INFO[firstDir];
  const startX = steps[0].x - firstVec.dx;
  const startZ = steps[0].z - firstVec.dz;
  const startPos = bot.entity.position;
  if (Math.floor(startPos.x) !== startX || Math.floor(startPos.z) !== startZ) {
    const cell = terrain.currentCell(startPos);
    return `現在地${formatCell(cell)}がルートの出発の列(x=${startX}, z=${startZ})と一致しないため、歩き始めなかった。find_pathを呼び直すこと。`;
  }

  return new Promise<Arrived | string>((resolve, reject) => {
    following.add(bot);
    let settled = false;

    const cleanup = () => {
      bot.removeListener("physicsTick", onTick);
      bot.removeListener("death", onDeath);
      bot.removeListener("health", onHealth);
      bot.removeListener("end", onEnd);
      following.delete(bot);
      releaseControls(bot);
    };

    const finishResolve = (value: Arrived | string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const finishReject = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const onDeath = () => {
      finishReject(
        new Error(
          "歩いている途中でボットが死亡したため、移動を中断した。復活を待ってから必要ならfind_pathを呼び直すこと。",
        ),
      );
    };

    const onHealth = () => {
      if (bot.health <= 0) onDeath();
    };

    const onEnd = () => {
      finishReject(
        new Error("歩いている途中でサーバーから切断されたため、移動を中断した。もう一度joinしてからやり直すこと。"),
      );
    };

    type Phase = "align" | "move" | "centerBeforeStop" | "settle";
    let phase: Phase = "align";
    let stepIndex = 0;
    let from: FootState = terrain.resolveFoot(bot.entity.position);
    type TargetState = {
      y: number;
      footY: number;
      isWater: boolean;
      doorLateralShift: number;
    };
    let currentTarget: TargetState | null = null;

    let stopResult: { arrived: true; inWater: boolean } | { arrived: false; stop: StopDetail } | null = null;
    let centerTargetX = 0;
    let centerTargetZ = 0;

    let minHDist = Number.POSITIVE_INFINITY;
    let minVDiff = Number.POSITIVE_INFINITY;
    let stuckMs = 0;
    let lastTickTime = Date.now();
    let prevPosY = bot.entity.position.y;
    let stillTicks = 0;
    let lastStillX = Number.NaN;
    let lastStillY = Number.NaN;
    let lastStillZ = Number.NaN;

    const resetProgress = (tx: number, tz: number, targetFootY: number) => {
      const p = bot.entity.position;
      minHDist = Math.hypot(p.x - tx, p.z - tz);
      minVDiff = Math.abs(p.y - targetFootY);
      stuckMs = 0;
    };

    const targetCoords = (step: PathPosition, dir: Direction, doorShift: number): [number, number] => {
      if (dir === "east" || dir === "west") {
        return [step.x + 0.5, step.z + 0.5 + doorShift];
      }
      return [step.x + 0.5 + doorShift, step.z + 0.5];
    };

    const enterSettle = (result: NonNullable<typeof stopResult>) => {
      stopResult = result;
      releaseControls(bot);
      if (result.arrived && result.inWater) {
        finishResolve("Arrived");
        return;
      }
      phase = "settle";
      stillTicks = 0;
      lastStillX = Number.NaN;
    };

    const enterStopWithOptionalCenter = (stop: StopDetail, allowCenter: boolean) => {
      const entity = bot.entity as PhysicalEntity;
      const pos = entity.position;
      const fx = from.x + 0.5;
      const fz = from.z + 0.5;
      const inFromCol = Math.floor(pos.x) === from.x && Math.floor(pos.z) === from.z;
      if (allowCenter && inFromCol && entity.onGround && !from.isWater && Math.hypot(pos.x - fx, pos.z - fz) > 0.25) {
        stopResult = { arrived: false, stop };
        centerTargetX = fx;
        centerTargetZ = fz;
        phase = "centerBeforeStop";
        resetProgress(fx, fz, from.footY);
        return;
      }
      enterSettle({ arrived: false, stop });
    };

    /** 地面上で目標点 (gx, gz) に向けて精密に寄せ、止まりやすく制御する。 */
    const drivePreciseOnGround = (gx: number, gz: number, stopTol: number): boolean => {
      const pos = bot.entity.position;
      const vel = bot.entity.velocity;
      const hDist = Math.hypot(pos.x - gx, pos.z - gz);
      const speed = Math.hypot(vel.x, vel.z);
      const predX = pos.x + vel.x * GROUND_COAST;
      const predZ = pos.z + vel.z * GROUND_COAST;
      const ex = gx - predX;
      const ez = gz - predZ;
      const predErr = Math.hypot(ex, ez);

      if (hDist <= stopTol && speed <= 0.04) {
        bot.setControlState("forward", false);
        setSneak(bot, false);
        return true;
      }
      if (predErr <= Math.max(0.025, stopTol * 0.5)) {
        bot.setControlState("forward", false);
        setSneak(bot, false);
        return false;
      }
      lookYaw(bot, Math.atan2(-ex, -ez));
      setSneak(bot, hDist < 0.35);
      bot.setControlState("forward", true);
      return false;
    };

    const initStep = (): TargetState | null => {
      const step = steps[stepIndex];
      const dir = directions[stepIndex];
      const check = terrain.evaluateStep(from, dir, step);
      if (!check.ok) {
        enterStopWithOptionalCenter(stepCheckToStop(check, dir, step), true);
        return null;
      }
      const next: TargetState = {
        y: check.y,
        footY: check.footY,
        isWater: check.isWater,
        doorLateralShift: check.doorLateralShift,
      };
      currentTarget = next;
      const [tx, tz] = targetCoords(step, dir, check.doorLateralShift);
      resetProgress(tx, tz, check.footY);
      return next;
    };

    // 最初のステップの地形を確認し、出発マスの中心へ寄せる必要があるか決める。
    const firstTarget = initStep();
    if (firstTarget) {
      const pos = bot.entity.position;
      const fx = from.x + 0.5;
      const fz = from.z + 0.5;
      const [tx, tz] = targetCoords(steps[0], directions[0], firstTarget.doorLateralShift);
      const { dx, dz } = DIRECTION_INFO[directions[0]];
      const lateral = Math.abs((pos.x - tx) * -dz + (pos.z - tz) * dx);
      const needAlign = !from.isWater && (Math.hypot(pos.x - fx, pos.z - fz) > 0.06 || lateral > 0.02);
      if (needAlign) {
        phase = "align";
        resetProgress(fx, fz, from.footY);
      } else {
        phase = "move";
      }
    }

    const onTick = () => {
      if (settled) return;
      if (bot._client.ended) {
        onEnd();
        return;
      }
      if (bot.health <= 0) {
        onDeath();
        return;
      }

      const now = Date.now();
      const dt = Math.min(200, Math.max(0, now - lastTickTime));
      lastTickTime = now;

      const entity = bot.entity as PhysicalEntity;
      const pos = entity.position;
      const vel = entity.velocity;
      const dyPos = pos.y - prevPosY;
      prevPosY = pos.y;

      if (phase === "settle") {
        releaseControls(bot);
        const landed = entity.onGround || Boolean(entity.isInWater);
        const hSpeed = Math.hypot(vel.x, vel.z);
        if (landed && hSpeed < 0.002) {
          const moved = Number.isNaN(lastStillX)
            ? Number.POSITIVE_INFINITY
            : Math.hypot(pos.x - lastStillX, pos.y - lastStillY, pos.z - lastStillZ);
          lastStillX = pos.x;
          lastStillY = pos.y;
          lastStillZ = pos.z;
          if (moved < 0.0005) {
            stillTicks++;
          } else {
            stillTicks = 0;
          }
          if (stillTicks >= STILL_TICKS_REQUIRED || (entity.isInWater && hSpeed < 0.01)) {
            if (stopResult?.arrived) {
              finishResolve("Arrived");
            } else if (stopResult) {
              finishResolve(formatStopReason(terrain.currentCell(pos), stopResult.stop));
            }
          }
        } else {
          stillTicks = 0;
          lastStillX = Number.NaN;
        }
        return;
      }

      if (phase === "centerBeforeStop") {
        if (!entity.onGround || Math.floor(pos.x) !== from.x || Math.floor(pos.z) !== from.z) {
          enterSettle(stopResult ?? { arrived: false, stop: { cause: "off" } });
          return;
        }
        stuckMs += dt;
        if (drivePreciseOnGround(centerTargetX, centerTargetZ, 0.2) || stuckMs >= STUCK_LIMIT_MS) {
          enterSettle(stopResult ?? { arrived: false, stop: { cause: "off" } });
        }
        return;
      }

      const step = steps[stepIndex];
      const dir = directions[stepIndex];
      const { dx, dz, yaw: dirYaw } = DIRECTION_INFO[dir];
      const bx = Math.floor(pos.x);
      const bz = Math.floor(pos.z);

      // ルートから外れていないか調べる。
      const inFromCol = bx === from.x && bz === from.z;
      const inToCol = bx === step.x && bz === step.z;
      const targetFootY = currentTarget ? currentTarget.footY : from.footY;
      const targetIsWater = currentTarget ? currentTarget.isWater : from.isWater;
      const lowY = Math.min(from.footY, targetFootY);
      const highY = Math.max(from.footY, targetFootY);
      const inWaterStep = (inFromCol && from.isWater) || (inToCol && targetIsWater);

      if ((!inFromCol && !inToCol) || pos.y > highY + 1.3 + EPSILON || (pos.y < lowY - 0.2 - EPSILON && !inWaterStep)) {
        enterSettle({ arrived: false, stop: { cause: "off" } });
        return;
      }

      // 現在のステップの地形を毎回再確認する。
      const check = terrain.evaluateStep(from, dir, step);
      if (!check.ok) {
        enterStopWithOptionalCenter(stepCheckToStop(check, dir, step), phase === "align" || inFromCol);
        return;
      }
      currentTarget = {
        y: check.y,
        footY: check.footY,
        isWater: check.isWater,
        doorLateralShift: check.doorLateralShift,
      };

      const [tx, tz] = targetCoords(step, dir, check.doorLateralShift);

      if (phase === "align") {
        // 次のマスに開いた扉がある場合は、扉の板を避けた横位置まで寄せる。
        const alignX = dx === 0 ? tx : from.x + 0.5;
        const alignZ = dz === 0 ? tz : from.z + 0.5;
        const hDist = Math.hypot(pos.x - alignX, pos.z - alignZ);
        const vDiff = Math.abs(pos.y - from.footY);
        if (hDist <= minHDist - STUCK_PROGRESS_MIN || vDiff <= minVDiff - STUCK_PROGRESS_MIN) {
          minHDist = Math.min(minHDist, hDist);
          minVDiff = Math.min(minVDiff, vDiff);
          stuckMs = 0;
        } else if (entity.onGround || entity.isInWater || dyPos >= -0.02) {
          stuckMs += dt;
          if (stuckMs >= STUCK_LIMIT_MS) {
            enterSettle({ arrived: false, stop: { cause: "stuck", dir } });
            return;
          }
        }
        setJump(bot, Boolean(entity.isInWater));
        if (!entity.onGround && !entity.isInWater) {
          bot.setControlState("forward", false);
          setSneak(bot, false);
          return;
        }
        if (drivePreciseOnGround(alignX, alignZ, 0.05)) {
          phase = "move";
          resetProgress(tx, tz, check.footY);
        }
        return;
      }

      // ---- moveフェーズ ----
      // 進捗と2秒スタック判定
      const hDist = Math.hypot(pos.x - tx, pos.z - tz);
      const vDiff = Math.abs(pos.y - check.footY);
      if (hDist <= minHDist - STUCK_PROGRESS_MIN || vDiff <= minVDiff - STUCK_PROGRESS_MIN) {
        minHDist = Math.min(minHDist, hDist);
        minVDiff = Math.min(minVDiff, vDiff);
        stuckMs = 0;
      } else {
        // サーバーの巻き戻しでonGroundが一時的にfalseになっても、実際に高度が下がっていなければ落下中とみなさない。
        const isFalling = !entity.onGround && !entity.isInWater && dyPos < -0.02;
        if (!isFalling) {
          stuckMs += dt;
          if (stuckMs >= STUCK_LIMIT_MS) {
            enterSettle({ arrived: false, stop: { cause: "stuck", dir } });
            return;
          }
        }
      }

      const isLast = stepIndex === steps.length - 1;
      const along = (pos.x - tx) * dx + (pos.z - tz) * dz;
      const lateral = (pos.x - tx) * -dz + (pos.z - tz) * dx;
      const hSpeed = Math.hypot(vel.x, vel.z);

      // 次のステップへ止まらずそのまま流れ込めるかを先読みする。
      let flowThrough = false;
      let nextStepBlocked = false;
      let nextStepNeedsPrecise = false;
      const curIsDrop = check.footY < from.footY - 0.25;
      const curIsJumpClimb = check.footY > from.footY + 0.6;

      if (!isLast) {
        const nextStep = steps[stepIndex + 1];
        const nextDir = directions[stepIndex + 1];
        const nextFrom: FootState = {
          x: step.x,
          y: check.y,
          z: step.z,
          footY: check.footY,
          isWater: check.isWater,
        };
        const nextCheck = terrain.evaluateStep(nextFrom, nextDir, nextStep);
        if (!nextCheck.ok) {
          nextStepBlocked = true;
        } else {
          const sameDir = nextDir === dir;
          const nextIsDrop = nextCheck.footY < check.footY - 0.25;
          const nextDoorDiff = Math.abs(nextCheck.doorLateralShift - check.doorLateralShift) > 0.01;
          nextStepNeedsPrecise = !sameDir || nextDoorDiff;
          if (sameDir && !curIsDrop && !nextIsDrop && !nextDoorDiff) {
            // 1段上り中でも、着地後はそのまま先へ続けられる。
            if (!curIsJumpClimb || (entity.onGround && pos.y >= check.footY - 0.2)) {
              flowThrough = true;
            }
          }
        }
      }

      // 現在のステップに到着したか判定する。
      const heightReached = check.isWater
        ? inToCol && (Boolean(entity.isInWater) || (entity.onGround && Math.abs(pos.y - check.footY) <= 0.35))
        : entity.onGround && Math.abs(pos.y - check.footY) <= 0.25;

      const advanceStep = () => {
        from = {
          x: step.x,
          y: check.y,
          z: step.z,
          footY: check.footY,
          isWater: check.isWater,
        };
        stepIndex++;
        const nextTarget = initStep();
        if (nextTarget) {
          // 次のステップに開いた扉があり横位置がずれているなら、入る前に合わせる。
          const nextStep = steps[stepIndex];
          const nextDir = directions[stepIndex];
          const [ntx, ntz] = targetCoords(nextStep, nextDir, nextTarget.doorLateralShift);
          const { dx: ndx, dz: ndz } = DIRECTION_INFO[nextDir];
          const nextLat = Math.abs((pos.x - ntx) * -ndz + (pos.z - ntz) * ndx);
          if (!from.isWater && nextTarget.doorLateralShift !== 0 && nextLat > 0.04) {
            phase = "align";
            resetProgress(ndx === 0 ? ntx : from.x + 0.5, ndz === 0 ? ntz : from.z + 0.5, from.footY);
          }
        }
      };

      if (isLast) {
        if (check.isWater) {
          if (inToCol && hDist <= 0.2 && hSpeed <= 0.05) {
            enterSettle({ arrived: true, inWater: true });
            return;
          }
        } else if (inToCol && heightReached) {
          const predX = pos.x + vel.x * GROUND_COAST;
          const predZ = pos.z + vel.z * GROUND_COAST;
          if (Math.hypot(predX - tx, predZ - tz) <= 0.15 && hDist <= 0.22 && hSpeed <= 0.06) {
            enterSettle({ arrived: true, inWater: false });
            return;
          }
        }
      } else if (flowThrough) {
        if (inToCol && heightReached && along >= -0.15 && Math.abs(lateral) < 0.2) {
          advanceStep();
          return;
        }
      } else {
        const stopTol = nextStepNeedsPrecise ? 0.07 : nextStepBlocked ? 0.18 : 0.12;
        if (inToCol && heightReached && hDist <= stopTol && hSpeed <= 0.05) {
          advanceStep();
          return;
        }
      }

      // ---- 移動操作の決定 ----
      // 1. 水の中（水面を浮きながら進む / 岸に上がる）。岸にいる間は跳ばない。
      if (entity.isInWater) {
        setSneak(bot, false);
        setJump(bot, true);
        if (!flowThrough && hDist <= 0.12) {
          bot.setControlState("forward", false);
        } else {
          const ex = tx - (pos.x + (flowThrough ? 0 : vel.x * 3));
          const ez = tz - (pos.z + (flowThrough ? 0 : vel.z * 3));
          if (Math.hypot(ex, ez) > 0.03) {
            lookYaw(bot, Math.atan2(-ex, -ez));
            bot.setControlState("forward", true);
          } else {
            bot.setControlState("forward", false);
          }
        }
        return;
      }

      // 2. 下りの落下中（空中で着地マスの中央へ寄せる）
      if (curIsDrop && !entity.onGround) {
        setSneak(bot, false);
        setJump(bot, false);
        const predX = pos.x + vel.x * AIR_LEAD;
        const predZ = pos.z + vel.z * AIR_LEAD;
        let ex = tx - predX;
        let ez = tz - predZ;
        // 段差の縁を抜け切る前に後ろへ戻ろうとしない。
        const eAlong = ex * dx + ez * dz;
        if (along < -0.15 && eAlong < 0) {
          ex -= eAlong * dx;
          ez -= eAlong * dz;
        }
        if (Math.hypot(ex, ez) > 0.04) {
          lookYaw(bot, Math.atan2(-ex, -ez));
          bot.setControlState("forward", true);
        } else {
          bot.setControlState("forward", false);
        }
        return;
      }

      // 3. 下りの段差を踏み出す前（しゃがまずにゆっくり縁を越える）
      if (curIsDrop && entity.onGround && pos.y > check.footY + 0.25) {
        setSneak(bot, false);
        setJump(bot, false);
        const velAlong = vel.x * dx + vel.z * dz;
        const aimX = dx !== 0 ? tx : tx;
        const aimZ = dz !== 0 ? tz : tz;
        lookYaw(bot, Math.atan2(-(aimX - pos.x), -(aimZ - pos.z)));
        bot.setControlState("forward", velAlong < 0.11);
        return;
      }

      // 4. 通常の地上移動（平地・ハーフブロック・1段上り）
      const needJump =
        curIsJumpClimb &&
        pos.y < check.footY - 0.15 &&
        entity.onGround &&
        (Boolean(entity.isCollidedHorizontally) || (along >= -0.95 && along <= -0.35));
      setJump(bot, needJump);

      if (curIsJumpClimb && !entity.onGround) {
        // 1段上りのジャンプ中はしゃがまない。飛びすぎないように中央へ向ける。
        setSneak(bot, false);
        if (flowThrough) {
          const aimX = dx !== 0 ? pos.x + dx * 0.45 : tx;
          const aimZ = dz !== 0 ? pos.z + dz * 0.45 : tz;
          lookYaw(bot, Math.atan2(-(aimX - pos.x), -(aimZ - pos.z)));
          bot.setControlState("forward", true);
        } else {
          const predX = pos.x + vel.x * 3.5;
          const predZ = pos.z + vel.z * 3.5;
          const ex = tx - predX;
          const ez = tz - predZ;
          if (pos.y < check.footY - 0.05 && along < -0.2) {
            lookYaw(bot, Math.atan2(-(tx - pos.x), -(tz - pos.z)));
            bot.setControlState("forward", true);
          } else if (Math.hypot(ex, ez) > 0.06) {
            lookYaw(bot, Math.atan2(-ex, -ez));
            bot.setControlState("forward", true);
          } else {
            bot.setControlState("forward", false);
          }
        }
        return;
      }

      if (flowThrough) {
        setSneak(bot, false);
        if (Math.abs(lateral) <= 0.004) {
          lookYaw(bot, dirYaw);
        } else {
          const aimX = dx !== 0 ? pos.x + dx * 0.45 : tx;
          const aimZ = dz !== 0 ? pos.z + dz * 0.45 : tz;
          lookYaw(bot, Math.atan2(-(aimX - pos.x), -(aimZ - pos.z)));
        }
        bot.setControlState("forward", true);
        return;
      }

      // 止まる / 曲がる / 扉の前 / 下りの手前の精密制御
      if (curIsJumpClimb && pos.y < check.footY - 0.15) {
        // まだ段差の下にいる間はしゃがまずに進んで跳ぶ。
        setSneak(bot, false);
        lookYaw(bot, Math.atan2(-(tx - pos.x), -(tz - pos.z)));
        bot.setControlState("forward", true);
        return;
      }

      const stopTol = isLast ? 0.12 : nextStepNeedsPrecise ? 0.06 : nextStepBlocked ? 0.15 : 0.1;
      drivePreciseOnGround(tx, tz, stopTol);
    };

    bot.on("physicsTick", onTick);
    bot.on("death", onDeath);
    bot.on("health", onHealth);
    bot.on("end", onEnd);
  });
}
