# slop-verify

`/code-review` の指摘を、そのまま渡さずに差し止めます。実行できる検証役のサブエージェントが、指摘ごとに「事象が起きるか」と「実害があるか」を確かめます。確かめた結果だけを、新しいメッセージで届けます。

## インストール

Claude Code のプロンプトで、次のコマンドを実行します。

```
/plugin install slop-verify --marketplace shuntacurosu/shuntacurosu-plugins
```

## 用意するもの

- Node.js 20 以上と npm が PATH にあること。検証の準備と点検を Node で行います。
- git。検証役は、作業ツリーの写し（git worktree）の中で作業します。
- Python のプロジェクトでは、リポジトリの `.venv`。検証役はその Python を使います。
- Windows では PowerShell 7（`pwsh`）。検証役のコマンドを、Microsoft MXC のサンドボックスの中で実行します。
- Linux では bash と bubblewrap（`bwrap`）。検証役のコマンドを、MXC のサンドボックス（bubblewrap）の中で実行します。

最初の検証のときに、`@microsoft/mxc-sdk` をプラグインのデータのフォルダへ `npm install` します（約 90 MB、Windows と Linux）。

## 使い方

1. 対話のセッションで `/code-review` を実行します。
2. レビューが終わると、指摘の代わりに「検証しています」という知らせが届きます。
3. 検証が終わると、報告が新しいメッセージで届きます。検証には 20〜40 分ほどかかります。

報告は 4 つの節に分かれます。

| 節 | 意味 |
|---|---|
| 証明された Important | 利用者に見える実害を、公開 API で再現した。直す対象 |
| Important（実害未証明・実行環境） | 実行環境の理由で再現できないが、コードから失敗が決まる |
| 未証明・契約不明 | 正当な使い方かどうかが文書から決まらない。人が判断する |
| Nit | 見送ってよい |

`/slop-verify-findings <指摘の JSON>` を使うと、`/code-review` を経ずに、手元の指摘を検証役へ渡せます。

検証の基準は [policy/REVIEW.md](policy/REVIEW.md) にあります。

## リポジトリごとの設定

検証役の環境は、検証するリポジトリから自動で決まります。変えたいときは、リポジトリに `.claude/slop-verify.json` を置きます。どの項目も省略できます。

| 項目 | 既定 |
|---|---|
| `python` | リポジトリの `.venv` の Python |
| `pythonpath` | `src` があれば `src`、なければリポジトリの直下 |
| `copyIgnored` | `pythonpath` の下で git が無視している `.py`（生成された `_version.py` など）。写しにコピーする |
| `submodules` | `.gitmodules` があれば、写しで submodule を初期化する |
| `rules` | 検証役に守らせる文の配列。例: `["ext/ の submodule は変更しない。"]` |
| `sandboxReadonly` | サンドボックスの中で読ませるフォルダの配列 |

## 環境変数

| 変数 | 意味 |
|---|---|
| `SLOP_VERIFY_MODEL` | 検証役のモデル。既定は `opus` |
| `SLOP_VERIFY_EFFORT` | 検証役の effort。既定は `xhigh` |
| `SLOP_VERIFY_MAX_TURNS` | 検証役の最大ターン数。既定は 400 |
| `SLOP_VERIFY_POLICY` | 検証基準のファイル。既定は `policy/REVIEW.md` |
| `SLOP_VERIFY_OFF=1` | 何もしない |

## 検証役にできること

- 検証役は、作業ツリーの写しの中で作業します。写しには、未コミットの変更も入ります。
- 検証役のコマンドは、Windows では PowerShell、Linux では Bash で、MXC のサンドボックスの中で動きます。
  - 書けるのは写しの中だけです。Linux では、写しの外（`/tmp` を含む）への書き込みはエラーにならず、コマンドが終わると消えます。
  - ネットワークは使えません。
  - 環境変数は、許可したものだけが渡ります。
  - timeout を過ぎると、コマンドが起こした子のプロセスまで止めます。
- Windows では Bash ツールは使えません。使おうとすると、PowerShell で実行するよう案内します。
- Read・Write・Edit・Grep・Glob で写しの外を指すと、拒否します。
- 点検では、元の checkout が検証の前後で変わっていないかを確かめます。

## 記録の場所

検証ごとの記録は、プラグインのデータのフォルダの `runs/<id>/` に残ります。

| ファイル | 中身 |
|---|---|
| `delivery.md` | セッションに届けた文 |
| `report.md`・`verdicts.json` | 検証役の報告書と、指摘ごとの判定 |
| `work/` | 検証役が書いたスクリプトと出力 |
| `run.json` | コミット、検証基準の版、費用、時間、点検の結果、状態（`ok`・`invalid`・`failed`） |

## 知っておくこと

- 対話のセッションでだけ動きます。`claude -p` では動きません。
- MXC のサンドボックスは Windows と Linux で使えます。macOS では、検証役は Bash をサンドボックスなしで使います（macOS では試していません）。書き込みは、点検の前後の比較で見つけます。
- Linux でサンドボックスを使えないとき（bubblewrap がない、名前空間を作れないなど）も、サンドボックスなしで動きます。報告の 1 行目に「サンドボックス: なし」と出て、理由は `run.json` の `sandbox.reason` にあります。
- Docker の中では、既定の seccomp のままだと bubblewrap が名前空間を作れません。`--security-opt seccomp=unconfined` か、`clone`・`unshare`・`mount`・`umount2`・`pivot_root` を許す seccomp のプロファイルを指定します。root 以外のユーザー（`--user`）と `--init` もすすめます。確かめた設定は [llm-slop-research の notes/linux-sandbox](https://github.com/shuntacurosu/llm-slop-research/tree/main/notes/linux-sandbox) にあります。
- 検証役は、元のリポジトリの `.git` を読めます。コミット済みの内容と ref は見えます。
- 費用は、検証の間のセッション全体の費用の増分です。指摘 20 件ほどで 5 USD 前後でした。
- 前のセッションで終わらなかった検証は、次のセッションの開始時に「未検証」として届けます。120 分を過ぎた検証も、結果を待たずに「未検証」として届けます。

このプラグインは [llm-slop-research](https://github.com/shuntacurosu/llm-slop-research) の実験 E5・E8 で作りました。
