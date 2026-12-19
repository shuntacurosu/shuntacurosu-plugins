# slop-verify

`/code-review` などの読むだけのレビューが出した指摘を、実行できる検証役に渡し、検証基準に従って事象と実害を証明させる mod。
検証役は、この mod が登録したサブエージェント。指摘を検証するまでレビューの報告を差し止め、検証済みの報告を新しいメッセージで届ける。

## 準備

```
cd plugins/slop-verify
npm install            # @microsoft/mxc-sdk 0.8.0（Windows のサンドボックス。版は固定）
claude --plugin-dir <このリポジトリ>/plugins/slop-verify
```

対話のセッションで使う。`claude -p` では `agent.report` が呼ばれないので動かない。

## 流れ

1. `/code-review` のサブエージェントを、`skill.prompt`（code-review）→ `turn.start` → `turn.complete` の agentId で見分け、全件（nit を含む）を受け取る。
2. 報告が親に届く直前（`agent.report`）に、実行を `$.store` に積み、親には指摘を含まない知らせを渡す。
3. 15 秒ごとのタイマーが、実行を次の順に進める。
   1. `bin/verify-findings.mjs prepare` で準備する（写しの作成、プロンプト、サンドボックスのポリシー）。
   2. 検証役を spawn する（作業フォルダ = 写し）。
   3. 検証役の報告を `agent.report` で引き取る（consumed）。
   4. `finish` で点検し、delivery.md を書いて、写しを消す。
   5. delivery.md を新しいプロンプトとして届ける。
4. 届ける報告の節は 4 つ: 「証明された Important」「Important（実害未証明・実行環境）」「未証明・契約不明（人の判断が必要）」「Nit」。

検証役の呼び出しへの処置（`tool.call`・`tool.run`）:

- Bash ツール: 拒否し、「PowerShell ツールで実行してください」と読み替えの例を返す（Windows）。
- PowerShell の背景での実行、Git Bash・WSL の起動: 拒否して誘導する。
- Read・Write・Edit・Grep・Glob で写しの外を指すもの: 拒否する。
- PowerShell: 許可の判定（auto モード）が済んだあと、`bin/sandbox-exec.mjs` で MXC の中で実行する。サンドボックスの条件は次のとおり。
  - 書けるのは写しだけ。
  - 読めるのは Python 環境・Git・元の `.git`・pwsh。
  - ネットワークは使えない。
  - 環境変数は許可したものだけ。

回復:

- 前のセッションの実行は、止まったものとして `finish` し、未検証として届ける。
- 120 分を過ぎた実行は、待たずに未検証として届ける。
- 検証役が失敗したときは、レビューの指摘そのものを「未検証」と付けて届ける。

## 環境変数

| 変数 | 意味 |
|---|---|
| `SLOP_VERIFY_PROFILE` | profile の名前（既定は `sionna`） |
| `SLOP_VERIFY_POLICY` | 検証基準のファイル（既定は `policy/REVIEW.md`） |
| `SLOP_VERIFY_MODEL` | 検証役のモデル（既定 `opus`） |
| `SLOP_VERIFY_EFFORT` | 検証役の effort（既定 `xhigh`） |
| `SLOP_VERIFY_MAX_TURNS` | 検証役の最大ターン数（既定 400） |
| `SLOP_VERIFY_OFF=1` | 何もしない |
| `SLOP_VERIFY_CHILD=1` | 検証役のコマンドの中であることを示す（サンドボックスが付ける）。mod は何もしない |

コマンド: `/slop-verify-findings <指摘の JSON>` は、`/code-review` を経ずに指摘を検証役へ渡す（試験用）。

## ランナー（bin/verify-findings.mjs）

```
node bin/verify-findings.mjs prepare --repo <リポジトリ> --findings <指摘の JSON|-> --scope <レビュー対象の説明>
    [--rev <コミット>] [--snapshot] [--profile <名前|パス>] [--out <出力先>]
    [--venv auto|reuse|sync] [--policy <path>] [--run-id <id>]
node bin/verify-findings.mjs finish --out <出力先> [--agent-status completed|failed|stopped]
    [--cost-usd <USD>] [--reason <文>] [--keep]
```

