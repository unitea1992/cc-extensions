# 変更履歴

このマーケットプレイスのプラグインの版ごとの変更です。
プラグインの版はそろえて上げます。
版の上げ方は [CONTRIBUTING.md の「版の管理」](CONTRIBUTING.md#版の管理) を参照してください。

## 0.5.6

- `opencode` の未追跡ファイル読み込みを `lstat` と `O_NOFOLLOW` / `O_NONBLOCK` ベースの上限付き読み込みへ改め、シンボリックリンク・非通常ファイルおよび `.env` 系ファイル（`.env.example` を除く）をスキップするようにした（#25）。
- `opencode`・`pi`・`dsh` の共有 `/tmp` フォールバック状態ディレクトリを POSIX 環境で UID ごとに分離し（権限 `0700`、状態・ジョブ・ログファイルは `0600`）、フォールバックルートの所有者・権限・非シンボリックリンク検証と、ジョブ削除時の `job.id` 検証・`logFile` 閉じ込めを追加した（#25）。
- フォールバックの `/tmp` 状態ディレクトリ名が UID 付きに変更されたため、旧版でフォールバック配下に作成された未完了ジョブは新版の `status` / `cancel` からは見えなくなる。
- `opencode` の読み取り専用シェル拒否パターンに `;`・`&`・`|`・改行・`<(` を追加した（#25）。
- `typescript7-lsp` は中身を変えず、共通の版だけを上げた。

## 0.5.5

- Orca運用終了に伴い、Orca worker起動に専用化された `decision-router` をMarketplaceとリポジトリから削除。版管理ツールとテストの対象一覧も現行4プラグインに合わせて更新。

## 0.5.3

- `decision-router` の切り詰め上限を `DECISION_ROUTER_MAX_TASK_TOKENS` で変えられるようにした（64〜4096、既定 357）。上限は Dispatch の同一性にも含めるので、上げたあとの再実行は前の判定を使い回さず判定し直す。llama.cpp は d1 の質問を 1 バッチで読むため、`-b`/`-ub` を 8192 に上げたサーバーでは長い指示書もそのまま判定できる。既定値は在庫のままのサーバー（`-ub` 512）でも動くよう 357 を保つ。範囲外・非整数の値は無視して既定に戻し、上限を緩めない。実測（`-b`/`-ub` 8192、実際の `d1-route` の電文）: 全体 806 トークン 1.35 秒、1206 2.09 秒、1708 3.13 秒、2006 3.87 秒。フックの 4 秒予算に tokenizer の往復と GPU の混雑分を残し、1200 トークンまでを推奨する。
- 他のプラグインは中身を変えず、共通の版だけを上げた。

## 0.5.2

- `decision-router` の判定入力を、ローカル d1 で実測した物理バッチ 512 トークン（4096 文脈より手前。`d1-route` の前置きとテンプレート・質問文で 131 トークンを使う）に合わせ、ローカル tokenizer で測って最大 357 トークンに収めるようにした。3000 文字の日本語は従来 HTTP 500 で fail-open していた。文字数ではなく実測トークンで切り、先頭と末尾を残して途中を省く。切り詰め時は `input_truncated=true` と途中未評価を明示し、`risk=low` は `medium` として返す。tokenizer に届かないときは UTF-8 バイト数で保守的に切る。64KB 超・非ファイル・読取失敗の `--spec-file` は `input_incomplete=true` として同様に扱う。
- 判定に使う全文を本番・デプロイ・課金・削除・秘密などの高リスク語で決定的に走査し、該当時は `risk=high`・`effort=high` に引き上げる床を足した。長い指示書の途中で落ちた条件を低リスクと断定しない。
- 判定の取得に失敗したときは助言を出さず `systemMessage` で fail-open を表示する。CLI 未導入時は従来どおり何も表示しない。
- 同じ name・spec パスでも指示書の内容や title/reason が変わった Dispatch は別判定にし、30 分キャッシュが古い助言を流用しないようにした。モデル・effort だけを替えた再試行は従来どおり同じ判定を使う。
- プロバイダー応答は `kind`・`suggested_agent`・`effort`・`risk` を検証し、その4項目だけをキャッシュするようにした。`suggested_agent` は `pi`・`codex`・`claude` に限定し、入力本文・秘密・余分なフィールドは保存しない。契約に合わない応答は fail-open にする。引用符内の `;`・`|`・`&&` はコマンド区切りとして扱わず、引用されたコマンド置換も実行しない。
- 他のプラグインは中身を変えず、共通の版だけを上げた。

## 0.5.1

- Claude Codeの新規Orca Dispatch直前にローカル判断モデルへ問い合わせる `decision-router` プラグインを追加。Bashの`orca-worker-start`を検知し、最初の起動を一度停止して分類・effort・リスクの助言を返す。同一Dispatchの再試行はキャッシュで通す。モデル停止・異常時は従来どおり続行する。
- 既存の4プラグインは内容を変更せず、マーケットプレイスの共通版数だけ更新。

## 0.5.0

- DSH（DeepSeek Harness）を Claude Code から呼ぶ `dsh` プラグインを追加した（#18）。`/dsh:rescue`、`/dsh:status`、`/dsh:result`、`/dsh:cancel`、`/dsh:setup` を収録している。ジョブごとに `dst run --json` を起動し、モデルと推論量（effort）は同梱のパッチが `DSH_LAUNCH_PROVIDER` / `DSH_LAUNCH_MODEL` / `DSH_LAUNCH_EFFORT` 環境変数から渡す。読み取り専用（`--permission-mode read-only`）、再開（`--session-id`）、バックグラウンド実行、実行時間の上限（`--timeout`）に対応する。
- `dsh` プラグインのレビュー指摘を直した（#18）。ジョブ記録の50件上限と取り消し墓標の掃除が動くようにし、SessionEnd フックを cancel と同じ「印を先に付けてから pid を読む」順に揃え、`DSH_COMPANION_BIN` で名前を変えたランナーも止まるようにジョブに起動コマンド名を記録した。`--permission-mode` と `--write`/`--read-only` の併用をエラーにし、DSH がない環境では `/dsh:rescue` が空ではなく stderr のエラー（`/dsh:setup` の案内）を返すようにした。
- `opencode`・`pi`・`typescript7-lsp` の中身は変わらない。版をそろえて管理するため、版だけを上げた。

## 0.4.2

- 読み取り専用の実行でも Web 検索を使えるようにした（#17）。Pi は `--tools read,grep,find,ls` をやめて `--exclude-tools edit,write,bash,powershell` で書き換えとコマンドの道具だけを外し、OpenCode は `webfetch`・`websearch` を許す。`pi-rescue`・`opencode-rescue` は、書き換えのない調べものも書き込みありで流す。

## 0.4.1

- `pi-rescue` サブエージェントの指示文にあったモデル名の例を、一般的な `openai/gpt-5.5` に替えた（#14）。動作は変わらない。

## 0.4.0

- Pi を Claude Code から呼ぶ `pi` プラグインを追加した。`/pi:rescue`、`/pi:status`、`/pi:result`、`/pi:cancel`、`/pi:setup` を収録している。`pi --print --mode json` をジョブごとに起動し、書き込みあり・読み取り専用（`read,grep,find,ls` のみ）、再開、バックグラウンド実行、無出力タイムアウトに対応する。Pi には権限の仕組みがないので、作業ディレクトリの外にも書ける。
- `opencode` の `task` と `/opencode:rescue` に `--auto` を追加した。書き込みありの作業で、OpenCode の設定が明示的に拒否していない権限確認を自動で許可する。付けなければ従来どおり、作業ディレクトリの外への書き込みは確認が必要な操作として拒否される。読み取り専用の実行では何も変わらない。

## 0.3.0

- TypeScript 7 で動く TypeScript の言語サーバーを使う `typescript7-lsp` プラグインを追加した。`tsc --lsp --stdio` を起動し、ワークスペースの TypeScript 7 以上を優先して使う。標準の `typescript-lsp` が TypeScript 7 で「tsserver.js が無い」と言って終了する問題を避けられる。
- `opencode` プラグインの中身は変わらない。版をそろえて管理するため、版だけを上げた。

## 0.2.1

- `/opencode:status` の表で、セルの文字に含まれる `\` を先にエスケープし、`\|` が表の区切りとして解釈されて列がずれないようにした。

## 0.2.0

- OpenCode の専用サーバーが起動の途中で固まったら、45秒で止めて最大3回まで起動し直すようにした（#7）。
- OpenCode が何も出力しないまま `--idle-timeout`（既定600秒）が過ぎたら、実行を止めて理由付きの失敗として返すようにした。`/opencode:rescue` と `task` に `--idle-timeout` を追加した（#7）。
- `/opencode:setup` が、`--model` を省略したときに使うモデルを表示するようにした（#6）。
- レビュー結果の JSON にモデルが `$schema` キーを書き足しても、スキーマ違反の警告を出さないようにした（#5）。

## 0.1.0

- 最初の版。`/opencode:review`、`/opencode:adversarial-review`、`/opencode:rescue`、`/opencode:status`、`/opencode:result`、`/opencode:cancel`、`/opencode:setup` を収録。
