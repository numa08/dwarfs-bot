# 提案: エンティティを探すツール `findEntities`

- 日付: 2026-12-31
- 提案者: EM（頼子）

## 目的

名前で指定したエンティティ（プレイヤー、モブ、落ちているアイテムなど）を、近い順に返すツールを `packages/bot-tools/find-entities` に作る。
目的地さがしのうち、ブロックは `findBlocks` が担う。こちらは動くものと落ちているものを担う。移動はしない。

## 関数の形（案）

```ts
export type FoundEntity = {
  name: string; // "cow"、プレイヤー名、落ちているアイテム名など。決め方は仕様で詰める
  x: number; y: number; z: number; // いるマス
  distance: number;
  direction: Direction | null; // findBlocks と同じ8方向。真上・真下・同じマスは null
};

export function findEntities(bot: Bot, name: string, options?: { maxDistance?: number; maxCount?: number }): FoundEntity[];
```

- `maxDistance` と `maxCount` の既定値と範囲は、`findBlocks` とそろえる方向で仕様で決める。
- 距離と方向の基準、同距離のときの並び順も `findBlocks` とそろえる。

## 動作（案）

- ボットが受け取っているエンティティの中から、名前が一致するものを近い順に返す。壁の向こうでも返す（`findBlocks` と同じ）。
- プレイヤーは名前で探せるようにする。モブは種類の名前で探す。落ちているアイテムは、アイテム名で探すか、まとめて返すかを仕様で決める。
- 自分自身は返さない。

## エラーにするとき（案）

- `maxDistance` や `maxCount` が範囲の外である（日本語のエラー）。
- ボットが切断されている。死亡中は `findBlocks` と同じ扱いにするか仕様で決める。
- 名前に一致するものがないときは、空の配列を返す（エラーにしない）。

## 合格条件の方向性

テスト用サーバーにモブやアイテムを置き、RCONで読んだ位置と比べて判定する。

- 置いた牛や豚が、近い順に、距離と方向つきで返る。
- 落ちているアイテムや、別のボット（プレイヤー）も探せる。
- `pnpm check` と `pnpm test` に合格すること。

## 作らないもの

- エンティティへの移動、追跡、攻撃
- 名前のあいまい検索や、種類の分類（敵か味方かなど）の判定
