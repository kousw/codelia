# npm Publish Runbook

`codelia` を npm に公開するための実運用手順です。  
このドキュメントは、現行実装（`scripts/*`, `package.json`, CI 設定）に合わせています。

## Status

- Implemented: 手動公開フロー + `npm pack` ベースの smoke 検証
  - 根拠: `scripts/release-smoke.mjs`, `.github/workflows/release-smoke.yml`
- Implemented: GitHub Actions からの全 platform npm 公開
  - 根拠: `.github/workflows/publish-npm.yml`
- Implemented: npm レジストリからのクリーンインストールを CLI の dist-tag 昇格前に検証
  - 根拠: `.github/workflows/publish-npm.yml` の `publish-ts` job
- Implemented: release tag (`vX.Y.Z`) push をトリガーにした npm 公開
  - 根拠: `.github/workflows/publish-npm.yml` (`on.push.tags`)
- Implemented: release bump commit から release 用 CI を起動し、CI チェック + release smoke 後に release tag を自動作成
  - 根拠: `.github/workflows/release-tag.yml`
- Implemented: release tag 作成後に CI から `Publish npm` と `Release standalone` を自動起動
  - 根拠: `.github/workflows/release-tag.yml` (`workflow_dispatch` 呼び出し)

## 公開対象パッケージ

### 1. Platform TUI packages（先に公開）

- `@codelia/tui-darwin-arm64`
- `@codelia/tui-darwin-x64`
- `@codelia/tui-linux-arm64`
- `@codelia/tui-linux-x64`
- `@codelia/tui-win32-x64`

### 2. TypeScript packages（依存順で公開）

1. `@codelia/config`
2. `@codelia/logger`
3. `@codelia/shared-types`
4. `@codelia/protocol`
5. `@codelia/core`
6. `@codelia/storage`
7. `@codelia/config-loader`
8. `@codelia/model-metadata`
9. `@codelia/runtime`
10. `@codelia/cli`

依存順は `scripts/release-smoke.mjs` の `packageOrder` に合わせています。

## 事前準備

1. npm へログインし、`@codelia` scope の publish 権限があることを確認する。

```sh
npm login
npm whoami
```

2. リリースするバージョンを全公開パッケージへ反映する。
3. workspace 内依存バージョンを同期する。

```sh
bun run bump:version <patch|minor|major|x.y.z>
bun run check:versions
```

`bun run bump:version patch` のように実行すると、`packages/` 配下の公開 package version と内部依存バージョンが一括更新されます。

4. ビルド成果物を作成する。

```sh
bun install
bun run build
bun run tui:build
```

## 手順

### Step 1: TUI バイナリを stage する

現在の OS/arch 向けに stage:

```sh
bun run tui:stage
```

特定ターゲット向けに stage（クロスビルド成果物を使う場合）:

```sh
bun run tui:stage -- --platform <platform> --arch <arch> \
  --source <tui-binary-path> --helper-source <helper-binary-path>
```

`darwin-arm64`、`linux-x64`、`linux-arm64` では
`--mxc-source <mxc-launcher-path>` も指定します。
`prepack` 時に `scripts/verify-tui-binary.mjs` が `bin/` の実バイナリを検証します。

### Step 2: リリース smoke を実行

```sh
bun run smoke:release
```

このコマンドは以下を検証します（公開はしません）。

- `npm pack` で tarball 作成
- 一時プロジェクトへ `npm install`
- `@codelia/cli` の `mcp list` 実行確認

### Step 3: Platform TUI packages を公開

各パッケージで実行:

```sh
cd packages/tui/<target>
npm publish --access public
```

2FA が有効なら `--otp <code>` を付けます。

### Step 4: TypeScript packages を依存順で公開

```sh
for dir in \
  packages/config \
  packages/logger \
  packages/shared-types \
  packages/protocol \
  packages/core \
  packages/storage \
  packages/config-loader \
  packages/model-metadata \
  packages/runtime \
  packages/cli
do
  (cd "$dir" && npm publish --access public)
done
```

## 公開後チェック

```sh
npm view @codelia/cli version
npm view @codelia/runtime version
```

必要に応じて、クリーン環境で以下を確認します。

```sh
npm i -g @codelia/cli
codelia --help
```

## 失敗時の扱い

- 同一バージョンの再公開はできません。`version` を上げて再実行してください。
- `@codelia/cli` は `@codelia/tui-*` を `optionalDependencies` で参照するため、`cli` 公開前に TUI package の公開完了を推奨します。

## CI 公開（GitHub Actions）

workflow: `.github/workflows/publish-npm.yml`

### 推奨フロー（tag 起点）

