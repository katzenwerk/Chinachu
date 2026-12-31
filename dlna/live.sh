#!/bin/sh
# Gerbera の「ライブ」で使う。Mirakurun から放送を受けて渡す。
# $1=局ファイル（「順番 サービスID 種類 局名.chlive」） $2=出力 $3=h264 なら変換する
id=${1##*/}; id=${id#* }; id=${id%% *}
live() { exec curl -sfN -A 'Chinachu (Gerbera)' "$@" __MIRAKURUN__/services/"$id"'/stream?decode=1'; }
[ "$3" = h264 ] || live -o "$2"
gpu=/dev/dri/renderD128
input="-analyzeduration 1000000 -i pipe:0 -map 0:v:0 -map 0:a:0?"
video="-profile:v high -level 41 -b:v 8M -maxrate 8M -bufsize 8M -g 12 -bf 0 -bsf:v h264_metadata=aud=insert"
output="-c:a ac3 -b:a 256k -muxrate 10000000 -f mpegts"
if [ -r "$gpu" ] && [ -w "$gpu" ]; then
  live | exec nice -n 15 ffmpeg -loglevel error -init_hw_device vaapi=gpu:$gpu -filter_hw_device gpu -hwaccel vaapi -hwaccel_device gpu -hwaccel_output_format vaapi \
    $input -vf 'format=nv12|vaapi,hwupload,deinterlace_vaapi=auto=1,scale_vaapi=format=nv12' -c:v h264_vaapi -rc_mode CBR -sei timing $video $output -y "$2"
else
  # GPU を使えないときは CPU で変換する
  live | exec nice -n 15 ffmpeg -loglevel error $input -vf 'yadif=deint=interlaced,format=yuv420p' -c:v libx264 -preset veryfast $video $output -y "$2"
fi
