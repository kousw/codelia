# サンドボックスとコマンド承認

[English guide](./command-approval.md)

Codelia では、**実行後にどこまで触れるか**をサンドボックス（`/sandbox`）で選び、**隔離モードで起動前に確認するか**を Auto approve（`/auto-approve`）で決める。通常起動は `workspace-write` と **Ask**（明示確認）の組み合わせ。`full-access` では OS 隔離を外し、明示的な `deny` ルール以外を確認なしで実行する（Auto approve 設定は無効）。

![隔離モードでは Auto approve で確認なし起動、full-access では deny 以外を即時実行](./assets/approval-flow.ja.svg)

## 全体像（まずここだけ）

| サンドボックス (`/sandbox`) | シェルの OS 隔離 | 組み込み編集 (`write`/`edit`/`apply_patch`) | 承認の動き (`/auto-approve`) | 子エージェント (`task_spawn`) |
| --- | --- | --- | --- | --- |
| `readonly` | 読取可・一時領域のみ書込・直接通信遮断（`network_allow_domains` で宛先限定プロキシ可） | 不可 | **Ask**（既定）: 未許可コマンド・外部ツールを確認。<br>**Auto**: 隔離内の親シェルを確認・モデル呼び出しゼロで起動（明示 `network_allow_domains` はグローバル事前許可対象を除き人へ確認）。 | `readonly` のまま |
| `workspace-write` *（既定）* | 作業ツリー＋一時領域に書込（macOS はローカル Git 可）・直接通信遮断（`network_allow_domains` で宛先限定プロキシ可） | 作業ツリー内を許可（保護パスは読取専用） | **Ask**（既定）: 未許可コマンド・外部ツールを確認。<br>**Auto**: 隔離内の親シェルを確認・モデル呼び出しゼロで起動。昇格・外部書込・非ワイルドカード通信許可は審査モデルへ。 | `workspace-write`（または `readonly`） |
| `full-access` | **なし**（ログインユーザーのファイル・通信権限） | 作業ツリー外も含め通常ファイルを編集可（Codelia 認証・明示 `protected_paths` のみ保護） | シェル・組み込みツール・MCP とも **明示 `deny` とハード上限以外は確認なし**。**Auto approve 設定は無効。** | 共有作業ツリーの子は `full-access` 継承（確認なし）。隔離 worktree・`readonly` の子は隔離範囲を保ったまま確認なし。 |

### 審査モデル（Review model）が実際に呼ばれる場面

| 操作 | 審査モデルを呼ぶ？ | 実際の挙動 |
| --- | --- | --- |
| 隔離モード + **Auto** での通常コマンド（`bun test`、`cargo build` 等） | **呼ばない** | 確認画面も LLM 呼び出しもゼロでそのまま起動する |
| **`full-access`** でのすべてのコマンド・ツール | **呼ばない** | 明示 `permissions.deny` とハード上限に当たらない限り即実行する |
| `additional_write_roots`（作業外や `~/.*` の既存ディレクトリへの追加書込） | **呼ぶ**（Auto + 審査モデル有効時） | グローバル審査モデルが審査し、拒否・保留・Off 時は人へ確認 |
| `network_allow_domains`（隔離シェルでの宛先限定 HTTP/HTTPS 通信） | **呼ぶ**（`workspace-write` + Auto + 審査モデル有効・解析済み非破壊・非ワイルドカード・グローバル事前許可外） | 起動ごとのループバック HTTP/HTTPS `CONNECT` プロキシ経由で通信（ファイル・認証隔離は維持）。`readonly`・破壊的・ワイルドカード・拒否時は人へ確認 |
| `workspace-write` からの単発 `escalation: "unsandboxed"` | **呼ぶ**（Auto + 審査モデル有効・非破壊・`protected_paths` なし時） | グローバル審査モデルが審査（作業内の読み取り検査可）。拒否・保留・エラー時は人へ確認 |
| 確認画面の **Always allow…** | **呼ぶ**（審査モデルが Off でないとき） | 再利用ルールの候補を提案し、人の確認後に保存 |

## サンドボックスを選ぶ