1. `bun run release:patch`（または minor/major）を実行する（version bump commit を push）。
2. `Release Pipeline` workflow（`.github/workflows/release-tag.yml`）が `main` の release bump commit を検知し、CI チェック（JS/TUI）と release smoke を実行する。
3. すべて成功した場合のみ、同 workflow が release tag (`vX.Y.Z`) を作成して push する。
4. 同 workflow が `Publish npm` と `Release standalone` を `workflow_dispatch` で自動起動する（`release_tag=vX.Y.Z`）。

### 事前設定

1. GitHub repository secret に `NPM_TOKEN` を設定する（`dry_run=false` の場合に必須）。
2. Repository の Actions 設定で `GITHUB_TOKEN` に write 権限を付与する（tag push / workflow dispatch に必要）。
3. 公開対象バージョンへ `package.json` 群を更新し、`bun run check:versions` を通しておく。

### 実行方法

1. 通常運用: release tag (`vX.Y.Z`) push で自動実行する（`dist_tag=latest`, `dry_run=false`）。
2. 手動運用: `workflow_dispatch` で実行する。
   - `release_tag`: 公開対象タグ（`vX.Y.Z`）を必須指定
   - `dist_tag`: 例 `latest`, `next`
   - `dry_run`: `true` なら publish を行わず `npm publish --dry-run` を実行

### CI の公開順序

1. `publish-tui` job が matrix で 5 platform package を build/stage/publish
2. `publish-ts` job が CLI の依存パッケージを先に公開し、CLI を
   バージョン別の `codelia-staging-vX.Y.Z` タグで公開する。
3. `verify-install` job が公開 npm レジストリから指定バージョンをインストールし、
   Linux x64 では CLI のバージョンと TUI バイナリを、macOS arm64 では runtime が
   依存する MXC launcher の実行を確認する。バージョン情報と tarball の反映時刻が
   ずれる場合があるため、インストールと optional binary の確認は各ランナーで最大
   20 分、毎回新しい一時ディレクトリと空の npm キャッシュを使って再試行する。
4. 両ランナーの検証に成功したら CLI に指定の dist-tag（通常は `latest`）を付け、
   対応するステージングタグを削除する。削除だけが失敗した場合、公開済みの
   配布タグは有効なため、ジョブは警告を記録する。残ったステージングタグは
   npm の権限を確認してから削除できる。

`publish-npm.yml` は tag と package version の一致を検証し、不一致時は fail-fast します。
公開後の検証が失敗した場合、CLI の配布タグは更新されません。レジストリの反映待ちで
失敗した場合は、Actions の **Re-run failed jobs**（または `gh run rerun <run-id> --failed`）で
検証と後続ジョブを再実行します。バージョンを上げたり、手動で dist-tag を付けたりする必要はありません。
指定のタグがより新しい CLI を指している場合は、そのバージョンを維持します。
`dry_run=true` では公開のドライランだけを実行します。

## Standalone 公開（GitHub Releases）

[`release-standalone.yml`](../.github/workflows/release-standalone.yml) は同じ
version tag を使います。対象は `linux-x64`、`linux-x64-baseline`、
`darwin-arm64` です。手動起動の既定値 `dry_run=true` では、
`release_tag` または `release_ref`（ブランチ・完全なコミット SHA）を使って
全対象のビルド、実機 smoke、署名と公証を試せます。`release_ref` のみを
指定した場合は CLI の package.json からアーカイブのバージョンを取得します。
署名用の secrets が登録済みの場合は、信頼できる ref で試運転してください。
公開時は `vX.Y.Z` タグと各 package.json のバージョンが一致する必要があります。
全対象のアーカイブ、集約した `SHA256SUMS`、`install.sh` を GitHub Release に追加します。

macOS の Developer ID 署名と公証を有効にするには、次の repository secrets を
すべて登録します。

- `APPLE_CERTIFICATE_P12_BASE64` と `APPLE_CERTIFICATE_PASSWORD`
- `APPLE_ID`、`APPLE_TEAM_ID`、`APPLE_APP_SPECIFIC_PASSWORD`

一式が揃うと、署名済みの companion binary のハッシュを CLI に埋め込み、
CLI 署名後に同じバイナリを ZIP にまとめて Apple に提出します。ドライランでは
全項目未設定の場合に署名と公証を省略できます。公開には一式が必要です。
リポジトリ変数 `ALLOW_UNSIGNED_MACOS=true` を明示した場合に限り、
シークレットが不足していても警告を記録して未署名で公開できます。

Standalone の失敗時は、同じ Actions run の **Re-run failed jobs**
（`gh run rerun <run-id> --failed`）だけを使って再実行します。
成功済みビルドのアーカイブを再利用し、既存の draft があれば同じ Release で
アップロードを再開します。

ビルドとインストールの仕様は [TUI distribution](specs/tui-distribution.md#34-standalone-archives-implemented)
を参照してください。
