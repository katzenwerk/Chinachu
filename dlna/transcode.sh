#!/bin/sh
# Gerbera の [トランスコード] で使う変換。H.264 の TS にして渡す（PS3 で確認した形）。
# $1=入力 $2=出力 $3=開始秒 $4=全体のビットレート
# 変換済みファイルはキーフレームの間隔が長いので、手前のキーフレームから始める
case "$1" in *.ts|*.m2ts) seek= ;; *) seek=-noaccurate_seek ;; esac
gpu=/dev/dri/renderD128
common="-b:v 8M -maxrate 8M -bufsize 8M -g 12 -bf 0"
if [ -r "$gpu" ] && [ -w "$gpu" ]; then
  # GPU（VAAPI）。GPU で読めない映像は CPU で読む
  exec nice -n 15 ffmpeg -nostdin -loglevel error -init_hw_device vaapi=gpu:$gpu -filter_hw_device gpu -hwaccel vaapi -hwaccel_device gpu -hwaccel_output_format vaapi \
    $seek -ss "$3" -i "$1" -map 0:v:0 -map '0:a:0?' -vf 'format=nv12|vaapi,hwupload,deinterlace_vaapi=auto=1,scale_vaapi=format=nv12' \
    -c:v h264_vaapi -profile:v high -level 41 -rc_mode CBR $common -sei timing -bsf:v h264_metadata=aud=insert \
    -c:a ac3 -b:a 256k -copyts -muxrate "$4" -f mpegts -y "$2"
fi
# GPU を使えないときは CPU で変換する
exec nice -n 15 ffmpeg -nostdin -loglevel error $seek -ss "$3" -i "$1" -map 0:v:0 -map '0:a:0?' -vf 'yadif=deint=interlaced,format=yuv420p' \
  -c:v libx264 -preset veryfast -profile:v high -level 41 $common -bsf:v h264_metadata=aud=insert \
  -c:a ac3 -b:a 256k -copyts -muxrate "$4" -f mpegts -y "$2"