| モード | シェルとその子プロセスの実効範囲 |
| --- | --- |
| `readonly` | 通常のローカルファイルを参照できる。作業ツリーは読み取り専用。実行用の一時領域を利用できる。直接通信は遮断 |
| `workspace-write`（旧 `trusted`） | 指定した作業ツリーと一時領域に書き込める。通常のローカルファイルはツリー外も参照できる。Codelia の認証情報の読み書きと権限設定への書き込み、外部への直接通信を制限する |
| `full-access` | **OS サンドボックスを外す。** 明示的な `deny` ルールと強制ゲート以外の操作（シェル・組み込みツール・MCP・子エージェント等）を確認なしで実行し、Auto approve 設定は無効になる。起動したシェルと子孫はログインユーザーのファイル・ネットワーク権限で動き、認証ファイルや Codelia の設定にもアクセスし得る（OS 隔離がないためシェルの `deny` はベストエフォート）。組み込みファイルツールもワークスペース外の通常ファイルを編集可能（Codelia 認証と明示 `protected_paths` のみ保護）。管理者への昇格は行わない。隔離 worktree や `readonly` の子エージェントは隔離範囲を維持しつつ確認なしで動き、隔離モードからの単発昇格は従来の承認を維持 |

```sh
codelia --sandbox-mode readonly
codelia --sandbox-mode workspace-write
codelia --sandbox-mode full-access
```

### サンドボックス内で宛先を絞って HTTP/HTTPS 通信する

`curl` やパッケージレジストリ・API 呼び出しなど、ファイルシステム・認証情報・`protected_paths` の隔離を保ったまま特定の公開ドメインへ HTTP/HTTPS 通信したいだけのコマンドでは、`escalation: "unsandboxed"` の代わりに親シェルから `network_allow_domains` を指定できる。

