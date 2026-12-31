# `.homecms.yml` 移行ガイド

既存の `static/admin/config.yml` は互換読み込みできますが、新しい機能はリポジトリ直下の `.homecms.yml` を基準にします。新規サイトや複数サイト構成では、`.homecms.yml` への移行を推奨します。

## 移行の考え方

`static/admin/config.yml` は「CMSの管理画面用の静的ファイル」としてサイト内に置かれていました。`.homecms.yml` は「HomeCMSが読むサイト設定」としてリポジトリ直下に置き、Hugo / Eleventy どちらでも同じ場所から読みます。

| 旧設定 | 新設定 | 備考 |
|---|---|---|
| `collections` | `content.collections` | collection定義はほぼそのまま移せます |
| `collections[].folder` | `content.collections[].folder` | リポジトリルート基準。通常は `content/posts` や `src/posts` |
| `collections[].path` | `content.collections[].path` | `{{slug}}` などの変数を使う場合、同名fieldが必要 |
| `collections[].format` | `content.collections[].frontmatter` | `yaml-frontmatter` は `yaml` に寄せます |
| `media_folder` | `media.folder` | リポジトリルート基準。例: `static/images` |
| `public_folder` / `public_path` | `media.public_path` | Markdownへ挿入する公開URL。例: `/images` |
| なし | `preview.url_field` | 旧ローカルpreview互換。本文/デプロイプpreviewでは使用しません |

## 手順

1. 対象サイトのリポジトリ直下に `.homecms.yml` を作成する
2. 旧 `collections` を `content.collections` へ移す
3. `media_folder` / `public_folder` を `media.folder` / `media.public_path` へ移す
4. `path` テンプレートで使う変数が `fields` に含まれているか確認する
5. CMSを起動し、`/admin/api/config` の `_cms.warnings` とサイドバーのwarningを確認する
6. 問題がなければ旧 `static/admin/config.yml` を削除する

## 例

旧 `static/admin/config.yml`:

```yaml
media_folder: static/images
public_folder: /images
collections:
  - name: posts
    label: Posts
    folder: content/posts
    path: "{{slug}}"
    format: yaml-frontmatter
    fields:
      - { name: slug, label: Slug, widget: string }
      - { name: title, label: Title, widget: string }
      - { name: body, label: Body, widget: markdown }
```

新 `.homecms.yml`:

```yaml
version: 1

content:
  collections:
    - name: posts
      label: Posts
      folder: content/posts
      path: "{{slug}}"
      frontmatter: yaml
      fields:
        - { name: slug, label: Slug, widget: string }
        - { name: title, label: Title, widget: string }
        - { name: permalink, label: Permalink, widget: string }
        - { name: body, label: Body, widget: markdown }

media:
  folder: static/images
  public_path: /images

```

## 複数サイトでの注意点

Site Registryを使う場合、`.homecms.yml` は各サイトの `repo_path` 直下に置きます。`folder` や `media.folder` はそのサイトのリポジトリルート基準です。

```yaml
default_site: techblog
sites:
  - id: techblog
    repo_path: D:/sites/techblog
    content_dir: content

  - id: docs
    repo_path: D:/sites/docs
    generator: eleventy
    content_dir: src
```

この例では、`docs` サイトの新規 `.homecms.yml` では `src/posts` のように、そのサイトの `content_dir` 配下を明示することを推奨します。

一方、既存の legacy config から移行する場合、`folder: content/posts` のような旧Hugo前提の値は互換処理で `src/posts` として扱われます。そのため、動作している既存設定を急いで書き換える必要はありません。新しく設定を書く場合や、互換挙動に依存したくない場合は、現在の `content_dir` に合わせた `folder` へ整理してください。

## 移行後の確認

最低限、次を確認してください。

- 記事一覧が表示される
- 新規作成時に期待したパスへ `.md` が作られる
- front matterのlabelやwidgetが維持されている
- static media uploadの保存先と挿入URLが期待通り
- 本文プレビューでMarkdown、front matter、relative imageが安全に表示される
- provider設定サイトでは明示操作だけで`cms-preview/<draft-id>`が更新される
- `_cms.warnings` が空配列 `[]` になる、または残ったwarningの理由を説明できる

## 公開方法の変更

既存の PR 運用を続ける場合、設定変更は不要です。直接公開に切り替える場合は次の手順で設定します。

1. 対象リポジトリの `GIT_REMOTE`（既定 `origin`）と `GIT_BRANCH`（既定 `main`）、ログインユーザーの push 権限、ブランチ保護を確認します。PR 必須のブランチでは PR 方式を維持してください。
2. CMS 管理者が `SITES_CONFIG_PATH` で指定する [Site Registry](configuration.md#sites_config_path) の対象サイトにだけ、下記の `publish` 設定を追加します。`.homecms.yml` には追加しません。環境変数だけで運用していた場合は、現在のサイト ID、リポジトリ、ジェネレーター、各ディレクトリ、プレビューなどの設定を Site Registry に移してから切り替えます。
3. CMS 再起動後、Publish の確認画面でサイト、ブランチ、公開方法、変更範囲を確認します。Save と AutoSave は引き続きローカル保存です。直接公開で push が拒否された場合、PR への自動切り替えはありません。Git への反映後は外部のデプロイ結果も確認してください。

```yaml
default_site: blog
sites:
  - id: blog
    repo_path: /data/repos/blog
    generator: hugo
    publish:
      mode: direct
```

直接公開サイトで記事をローカル削除しても、公開確認をキャンセルした場合や push が失敗した場合は未公開の削除として一覧に残ります。サイドバーから本番への削除公開を再試行するか、本番のHEADから記事そのものを復元できます（削除前の未公開編集や削除済みメディアは復元対象ではありません）。push成功後にローカル同期が必要と表示された場合は、再pushせず同期状態を確認してください。

以降の公開を PR 方式に戻すには、対象サイトの `publish.mode` を `pull_request` に変更して CMS を再起動します。公開済みのコミットはそのまま残ります。旧バージョンへ戻す際は未知のキーによる起動エラーを避けるため、先に `publish` 項目を削除してください。
