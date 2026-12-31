# 提案: 目的地さがし `findBlocks`

- 日付: 2026-12-31
- 提案者: EM（頼子）、方向性はプロダクトオーナー
- 状態: プロダクトオーナー了承済み（2026-12-31、findPathと並列で進める）

## 目的

取りたい素材やベッド、扉、チェストなどを、ボットの周りから探して座標を固定する。移動はしない。見つけた座標は、ルートさがし `findPath` の目的地や、`dig` の対象として使う。

## 関数の案

```ts
export type FoundBlock = {
  /** ブロック名。minecraft:を除いたもの */
  name: string;
  x: number;
  y: number;
  z: number;
  /** ボットからの距離（ブロック） */
  distance: number;
  /** ボットから見た方向。8方向 */
  direction: Direction;
};

export function findBlocks(
  bot: Bot,
  name: string,
  options?: { maxDistance?: number; maxCount?: number },
): FoundBlock[];
```

- `name` はブロック名で、完全一致とする。`oak_log` のように指定する。部分一致や複数名の指定は最初は入れない。
- 探す範囲は、ボットがサーバーから受け取り済みの地形のうち、`maxDistance` 以内とする。既定値は仕様で決める（例: 32ブロック）。
- 結果は近い順に並べ、`maxCount` 件まで返す。同じ距離なら座標の順など、決定的な順序にする。
- 壁の向こうにあるブロックも含める。目線の範囲（見通し）での絞り込みは最初は入れない。距離と方向を返すので、LLMが判断できる。
- 見つからなければ空の配列を返す。エラーにはしない。
- ベッドや扉のような2ブロックのものは、両方のマスが結果に入りうる。重複をまとめるかどうかは仕様で決める。
- 切断されたボットではエラーを投げる。ほかのツールと同じ扱いにする。

## 合格条件の方向性

テスト用サーバーに、mineflayerで直接参加したボットを使って確かめる。地形はRCONで作る。

- 置いたブロックが、座標、距離、方向とともに近い順に返る。
- `maxDistance` の外にあるブロックは返らない。
- `maxCount` 件までしか返らない。
- ない名前では空の配列が返る。
- 同じ地形で続けて2回呼ぶと、同じ結果が返る。
- `pnpm check` と `pnpm test` に合格すること。

## 作らないもの

- ブロックの状態（向き、開閉、成長段階など）での絞り込み
- 見通しの判定
- エンティティ（プレイヤー、モブ、アイテム）の検索。これは `findEntities` として分ける
- 移動や掘ること

## 進め方とモデルの割り振り

- 仕様PR: write-spec は Claude、contract-review は Antigravity（Gemini）
- テスト＋実装PR: write-tests は Claude、implement と verify は Antigravity（Gemini）
- `findPath` と並列で進める。作業場所は分ける。