`prepare`:

1. 指摘を読み、番号（id）を付ける。JSON ブロックを含む本文（レビューの最終出力そのもの）でもよい。
2. 検証するコミットを決める。`--snapshot` なら、未コミットの変更（未追跡のファイルを含み、ignore されたものは除く）を、一時的な index でコミットにする。利用者の index と作業ツリーには触れない。
3. profile の `tmpRoot` の下に、一時的な worktree（detached）を作る。生成物（profile の `copyIgnored`。git で無視されるが import に要るもの）を写す。
4. Python 環境を用意する。
   - `reuse`: `--repo` の `.venv` を流用し、PYTHONPATH で写しの `src` を読ませる。
   - `sync`: 写しで `uv sync` を実行する。
   - `auto`（既定）: ロックファイル（profile の `lockFiles`）が同じなら `reuse`。
5. `sandbox.json`（MXC のポリシー）と `prompt.md`（外枠 `templates/wrapper.md` と検証基準と指摘）を書く。
6. 元の checkout の状態（HEAD・ブランチ・作業ツリーの tree）を記録する。

`finish`:

1. HEAD が変わっていないこと、写しの中で出力先（`slop-exp/`）の外が変わっていないことを確かめる。
2. 元の checkout の前後を比べる。変わっていた場合、サンドボックスがあれば注意書きだけ、なければ invalid にする。
3. `verdicts.json` の形式と、全部の id に判定があることを確かめる。verdicts.json がないときは、検証役の最後の報告から判定を読む。
4. 結果を出力先に集め、`delivery.md` を書き、写しを消す（点検を通らなかったときは残す）。

## 出力

| ファイル | 中身 |
|---|---|
| `report.md` | 検証役の報告書 |
| `verdicts.json` | 指摘ごとの判定 |
| `delivery.md` | セッションに届ける文 |
| `work/` | 検証役が書いたスクリプトと出力（`work/_cmd/` は実行したコマンドの .ps1 と長い出力） |
| `findings.json`・`input.txt` | 番号を付けた入力と、受け取った本文 |
| `prompt.md` | 検証役に渡したプロンプト |
| `sandbox.json` | MXC のポリシー |
| `run.json` | 実行の記録（コミット、検証基準の版、費用、時間、点検の結果、状態） |
| `raw/commands.jsonl`・`raw/final.txt` | MXC で実行したコマンドの記録、検証役の最後の報告 |

`run.json` の `status` は `ok`（点検をすべて通った）、`invalid`（検証は終わったが点検を通らなかった）、`failed`（途中で止まった）のどれか。

## 制約

- エンジンの worktree 隔離（`isolation: "worktree"`）は使わない。mod が自分で起動したサブエージェントの隔離は、その mod の `vcs.isolate` に回ってこない（re-entry）。そのため、エンジンが元のリポジトリの中に別の写しを作ってしまうからである。
- MXC を使えるのは、今は Windows（pwsh）だけ。Linux（bubblewrap）は確かめてあるが、bash 用の実行役はまだない。使えないときは、元の checkout の前後の比較で書き込みを見つける。
- 元のリポジトリの `.git` を読めるので、コミット済みの中身と ref は検証役から見える。
- 費用は、セッション全体の費用の増分（同時に行った作業を含む）。
- 検証するのは、レビューが終わったときの作業ツリーを写したコミット。別のブランチや PR を対象にしたレビューには対応しない。
- 試験: `claude plugin test .`（`hooks/verifier-guards.test.ts`）。

## 版

- 外枠: v0.5（`templates/wrapper.md`）
- 検証基準: v0.5（`policy/REVIEW.md`。写しは `policies/REVIEW-v0.5.md`、変更履歴は `policies/CHANGELOG.md`）

試験の記録: [E5](../../experiments/E5-verify-runner/)（cli 版のランナー。削除済み）、[E8](../../experiments/E8-subagent-engine/)（サブエージェント版、cli 版との比べ）。
