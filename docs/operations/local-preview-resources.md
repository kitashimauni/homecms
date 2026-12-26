# Linux での Local Preview 負荷対策

Linux では CMS が 1 秒間隔で /proc のプロセスグループ別 RSS と CPU 時間を集計する。起動中のラッパーも対象で、各サイトの最新サンプルのみを保持する。通常ログは 1 分ごと、上限超過時は停止理由と計測値を直ちに記録する。本文、コマンド引数、環境変数は収集しない。

| CMS プロセスに渡す環境変数 | 既定値 | 対象 |
| --- | ---: | --- |
| HOMECMS_LOCAL_PREVIEW_RSS_MIB | 2048 | 各サイト |
| HOMECMS_LOCAL_PREVIEW_TOTAL_RSS_MIB | 2560 | 全プレビュー合計 |
| HOMECMS_LOCAL_PREVIEW_CPU_PERCENT | 250 | 各サイト、1 コアが 100 |
| HOMECMS_LOCAL_PREVIEW_TOTAL_CPU_PERCENT | 300 | 全プレビュー合計 |

値は非負整数で、0 はその判定を無効化する。Compose 利用時は対象サービスの environment に設定し、コンテナを再作成する。既定値は 4 vCPU・4 GiB 環境を想定した暫定値で実測に基づく保証はない。RSS が閾値以上、または CPU が 30 秒以上連続で閾値以上になると、対象グループを強制終了して再起動を抑止する。停止処理が失敗して残っているグループも合計に含める。リソース超過で既に停止を要求したグループは専用の処理が停止を再試行するため、新たな停止候補からは外す。個別上限の超過を優先し、合計のみの超過では候補のうち該当指標が最大のサイトを選ぶ。新規の停止要求は 1 回の計測につき最大 1 グループとする。

これはソフト監視で、メモリ予約や CPU quota ではない。短時間の急増や短命な子プロセス、別グループへ移動した子、読み取れない PID は見逃す場合がある。RSS は共有ページを重複計上し、キャッシュや CMS 本体を含む cgroup 使用量とは異なる。Linux 以外では計測しない。CMS と同一のコンテナに上限を課すだけでは CMS も停止し得る。強制分離には別ワーカーか委譲済みの cgroup が必要で、特権化や Docker ソケット共有は行わない。

## 調査と復旧

1. 未保存の編集はタブを閉じず、本文と Front Matter をローカルにも退避する。プレビューの停止で作業用コピーが削除され得る。
2. ホストで以下を確認する。PID は名前空間によって異なるので、CMS ログの PID とは同じ名前空間で照合する。ログやコマンド出力を共有する際は機密情報を除く。

   ```sh
   docker stats --no-stream
   docker compose logs --since 15m --tail 200
   vmstat 1 5
   ps -eo pid,ppid,pgid,rss,pcpu,comm --sort=-rss | head -30
   pstree -p
   ```

3. cgroup v2 が利用できる場合、対象コンテナ内の /sys/fs/cgroup で memory.current、memory.peak、memory.events、cpu.stat を確認する。oom_kill の増分と停止時刻を照合する。共有 cgroup の情報だけでは原因のプロセスは確定できない。
4. 再発時は site registry の該当サイトで preview.local_preview.enabled と always_on を false にして CMS を再起動し、通常の保存と一覧の応答を確認する。出力先の自己監視、画像処理、依存関係などを調べる。
5. 原因を取り除いてから設定を戻す。リソース停止の抑止状態は CMS プロセス内に保持され、明示 Stop で解除される。次のプレビュー要求で起動し、使用量が再上昇しないことを確認する。再起動でも抑止状態が失われるため、障害中の自動再起動の繰り返しは避ける。
