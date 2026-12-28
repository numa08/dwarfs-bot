#!/bin/sh
# サブエージェントtool-implementerの操作だけを、guard-implementer.tsで判定する。
# このhookはすべてのセッションで動くので、関係のない操作は、miseやNode.jsを使わずにここで通す。
# 判定に失敗したときは、終了コード2で操作を止める。
input=$(cat)
case "$input" in
  *tool-implementer*) ;;
  *) exit 0 ;;
esac

cd "$(dirname "$0")/../.." || exit 2
if command -v mise >/dev/null 2>&1; then
  printf '%s' "$input" | mise exec -- node scripts/hooks/guard-implementer.ts || exit 2
else
  printf '%s' "$input" | node scripts/hooks/guard-implementer.ts || exit 2
fi
