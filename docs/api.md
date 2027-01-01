# Chinachu thorn API

外部のアプリやスクリプトから Chinachu を使うための説明です。番組表・予約・ルール・録画の取得と操作、映像の取り出しができます。

- [基本](#基本)
- [ログイン認証](#ログイン認証)
- [番組のデータ](#番組のデータ)
- [番組表](#番組表)
- [予約](#予約)
- [ルール](#ルール)
- [録画中](#録画中)
- [録画結果](#録画結果)
- [映像の取り出し](#映像の取り出し)
- [状態](#状態)
- [全 API の一覧](#全-api-の一覧)

⚠️ の付いた操作は、録画の中止やファイルの削除など、元に戻せないものです。確認なしですぐに実行されます。

## 基本

アドレスは `http://（サーバー）:20772/api/（名前）.（形式）` です。ポートは設定の `wuiOpenPort` で変わります。以下の例では、サーバーを `192.168.0.10` としています。

```bash
curl http://192.168.0.10:20772/api/reserves.json
```

- 末尾の形式（`.json`・`.m2ts` など）は必ず付けます。付けないと `415` になります。
- 時刻は、すべてミリ秒の UNIX 時刻です。
- `POST`・`PUT` の本文は JSON で送ります。
- `PUT`・`DELETE` を送れないときは、`?_method=PUT` のように付けて代わりにできます。`GET` でも実行されるので、このアドレスをリンクやブックマークにしないでください。

### 応答の番号

| 番号 | 意味 |
|---|---|
| `200`・`201`・`202` | 成功。`202` は受け付けただけで、処理はこれから |
| `400` | 渡した値が正しくない |
| `401`・`403` | ログインしていない、または接続が許可されていない |
| `404` | 対象が見つからない |
| `405`・`415` | その操作、またはその形式に対応していない |
| `409` | 今の状態ではできない（予約済み、録画中など） |
| `410` | 録画のファイルがない |
| `428` | ルールの指定が足りない（[ルール](#ルール)を参照） |
| `500`・`503` | サーバー側の失敗。`503` は、少し待つとできることがある |

## ログイン認証

WUI のログイン認証が無効（初期の状態）なら、そのまま使えます。有効なときは、次の順で使います。

**1. ログインして Cookie を保存する。** ユーザー名は `admin` です。

```bash
curl -c cookie.txt -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"（パスワード）"}' \
  http://192.168.0.10:20772/api/auth/login.json
```

二段階認証を使っていると `totpRequired` と `challengeId` が返るので、続けてコードを送ります。

```bash
curl -c cookie.txt -H 'Content-Type: application/json' \
  -d '{"challengeId":"（返ってきた値）","code":"123456"}' \
  http://192.168.0.10:20772/api/auth/totp.json
```

**2. Cookie を付けて使う。** 取得だけなら、これで使えます。

```bash
curl -b cookie.txt http://192.168.0.10:20772/api/reserves.json
```

**3. 変更する操作には `X-Chinachu-CSRF` も付ける。** 値は `auth/status.json` の `csrfToken` です。

```bash
curl -b cookie.txt http://192.168.0.10:20772/api/auth/status.json
curl -b cookie.txt -X PUT -H 'X-Chinachu-CSRF: （csrfToken）' \
  http://192.168.0.10:20772/api/program/abc123.json
```

- ログインは12時間で切れます。WUI を再起動したときも、ログインし直してください。
- パスワードや認証コードを5回間違えると、しばらくログインできなくなります。

## 番組のデータ

番組表・予約・録画は、どれも同じ形の番組を返します。

```json
{
  "id": "abc123",
  "title": "サンプル劇場",
  "fullTitle": "サンプル劇場 #3「はじまりの朝」[字]",
  "subTitle": "はじまりの朝",
  "episode": 3,
  "category": "anime",
  "flags": ["字"],
  "start": 1798729200000,
  "end": 1798731000000,
  "seconds": 1800,
  "detail": "番組の説明",
  "description": "番組の短い説明",
  "extra": { "出演者": "…" },
  "channel": {
    "type": "GR", "channel": "27", "name": "サンプルテレビ",
    "id": "ch001", "sid": 1024, "nid": 32736, "hasLogoData": true, "n": 0
  }
}
```

| 項目 | 内容 |
|---|---|
| `id` | 番組の番号。予約や録画の指定に使う |
| `fullTitle` | 放送局が付けた題名のまま |
| `title`・`subTitle`・`episode` | 題名から読み取ったもの。話数が分からないときは `null` |
| `category` | `anime`・`cinema`・`documentary`・`drama`・`etc`・`hobby`・`information`・`music`・`news`・`sports`・`theater`・`variety`・`welfare` |
| `flags` | 題名に付いた印。`新`・`終`・`再`・`字` など |
| `channel.type` | `GR`（地デジ）・`BS`・`CS`・`SKY` |
| `channel.id` | チャンネルの番号。`schedule`・`channel` の指定に使う |

予約と録画には、次の項目も付きます。ここにない項目は、変わることがあります。

| 項目 | 内容 |
|---|---|
| `isManualReserved` | 手動の予約なら `true` |
| `isConflict` | チューナーが足りないと `true` |
| `isSkip` | スキップした予約なら `true` |
| `ruleUid` | 予約したルールの番号 |
| `recorded` | 録画ファイルの場所（サーバーの中） |
| `savedTsAnalysis.result` | 録画後の TS 解析の結果。`ccErrorEvents` がドロップの数。解析していなければ項目がない |
| `mirakurunDrop` | 録画中に Mirakurun が数えたドロップ。目安として使う |

## 番組表

| 操作 | アドレス | 内容 |
|---|---|---|
| GET | `schedule.json` | 全チャンネルの番組表。チャンネルごとに `programs` が付く |
| GET | `schedule/（チャンネル）.json` | 1つのチャンネルの番組表 |
| GET | `schedule/（チャンネル）/programs.json` | 1つのチャンネルの番組だけ |
| GET | `schedule/（チャンネル）/broadcasting.json` | 1つのチャンネルの放送中の番組 |
| GET | `schedule/programs.json` | 全チャンネルの番組を1つの配列で |
| GET | `schedule/broadcasting.json` | 放送中の番組 |
| GET | `program/（番組）.json` | 1つの番組 |
| GET | `channel/（チャンネル）/logo.png` | 局のロゴ |

`schedule.json` は大きいので、続けて取るときは `If-None-Match` に前回の `ETag` を付けてください。変わっていなければ `304` だけが返ります。

放送中の番組名を並べる例（`jq` が必要）：

```bash
curl -s http://192.168.0.10:20772/api/schedule/broadcasting.json \
  | jq -r '.[] | .channel.name + "  " + .title'
```

## 予約

| 操作 | アドレス | 内容 |
|---|---|---|
| GET | `reserves.json` | 予約の一覧 |
| GET | `reserves/（番組）.json` | 1つの予約 |
| PUT | `program/（番組）.json` | 番組表の番組を手動で予約する |
| DELETE | `reserves/（番組）.json` | 手動の予約を取り消す |
| PUT | `reserves/（番組）/skip.json` | ルールの予約をスキップする |
| PUT | `reserves/（番組）/unskip.json` | スキップをやめる |

```bash
curl -X PUT http://192.168.0.10:20772/api/program/abc123.json
```

- 成功すると `{}` が返ります。
- すでに予約されている番組の予約は `409` です。
- ルールの予約は `DELETE` できません（`409`）。`skip` を使ってください。

### 予約の計算

| 操作 | アドレス | 内容 |
|---|---|---|
| GET | `scheduler.json` | 前回の計算の結果。`time`・`reserves`・`conflicts`（競合） |
| GET | `scheduler.txt` | 前回の計算の記録 |
| PUT | `scheduler.json` | 番組表を更新し、予約を計算し直す。終わるまで応答が返らない。すでに実行中なら `409` |
| PUT | `scheduler/force.json` | 計算を始めさせ、終わりを待たずに `202` を返す |

## ルール

| 操作 | アドレス | 内容 |
|---|---|---|
| GET | `rules.json` | ルールの一覧 |
| GET | `rules/（順番）.json` | 1つのルール。順番は一覧の並びで、0から数える |
| POST | `rules.json` | ルールを足し、予約に反映する |
| PUT | `rules/（順番）.json` | ルールを書き換える |
| PUT | `rules/（順番）/enable.json`・`disable.json` | 有効・無効を切り替える |
| DELETE | `rules/（順番）.json` | ⚠️ ルールを消す |

**書き換え・切り替え・削除では、`X-Chinachu-Rule-Uid` にそのルールの `ruleUid` を付けます。** 付けないと `428` になります。対象はこの `ruleUid` で決まり、アドレスの順番は使われません。順番がずれて、別のルールを変えてしまうのを防ぐためです。

ルールを足す例：

```bash
curl -X POST -H 'Content-Type: application/json' \
  -d '{"types":["GR","BS"],"categories":["anime"],"reserve_titles":["サンプル劇場"]}' \
  http://192.168.0.10:20772/api/rules.json
```

返ってくるのは足したルールです。`reservationUpdate.success` が `false` のときも、ルール自体は足されています。もう一度 `POST` すると二重になるので、`PUT scheduler.json` で計算し直してください。

無効にする例：

```bash
curl -X PUT -H 'X-Chinachu-Rule-Uid: （ruleUid）' \
  http://192.168.0.10:20772/api/rules/0/disable.json
```

`PUT` での書き換えは丸ごとの置き換えです。変えない項目も、`GET` で取ったものをそのまま送ってください。本文には `Content-Type: application/json` が必要です。

### ルールの項目

書いた条件をすべて満たす番組を予約します。

| 項目 | 内容 |
|---|---|
| `types` | 放送波。`["GR","BS"]` など |
| `channels`・`ignore_channels` | 対象・除外するチャンネル。`channel.id`、`channel.channel`、`GR_1024`（放送波_sid）のどれか |
| `sid` | サービス ID |
| `categories` | ジャンル。1つだけなら `category` でもよい |
| `reserve_titles`・`ignore_titles` | 題名に含む・含まない言葉。正規表現として扱う |
| `reserve_titles_mode` | `or`（どれかを含む、初期値）か `and`（すべて含む） |
| `reserve_descriptions`・`ignore_descriptions` | 番組の説明に含む・含まない言葉。正規表現として扱う |
| `reserve_flags`・`ignore_flags` | 対象・除外する印。`["再"]` など |
| `hour` | 時間帯。`{"start":18,"end":24}` |
| `duration` | 長さ（秒）。`{"min":600,"max":3600}`。片方だけでもよい |
| `isDisabled` | `true` なら無効 |
| `recordingHandoffProtected` | `true` なら優先保護 |
| `skipRecorded` | `true` なら、録画済みの話を予約しない |

## 録画中

| 操作 | アドレス | 内容 |
|---|---|---|
| GET | `recording.json` | 録画中の番組の一覧 |
| GET | `recording/（番組）.json` | 1つの録画中の番組 |
| GET | `recording/（番組）/preview.jpg` | 今の場面の絵。`png` と、文字にした `txt` もある |
| DELETE | `recording/（番組）.json` | ⚠️ 録画を中止する。そこまでのファイルは残る。ルールの予約なら、その番組はスキップになる |

## 録画結果

| 操作 | アドレス | 内容 |
|---|---|---|
| GET | `recorded.json` | 録画結果の一覧。`?start=…&end=…` を付けると、その期間の録画だけ |
| GET | `recorded/（録画）.json` | 1つの録画。ファイルがないものは `isRemoved` が `true` |
| GET | `recorded/（録画）/file.json` | ファイルの大きさや日時 |
| GET | `recorded/（録画）/thumbnail.jpg` | 作成済みのサムネイル。まだなければ `404` |
| POST | `recorded/（録画）/thumbnail.json` | サムネイルを作る |
| GET | `recorded/（録画）/preview.jpg` | 好きな場面の絵。`?pos=600` で600秒の場面、`?size=640x360` で大きさ |
| DELETE | `recorded/（録画）.json` | ⚠️ 録画のファイルを消し、一覧からも外す |
| DELETE | `recorded/（録画）/file.json` | ⚠️ 上と同じ |
| PUT | `recorded.json` | ⚠️ ファイルが見つからない録画を、すべて一覧から外す。**外付けの HDD がつながっていないと、その中の録画もすべて外れます** |

削除すると、結果が JSON で返ります。

```json
{ "status": "complete", "code": null, "fileDeleted": true, "message": "…" }
```

`status` が `partial` のときは、ファイルは消えたものの一覧の更新に失敗しています。もう一度削除しないで、サーバーのログを確かめてください。

## 映像の取り出し

| 操作 | アドレス | 内容 |
|---|---|---|
| GET | `recorded/（録画）/file.m2ts` | 録画のファイルをそのまま |
| GET | `recorded/（録画）/watch.（形式）` | 録画を再生する |
| GET | `recording/（番組）/watch.（形式）` | 録画中の番組の、今の映像 |
| GET | `channel/（チャンネル）/watch.（形式）` | ライブ。チューナーを1つ使う |

`watch` の形式は次の3つです。

| 形式 | 内容 |
|---|---|
| `m2ts` | 放送そのままの TS |
| `mp4` | サーバーで H.264 に変換しながら送る（トランスコード） |
| `xspf` | VLC などで開くための再生リスト。`?prefix=` に、`watch` の手前までのアドレスを付ける |

録画を保存する例：

```bash
curl -o sample.m2ts http://192.168.0.10:20772/api/recorded/abc123/file.m2ts
```

ライブを VLC で見る例：

```bash
vlc http://192.168.0.10:20772/api/channel/ch001/watch.m2ts
```

再生リストを保存する例：

```bash
curl -o live.xspf 'http://192.168.0.10:20772/api/channel/ch001/watch.xspf?prefix=http://192.168.0.10:20772/api/channel/ch001/'
```

`watch` には、次の値を付けられます。`m2ts` でも、映像か音声の形式を指定すると変換になります。

| 値 | 内容 | 例 |
|---|---|---|
| `ss` | 始める位置（秒）。録画だけ | `ss=600` |
| `t` | 長さ（秒）。録画だけ | `t=60` |
| `s` | 大きさ | `s=1280x720` |
| `c:v`・`c:a` | 映像・音声の形式 | `c:v=h264` |
| `b:v`・`b:a` | 映像・音声のビットレート | `b:v=3m`、`b:a=128k` |
| `r` | 1秒のコマ数 | `r=30` |
| `ar` | 音声のサンプリング周波数 | `ar=48000` |

ログイン認証が有効だと、VLC などのプレイヤーからは開けないことがあります。プレイヤーが Cookie を送らないためです。

## 状態

| 操作 | アドレス | 内容 |
|---|---|---|
| GET | `status.json` | 動作の状態。`operator.alive` が `false` なら、録画を担当する Operator が動いていない |
| GET | `storage.json` | 録画先ごとの空き容量（バイト）。`storages` の `available`・`total`。確認できていないときは `null` |
| GET | `tuners.json` | チューナーの一覧 |
| GET | `clock.json` | サーバーの時刻と、放送の時刻とのずれ |
| GET | `log/（名前）.txt` | ログ。名前は `operator`・`scheduler`・`wui`・`mirakurun` |

## 全 API の一覧

上で説明していないものは、WUI の画面用です。予告なく変わることがあります。`:id` などは、番組や録画の番号に置き換えます。

| アドレス | 操作 | 形式 |
|---|---|---|
| `channel/:chid/preview` | GET | jpg |
| `channel/:chid/watch` | GET | xspf・m2ts・mp4 |
| `channel/:chid/watch-hls` | GET | json |
| `channel/:chid/watch-hls/:session` | DELETE | json |
| `channel/:chid/watch-hls/:session/:asset` | GET・HEAD | m3u8・mp4・m4s・ts |
| `channel/:chid/logo` | GET | png |
| `cleaner` | GET | json |
| `cleaner/scan` | POST | json |
| `cleaner/apply` | POST | json |
| `clock` | GET | json |
| `config` | GET・PUT | json |
| `diagnostics` | GET | json |
| `drama-dictionary` | GET | json |
| `gerbera` | GET | json |
| `library` | GET | json |
| `library/summary` | GET | json |
| `library/files` | GET | json |
| `library/detail` | GET | json |
| `library/episodes` | GET | json |
| `library/frame` | GET | jpg |
| `library/:id/series` | GET | json |
| `library/:id/maintenance` | GET・POST | json |
| `library/:id/ledger` | DELETE | json |
| `library/:id/file` | GET | mp4 |
| `library/:id/thumbnail` | GET | jpg |
| `library/:id/chapters` | GET | json |
| `library/:id/watch` | GET・HEAD | mp4 |
| `library/:id/watch-hls` | GET | json |
| `library/:id/watch-hls/:session` | DELETE | json |
| `library/:id/watch-hls/:session/:asset` | GET・HEAD | m3u8・mp4・m4s・ts |
| `log/:name` | GET | txt |
| `log/:name/stream` | GET | txt |
| `log/history` | GET | json |
| `match` | GET | json |
| `notification-events` | GET | json |
| `notification` | GET・PUT・POST | json |
| `program/:id` | GET・PUT | json |
| `recorded-batch` | POST | json |
| `recorded-deletion` | GET・POST | json |
| `recorded-folder-import` | GET・POST | json |
| `recorded-folder` | GET・POST | json |
| `recorded` | GET・PUT | json |
| `recorded/:id` | GET・DELETE | json |
| `recorded/:id/file` | GET・DELETE | json・m2ts |
| `recorded/:id/preview` | GET | png・jpg・txt |
| `recorded/:id/maintenance` | GET・POST | json |
| `recorded/:id/ledger` | GET・DELETE | json |
| `recorded/:id/analysis` | POST | json |
| `recorded/:id/thumbnail` | GET・POST | jpg・json |
| `recorded/:id/watch` | GET・HEAD | mp4・xspf・m2ts |
| `recorded/:id/watch-hls` | GET | json |
| `recorded/:id/watch-hls/:session` | DELETE | json |
| `recorded/:id/watch-hls/:session/:asset` | GET・HEAD | m3u8・mp4・m4s・ts |
| `recorded/auto-analysis` | GET・POST | json |
| `recording-history` | GET | json |
| `recording` | GET | json |
| `recording/:id` | GET・DELETE | json |
| `recording/:id/preview` | GET | png・jpg・txt |
| `recording/:id/chase` | GET | json・m2ts |
| `recording/:id/chase-hls` | GET | json |
| `recording/:id/watch` | GET | xspf・m2ts・mp4 |
| `release` | GET | json |
| `reserves` | GET | json |
| `reserves/:id` | GET・DELETE | json |
| `reserves/:id/:action` | PUT | json |
| `rules` | GET・POST | json |
| `rules/:num` | GET・PUT・DELETE | json |
| `rules/destination` | PUT | json |
| `rules/:num/:action` | PUT | json |
| `schedule` | HEAD・GET | json |
| `schedule/:chid` | GET | json |
| `schedule/programs` | GET | json |
| `schedule/broadcasting` | GET | json |
| `schedule/:chid/programs` | GET | json |
| `schedule/:chid/broadcasting` | GET | json |
| `scheduler` | GET・PUT | json・txt |
| `scheduler/force` | PUT | json |
| `series` | GET | json |
| `series/dictionary` | GET | json |
| `series/search` | GET | json |
| `series/preview` | POST | json |
| `series/mp4-override` | POST | json |
| `series/override` | POST・DELETE | json |
| `series/override-bulk` | POST | json |
| `series/work-rule` | DELETE | json |
| `series/hidden` | POST | json |
| `series/rename` | POST | json |
| `series/overview` | GET | json |
| `series/detail` | GET | json |
| `series/attention` | GET | json |
| `series/event` | GET | json |
| `series/events` | POST | json |
| `series/repeats` | GET | json |
| `series/status` | GET | json |
| `series/local` | GET・POST・DELETE | json |
| `service-control` | GET | json |
| `service-control/:target` | POST | json |
| `status` | GET | json |
| `storage` | GET | json |
| `storage/smart` | POST | json |
| `storage/refresh` | POST | json |
| `transcode/check` | POST | json |
| `tuners` | GET | json |
| `wui-alive` | GET | json |
| `wui-config` | GET・PUT | json |
| `auth/…` | GET・POST | json |