- **起動ごとのループバックプロキシ**: オフラインのコマンドにはプロキシを起動せず、グローバル設定を暗黙付与もしない。対応バックエンド（macOS Seatbelt / MXC、および `slirp4netns` とファイアウォール基盤が使える Linux MXC Bubblewrap。Linux gVisor と Windows は安全側で拒否）で `network_allow_domains` が明示要求・承認された場合だけ、その実行限りのループバック HTTP/HTTPS `CONNECT` プロキシを起動し、直接通信は遮断したままにする。
- **防御ルール**: 完全一致またはサブドメインワイルドカード（`*.example.com`）と `shell.network.deny_domains` を照合し、プライベート／ループバック／リンクローカル／メタデータ IP への接続拒否、DNS 解決結果の IP ピニング、HTTPS `CONNECT` 時の TLS ClientHello SNI 検証、ホップバイホップヘッダ除去を行い、プロキシ内部で `3xx` リダイレクトを自動追従しない（リダイレクト先も許可リストに含まれる必要がある）。IP リテラル・ローカル／内部ホスト名・共有ホスティングの広域ワイルドカード（`*.github.io`、`*.amazonaws.com` 等）・子エージェントからの要求・`escalation: "unsandboxed"` との併用は確認前に拒否する。
- **承認とグローバル設定**: 検証済みのユーザー所有グローバル [`shell.network`](./reference/config.md#shell)（`allow_domains` / `deny_domains`。リポジトリの `.codelia/config.json` では無視される）は、解析済み・非破壊・非ワイルドカードの明示要求を事前許可できる。それ以外は、許可済み `workspace-write` の解析済み非破壊・非ワイルドカード要求を Auto Review（有効時）へ送り、`readonly`・破壊的コマンド・ワイルドカード・明示確認モードでは人の確認を求める。

### 1 コマンドだけサンドボックスの外で実行する

`readonly` と `workspace-write` の隔離シェルは直接通信できず、認証エージェントなどホストのサービスにも接続できず、作業ツリーの外（対応環境で検証済みの linked worktree Git メタデータを除く）には書き込めない。そのため `gh` のようにログイン状態・認証ソケットや非 HTTP 通信、作業外への書き込みが必要なコマンドは隔離内（および宛先限定 HTTP/HTTPS プロキシ）では完結できない。そのような失敗のあと、エージェントは同じ手順を `escalation: "unsandboxed"` 付きで依頼できる。承認されると、そのコマンドと子孫だけがログインユーザーとして、ユーザーのファイル・認証情報・環境変数・通信を使って動く。次のコマンドには元のサンドボックスが適用される。

昇格は毎回その場で判断し、保存しない。保存済みのコマンド許可、手書きの許可、ワークスペースの Auto approve による隔離自動起動のどれでも通らない。Auto approve がオフのとき、`readonly` モード、ユーザー設定の `protected_paths` があるとき、破壊的または解析不能なコマンドでは、毎回人が **Run shell without sandbox?** ダイアログの **Run once without sandbox** で判断する。`workspace-write` で Auto approve の審査モデルが有効（かつユーザー `protected_paths` なし）のとき、解析済みで非破壊的な昇格要求は Auto Review へ送られる。審査モデルは必要に応じてプロセス内の読み取り専用ツール（非公開パスと認証情報を保護し、起動直前に TOCTOU 再検証を行う `read_file` / `list_dir` / `grep`）でワークスペース内のスクリプト等を確認でき、拒否・判定保留・失敗時は人の確認ダイアログへフォールバックする。拒否ルールは先に適用する。子エージェント、対話的な stdin、`additional_write_roots` との併用、独自のシェル基盤・承認アダプターや運用者の非公開パスを持つ SDK ホストからは昇格できない。昇格が使える環境では、隔離内で失敗したコマンドの結果に実行したサンドボックスが示され、エージェントが昇格の要否を判断できる。

作業ツリーはライブ編集される。テストが途中で失敗しても、それまでに書いた変更は残り得る。`workspace-write` で既存の通常ファイルのハードリンクを直接編集すると、ツリー外の別名からも変更が見える。読み取り専用モードでソースの変更を要求した場合は、ユーザーがコマンドを承認しても、そのモードの書き込み制限が適用される。

組み込みの編集ツールからは、作業ツリーの Git 管理データと `.codelia/` を読み取り専用にする。隔離シェルでは `.codelia/` は読み取り専用のまま、ローカル TUI ホストで未作成パスの拒否を強制できるバックエンド（現在は macOS Seatbelt / MXC）の `workspace-write` 開発用コマンドに限り、ワークスペース直下に `.git` を持つリポジトリに対する通常のローカル Git 操作（`git add`、`commit`、`switch`、`stash` など）ができる。Git ディレクトリ（逆参照を検証済みの linked worktree ではそのメタデータと作業ツリー外の共通ディレクトリ）が書き込み可能になり、親リポジトリやサブディレクトリ内の `.git` ポインタは読み取り専用のまま残る。さらに、後でサンドボックス外の Git に別の場所を参照させたりコードを実行させたりできる項目は、まだ存在しないもの・多段シンボリックリンクの中間リンクと実体・既存設定の `include.path` / `includeIf.*.path` / `core.hooksPath` の参照先も含めて読み取り専用のまま残す。対象は `config`、`config.worktree`、`hooks/`、`commondir`、`gitdir`、`objects/info/alternates`、`remotes/`、`branches/`、`modules/`、`rebase-merge/`、`rebase-apply/`、`sequencer/`、既存の linked worktree の参照ファイル・リベース状態、linked worktree 自身の `.git` ファイル。設定の構文を安全に解釈できない場合やシンボリックリンク循環がある場合は安全側へ倒し `.git` 全体を読み取り専用に保つ。これら保護項目への書き込みが必要な操作（設定変更、`git rebase`、`git push -u`、上流ブランチの設定、サブモジュール）、通信を伴う Git 操作、エージェントのソケットを使うコミット署名には昇格が要る。ブランチや履歴は対象バックエンドではサンドボックスで守られず、隔離内のコマンドでも ref を移動・削除できる。明示 opt-in のない SDK ホストや未作成パスの拒否を持たないバックエンド（現在の Linux MXC Bubblewrap / Linux gVisor）では `.git` 全体を読み取り専用のまま維持するため、ローカルのコミットにも昇格を使う。隔離シェルは TTY が必要なテストやツール向けに疑似端末を確保できる（隔離内での直接確保に加え、エージェントから `pty: true` を指定すると macOS Seatbelt / MXC および POSIX `full-access` でサンドボックス内部の `codelia-helper pty` 経由で割り当て、ファイル・通信制限を保ったまま `stderr` を `stdout` に統合する。Linux 隔離バックエンドと Windows は安全側で拒否）。macOS では隔離内で作った端末だけを読み書きでき、既存の端末には制御呼び出しだけを許す。隔離シェルの HOME はログインユーザーのもの（既存の許可の外は読み取り専用）で、`TMPDIR` と `XDG_CACHE_HOME` は専用の一時領域。Codelia 本体は管理操作に必要な状態を保存できる。

### 読ませたくないファイルを指定する

ローカルの通常ファイルはプロジェクト外も含めて原則読み取り可。ワークスペースの `.env` も、ホームにある各種ツールの設定も、名前を理由に一律に隠すことはない。ただし Codelia 自身の認証ディレクトリ（`~/.codelia/credentials/`、および `CODELIA_LAYOUT=xdg` 時の `$XDG_CONFIG_HOME/codelia/credentials/`、ならびに旧 `auth.json` / `mcp-auth.json`）は、隔離モードと組み込みファイルツールの双方で既定により読み書きから保護される。隔離時に読ませたくない他のファイル・ディレクトリはユーザー所有の `projects.json` に絶対パスで指定する。たとえば次の設定は一つのディレクトリを全プロジェクトで非公開にする。

```json
{
  "version": 1,
  "default": {
    "protected_paths": ["/example/private"]
  }
}
```

`/example/private` は実際に保護する絶対パスに置き換える。プロジェクト単位の指定は同じファイルの `projects["ワークスペースの絶対パス"].protected_paths` に加える。全体・プロジェクト・SDK ホストの指定は合算する。手で編集した後はローカル runtime を再起動して適用する。明示した `full-access` のシェルは、ローカル設定の非公開パスも含め OS 隔離を外す。SDK ホストが必須とした非公開パスは別途強制できる必要がある。ユーザー所有の設定を確認できないホストでは、そのワークスペースに適用する非公開パスがあればエラーになる。[projects.json の格納場所](../dev-docs/specs/storage-layout.md)

ホーム自体を作業場所にした場合、`workspace-write` では通常のファイルやディレクトリ（`~/Desktop`・`~/workspace` など）への書き込みを維持しつつ（Linux の MXC Bubblewrap / gVisor ではホーム直下自体は読み取り専用マウントとし、既存の通常子エントリを書き込み可能に bind するため、Linux のみ `~` 直下への新規エントリ作成には既存のサブディレクトリが必要）、直下のドットエントリ（`~/.*`、既存・新規とも）および macOS の `~/Library` は隔離シェル・組み込みファイルツールの双方で既定読み取り専用として保護する（シェル設定や `~/.npm-global`・`~/.bun`・`~/.nvm`・`~/Library/pnpm` 等のグローバルストアを含む）。組み込みの `write`/`edit` ツールはホーム直下のドットエントリを常に拒否し、シェルコマンドから既存の外部ディレクトリやホーム直下のドットディレクトリへ書き込む場合は `additional_write_roots`（既存ディレクトリ単位であり、`~/.zshrc` のような単一ファイル指定は非対象）で追加承認を求める。所有者と既定の保存先を確認できたユーザー設定からモードや非公開パスを読み込み、Auto approve やツール記憶、サンドボックスモードの変更もホーム用のワークスペース設定として保存できる（シンボリックリンクによるリダイレクトや不正な権限、別チェックアウト内の設定は拒否する）。また、プロジェクト側の `.codelia/config.json` がグローバルの `config.json` と同一ファイルを指す場合は、`global` として一度だけ読み込み、設定変更時は `global` スコープの明示を求める。

Linux の隔離シェルからホーム直下の通常のシンボリックリンクを辿って書き込む際は、リンク先の権限が適用される。リンク先が書き込み可能なワークスペース内なら追加承認は不要で、外部ディレクトリならリンク先の追加承認が必要になる。保護対象への制限も維持される。ホーム直下のドットリンクが存在しないパスを指す場合は、特定できた作成予定先も保護する。ホーム直下の保護対象だけで完結する循環リンクがあっても、通常のワークスペース書き込みは続行できる。保護リンクの解決もこの種の循環の確認もできない場合は、書き込み権限を必要とする操作が止まることがある。

### 開発ツールを見つける仕組み

Codelia を起動した環境の `PATH` をコマンドに渡す。SDK ホストは `RuntimeHostAdapters.shellPath` を指定できる。実行ファイルを固定できない場合や、`direnv` や `nix develop` で `PATH` が変わった場合は、保存済みルールの再確認が必要になる。OS 標準の場所に解決しない Homebrew や Nix のコマンドは通常の承認経路を使う。POSIX の隔離シェルはログインユーザーの `HOME`（既存の許可の外は読み取り専用、`TMPDIR` と `XDG_CACHE_HOME` は専用の一時領域）を使い、既存の `CARGO_HOME` と `RUSTUP_HOME` は同じファイル境界の下で参照できる。未設定なら起動元のホームにある既定のディレクトリを探す。`full-access` も明示された既存の絶対パスを引き継ぐ。未設定時は Rust がログインユーザーの HOME を使う。Cargo のオフラインビルドにはローカルの依存キャッシュが必要で、キャッシュ更新が必要な操作には書き込み可能な場所を指定する。

### OS ごとの実行基盤

| ホスト | 隔離モード（`readonly` / `workspace-write`） |
| --- | --- |
| macOS | 既定は Seatbelt。arm64 では `CODELIA_MAC_SHELL_BACKEND=mxc codelia` で、同じポリシーを MXC の Rust ヘルパー経由で適用できる |
| Linux | 既定は同梱の MXC Rust ヘルパー経由の Bubblewrap（`bwrap >= 0.5.0`、root 所有の `bwrap` とシステム `sh` を検証、非特権 user namespace、隔離ネットワーク、seccomp、専用 `/tmp`・`/run`、x64 / arm64）。`CODELIA_LINUX_SHELL_BACKEND=gvisor` で rootless gVisor `runsc bwrap` へ切り替え可能（未定義値は fail-closed）。読み取り範囲はシステム標準領域と既存の `/home`・`/opt`・`/srv`・`/mnt`・`/media`・`/nix/store`・`/usr/local`・`/usr/include`・`/var/cache` に限り、`/`・`/run`・`/var/run`・`/var/lib`・`/nix/var`・ホスト `/tmp` はマウントしない（`/tmp` 全体の write root 指定も拒否）。ただし `~` 配下など bind マウント内に置かれたパス名 Unix ドメインソケット（例: `~/.docker/desktop/docker.sock`、`~/.1password/agent.sock` 等）には `connect(2)` が通り得るため、遮断したい場合はソケットまたは親ディレクトリを `protected_paths` でマスクするか gVisor を選ぶ。両方式とも未作成の保護パスや必要な分離を提供できないホストでは起動を拒否する |
| Windows | ネイティブの MXC ProcessContainer を評価中。Codelia が要求する許可に加え、Windows が既存 ACL で許すファイルや IPC がある。実機で確認済みの標準構成がない間は、対応する SDK バックエンドが必要。ローカル TUI は利用できない理由を表示する |

macOS の標準ローカル `workspace-write` では、Git オブジェクトを共有する clone でもソースを編集し、開発シェルでテストできる。保護対象の Git 設定・リダイレクト用エントリは読み取り専用。共有された Git ファイル自体をシェルから既存の書き込み可能な別名で編集すると、元リポジトリにも影響する。組み込みの編集ツールは書き込み先が Git 管理データの別名なら拒否する。Linux・Windows の隔離下で新規作成・移動・削除を使うには、それぞれ対応する実行基盤が必要になる。

ローカルで MXC を選ぶには、エージェントが編集できる作業ツリーの外にヘルパーをインストールする。CLI のグローバルインストールがその一例。ツリー内の依存パッケージとしてしか見つからない場合、隔離シェルは起動前に停止する。明示した `full-access` ではローカルシェルをユーザー権限で起動する。[Windows の実機評価手順と対応状況](../dev-docs/specs/windows-mxc-qualification.md)・[Windows MXC のポリシー仕様](https://github.com/microsoft/mxc/blob/v1.1.0/docs/schema.md)

## コマンドの承認方式を選ぶ

| 承認方式 | 既存の許可に一致する操作 | 新しく要求された操作 |
| --- | --- | --- |
| 明示確認（既定） | ローカルで決定 | 起動内容を人に示して確認する。確認 UI のないクライアントでは `confirmation_required` になる場合がある |
| Auto approve（自動承認） | ローカルで決定 | 強制ルールを通れば、ローカルの親エージェントが現在の隔離内で一度起動する。確認とモデル呼び出しは発生しない |

Auto approve の既定はグローバルで **Ask** であり、ワークスペースごとの上書きとグローバル既定・審査モデルを分けて管理できる。

- **このワークスペース**（`/auto-approve` または `/auto-approve workspace`）:
  - **Ask**: このワークスペースのみ Auto approve をオフにし、未許可シェルコマンドを毎回確認する（グローバル設定や他ワークスペースは変更しない）。
  - **Auto**: このワークスペースの隔離自動起動を有効にする（昇格・追加書き込み先はグローバルの審査モデル設定に従い、保存済みの審査モデル設定を上書きしない）。
  - **Use global default**: ワークスペース上書きがある場合に表示され、上書きを解除してグローバル既定に戻す。
- **グローバル設定**（`/auto-approve global`）:
  - **Default mode…**: 個別上書きのないワークスペースに適用する既定モード（**Ask** / **Auto**）を設定する。ホームディレクトリ（`~`）は安全のためグローバル **Auto** を継承せず、常に明示的な対話選択が必要。
  - **Review model…**: Auto approve が有効な全ワークスペース共通の審査モデルを設定する。**Follow chat provider (default)**（チャットプロバイダーごとの規定モデル）、**Off (no review model)**（昇格・追加書き込み先は常に人へ確認し、ルール候補生成を含め審査モデルを呼び出さない）、または登録済みモデルの固定から選べる。

検証済み linked worktree は親ワークスペースの設定を継承し、ローカルで上書き可能。`/auto-approve status` で自動起動・適用元・審査モデルの状態を確認でき、`/auto-approve auto`（ホームディレクトリ以外）や `/auto-approve ask`（または `/auto-approve off`）でも直接切り替えられる。サンドボックスモード自体は TUI の `/sandbox [status|readonly|workspace-write|full-access]` で確認・切替でき、Auto approve は隔離サンドボックス（`readonly` / `workspace-write`）にのみ適用される（`full-access` では明示的な `deny` ルール以外を確認なしで実行するため、Auto approve 設定は隔離モードへ戻すまで効果がない）。

`readonly` と `workspace-write` の隔離内で、明示 deny とホスト上限を評価して起動する（シェルの `permissions.deny` は直接コマンド・`env`/`timeout`/`nice`/`nohup`/`command`/`builtin`/`sudo` 等の透過ラッパー・解析済み `-c` スクリプトを照合するベストエフォート判定）。通信制限は起動後も適用し、`network_allow_domains` が明示要求された場合のみ検証済みグローバル `shell.network.allow_domains`（条件を満たす非ワイルドカード要求の事前許可）、`workspace-write` の Auto Review（非破壊・非ワイルドカード）、または人の確認を経て一時プロキシを接続する。ワークスペース外やホーム直下のドットディレクトリに対する `additional_write_roots` 要求（Codelia の設定・認証ディレクトリ、実行中のインストールや MXC ランチャーと重なる範囲を除く）は、Auto approve の審査モデルが有効なら審査を経由し、無効または判定保留時は人への確認へフォールバックする。

ローカル TUI の `workspace-write` では、組み込み `apply_patch` の全対象が独立した通常の追加・更新で、既存の書き込み許可に収まれば、パッチを確認なしで適用できる。削除や移動を含む場合はパッチ全体を確認する。`dry_run` は読み取り権限でプレビューする。

### 一回の承認と保存できるルール

| エージェントの要求例 | ローカル TUI での扱い |
| --- | --- |
| `cargo test -p parser`、`npm run build`、ファイルを指定したテスト | Auto approve がオンで、現在の隔離と強制ルールを適用できれば、確認なしで一度起動する。サブディレクトリも対象 |
| `set -e; for f in a.txt b.txt; do wc -l "$f"; done` | 両ファイルへの操作が組み込みの参照許可を満たせば、確認もモデル呼び出しもゼロ。ループのキーワードは登録しない |
| `cargo test`、`npm run build`、`pytest -q` などの単純な外部コマンド | 実行ファイルと引数を確定できる隔離起動なら、利用者が確認画面でセッションまたはプロジェクトに保存できる。追加の権限を求める操作や、シェルの複合構文は対象外 |

明示確認で隔離シェルを起動する場合は、確認画面にコマンドと選択肢が出る。`D` で全文、審査理由、作業ディレクトリと権限を確認できる。**Run once** を選ぶと、その要求を元の権限で実行する。**Always allow…** を選んだ時だけ、モデルに保存ルールの候補を求める。**Skip** でそのコマンドのみ見送ってターンを継続し、**Deny and stop turn** で拒否してその場でターンを停止できる（組み込みツールや MCP ツールと共通）。

Auto approve がオフでも **Always allow…** は使える。この場合は現在のチャットのプロバイダーを使い、自動承認はオフのままになる。グローバルの審査モデルを設定している場合はその設定に従う（**Review model** を **Off** にしている場合はモデル呼び出しを行わず、完全一致ルールにフォールバックする）。候補を作るために送るのは、コマンドの語列と今回の要求を識別する ID だけ。通常の自動審査で使う会話や作業ディレクトリは含めない。

たとえば `cargo test -p parser --release` に対して、モデルが `cargo test` と任意の後続引数を提案する場合がある。runtime が元の要求と照合したルールを次の画面に表示する。そこに表示された範囲と保存先を確認して初めて保存される。モデルから候補を取得できない場合も、単一コマンドを実行条件に結び付けて安全に保存できるなら、完全一致ルールを確認画面に出す。複合シェルは、人が許可できる要求なら今回限りで実行できる。

候補を作るモデルには、実行する操作を決める語まで残すように指示する。たとえば `npm run build -- --watch` なら、スクリプト名を含む `npm run build` までが候補になる。モデルが境界を特定できない場合は完全一致を提案する。保存前の確認画面で、許可する語列と作業ディレクトリを確認できる。

確認画面で `cargo test` と任意の後続引数を許可すると、同じプロジェクト・cwd・実行条件で `cargo test --release` や `cargo test parser` にも使える。`cargo build` は別に判断する。rustup の `cargo` など、ユーザーがインストールした実行ファイルに複数のハードリンクがあっても、書き込み・非公開範囲の外にある同じディレクトリで全リンクを確認できれば、保存ルールと手書きの allow が使える。別ディレクトリにもリンクがある場合や確認できない場合は、今回の実行を通常の承認経路で判断する。候補には許可する引数の範囲を表示する。完全一致で保存済みのルールは元の範囲を保つ。以前の Bun テスト・型検査専用ルールも、元の対象と現在の実行ファイルを照合できれば再利用する。実行ファイルや `PATH` が変われば保存済みルールを再確認する。テストやビルドスクリプトの内容は次回までに変わり得る。

TUI の `/permissions list` で保存済みルールを確認し、`/permissions remove` で取り消せる。`/permissions run cargo test` は利用者自身のコマンドとして承認後に一度実行する。その場で保存したルールは、利用者が同じ条件で起動するときに使える。エージェントの起動用ルールを保存するには、エージェントからの確認画面で保存を選ぶ。

シェル解析は Bash の一部に対応する。パイプ、条件分岐、リテラルの有限ループは全体を一度に扱う。隔離下の親エージェントは、明示的な禁止ルールとホスト上限を満たせば、一部しか解析できないシェルもその隔離内で起動する。追加権限の付与は専用の確認画面で人が決める。`full-access` では Auto approve 設定は効かず、明示的な `deny` ルールと強制ゲート以外の操作（シェル・組み込みツール・MCP・子エージェント等）を審査モデルや確認なしで即時実行し、起動したシェルはログインユーザーの権限で動く。

### 手書きした許可を使う

次の `config.json` は、単独で実行する `cargo test` とその後続引数、および組み込みの `webfetch` に許可を与える。既存の同じ形式をそのまま使える。

```json
{
  "version": 1,
  "permissions": {
    "allow": [
      { "tool": "shell", "command": "cargo test" },
      { "tool": "webfetch" }
    ]
  }
}
```

| 保存場所・設定 | いつ有効になるか |
| --- | --- |
| ユーザーの `~/.codelia/config.json`（または設定した個人用パス） | ローカル runtime がユーザー所有の設定として検証して読み込んだとき |
| 共有の `.codelia/config.json`、旧 `trusted` 適用済み | 以前の明示設定の範囲でそのまま有効。追加の確認は不要 |
| 共有の `.codelia/config.json`、新しいプロジェクト | `/permissions trust` でルールと対象フォルダを確認すると有効。以後は同じプロジェクトのルール変更にも適用する |
| 共有の許可を取り消したい | `/permissions untrust` で停止する。旧 `trusted` を残していても取り消しが優先する |

`/permissions list` で信頼状態とルールを確認できる。`command` はコマンドの語列を先頭から照合するため、`cargo testcase` は例のルールに一致しない。`command_glob` ではパターンを指定できる。複合シェル全体や別の書き込み先への許可は個別に判断する。禁止ルールは共有設定の信頼前も有効。ユーザー所有のポリシーを検証して書き込める環境では、TUI から信頼を変更できる。Windows のローカル runtime は現在、状態の表示に対応する。

### ツールごとの「今後も許可」

`webfetch` など、ツールの起動だけを確認する場面では、確認画面でこのワークスペースについての許可を保存できる。個人の `projects.json` の `projects[プロジェクトの実体パス].remembered_tool_allows` に、たとえば `[{"tool":"webfetch"}]` として記録する。共有設定の信頼は必要なく、他の利用者の設定にも影響しない。`/permissions list` で一覧を確認し、`/permissions remove` で一件ずつ取り消せる。

`image_export` は出力先の書き込み権限も照合する。すでに許可された範囲ならそのまま保存できる。隔離モードでは `image_generate` と `decision` の課金を伴う呼び出しは人に確認し、`full-access` では明示 `deny` に一致しない限り確認なしで実行する。スキルの読み込みは通常そのまま通り、`skill_name` を指定した禁止は対象のスキルだけに適用される。

## 旧設定からの移行

| 旧モード | 読み込み時の扱い |
| --- | --- |
| `minimal` | `readonly` |
| `trusted` | `workspace-write`。以前に信頼した範囲で共有 `permissions.allow` も有効になる |
| `full-access` | `workspace-write` で起動し、新しい指定方法を案内する。OS 隔離を外す場合は `--sandbox-mode full-access` などで明示する |
| 未設定 | `workspace-write` |

選択の優先順位は **CLI → 環境変数 → プロジェクト個別値 → 全体既定 → 組み込み既定**。同じ層に旧指定と新指定があれば新指定を使う。CLI や環境変数の指定を変えるには再起動する。対応する GUI は、上位の指定がないとき、アイドル中にそのワークスペースの設定を変更できる。次の run から有効になる。

- `projects.json` に旧 `approval_mode: "trusted"` が保存されていれば、`--sandbox-mode workspace-write` を指定しても共有 allow の信頼は引き継がれる（明示した `trust_project_allows` が優先。なお `--approval-mode` と `CODELIA_APPROVAL_MODE` は廃止済み）。信頼のない新規プロジェクトで `workspace-write` を選んだだけでは共有 allow は有効にならず、必要な場合は `/permissions trust` を実行する。 <!-- check-docs:allow-retired-env -->
- ユーザーの `projects.json` は `projects["<プロジェクトの実体パス>"].sandbox_mode` または `default.sandbox_mode` を使う。標準は `~/.codelia/projects.json`。XDG レイアウトでは `$XDG_CONFIG_HOME/codelia/projects.json`、未指定時は `~/.config/codelia/projects.json`。リポジトリ内の設定からこの権限を引き上げることはできない。
- 例として、全体既定が旧 `minimal` でも、対象プロジェクトの旧 `trusted` が優先されて `workspace-write` になる。そのプロジェクトに新旧両方の値を残して `sandbox_mode: "readonly"` と指定すると、`readonly` を選ぶ。
- 旧 `permissions.allow` と `permissions.deny` は設定ファイルに残したまま使用できる。新しい `workspace-write` を単独で選んだ場合は、共有設定の信頼をユーザーが選ぶ。以前のテスト専用 Auto approve は、対象が広がるため設定を選び直す。

## 止まったときの見分け方

| 状況 | 確認する点 |
| --- | --- |
| `readonly` で編集が拒否される | 必要な作業範囲を確認し、書き込みが必要なら `workspace-write` で起動する |
| `sandbox_unavailable` | 選択したバックエンドが必要な保護を提供できない。対応する OS と実行基盤を確認する。隔離できない場合に自動で `full-access` に切り替えることはない |
| macOS の隔離内で通常ファイルは読めるが `git status` が失敗する | 通常のリポジトリと linked worktree では管理データを読み取り専用にして status／diff を実行できる。別途指定した非公開パスや壊れた Git 管理パスを確認する |
| テストや実装レビューを依頼した | Auto approve をオンにしたワークスペースでは、現在の隔離内で条件を満たすローカルテストを起動する |
| Auto approve を選んだのに確認画面が開く | 現在のワークスペースの設定、実効モード、追加の書き込み先や stdin などを確認する。選択したモデルの認証状態は、隔離内の自動起動とは独立して表示する |
| 審査のエラーが返り、確認画面が開かない | 有効な対話 UI があるか、要求が失効していないかを確認する。強制ルールによる拒否はその場で終了する。対話できない経路ではコマンドは未実行で、通信失敗・応答形式などの診断が返る。ファイル調査なら `read` や `read_line` で続けられる |
| `legacy_deny_rule` | `permissions.deny` に一致した（直接コマンドのほか、`env`・`timeout`・`nice`・`nohup`・`command`・`builtin`・`sudo` 等のラッパーや `-c` スクリプト内のコマンドも照合）。起動前に止まる |

[実行基盤と承認の設計仕様](../dev-docs/specs/command-approval-and-auto-review.md)・[provider と送信データ](./command-approval.md)
