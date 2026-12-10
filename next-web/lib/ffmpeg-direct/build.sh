#!/usr/bin/env bash
set -euo pipefail

decoder_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
build_root="${CHINACHU_FFMPEG_BUILD_ROOT:-$HOME/mpeg2-direct-build}"
ffmpeg_version=7.1.5
emscripten_version=4.0.23
ffmpeg_url="https://ffmpeg.org/releases/ffmpeg-${ffmpeg_version}.tar.xz"
ffmpeg_sha256=de668509caf9e35e3cd162473441fdb29538c6d96ed080292b3cf9e6fc5d558f
emsdk_url="https://github.com/emscripten-core/emsdk/tree/${emscripten_version}"
ffmpeg_archive="$build_root/ffmpeg-${ffmpeg_version}.tar.xz"
ffmpeg_source="$build_root/ffmpeg-${ffmpeg_version}"

if ! command -v emcc >/dev/null; then
    sdk_env="$build_root/emsdk-${emscripten_version}/emsdk_env.sh"
    if [[ -f "$sdk_env" ]]; then
        # Load the project-local SDK for this process only.
        source "$sdk_env"
    fi
fi
for tool in emcc em++ emar emranlib em-config make curl tar xz sha256sum; do
    if ! command -v "$tool" >/dev/null; then
        printf '不足しているツール: %s。next-web/sample/mpeg2-direct-poc/README.md の導入手順を参照してください。\n' "$tool" >&2
        exit 1
    fi
done
mkdir -p "$build_root"
export LC_ALL=C
export EM_CACHE="$build_root/emscripten-cache-${emscripten_version}"
emcc_version=$(emcc --version)
emcc_first_line=${emcc_version%%$'\n'*}
if [[ "$emcc_first_line" != *" $emscripten_version "* ]]; then
    printf 'Emscripten %s が必要です。検出: %s\n' "$emscripten_version" "$emcc_first_line" >&2
    exit 1
fi
llvm_root=$(em-config LLVM_ROOT)
if [[ ! -x "$llvm_root/llvm-nm" ]]; then
    printf 'Emscripten SDK の llvm-nm が見つかりません。\n' >&2
    exit 1
fi
export PATH="$llvm_root:$PATH"
emscripten_root=$(dirname "$(readlink -f "$(command -v emcc)")")

work=$(mktemp -d "$build_root/ffmpeg-wasm.XXXXXXXX")
export TMPDIR="$work"
if [[ ! -f "$ffmpeg_archive" ]]; then
    curl --fail --location --retry 2 --output "$work/ffmpeg.tar.xz" "$ffmpeg_url"
    printf '%s  %s\n' "$ffmpeg_sha256" "$work/ffmpeg.tar.xz" | sha256sum --check
    mv "$work/ffmpeg.tar.xz" "$ffmpeg_archive"
fi
printf '%s  %s\n' "$ffmpeg_sha256" "$ffmpeg_archive" | sha256sum --check
if [[ ! -f "$ffmpeg_source/configure" ]]; then
    tar -xJf "$ffmpeg_archive" -C "$build_root"
fi
cd "$work"

ffmpeg_flags=(
    --enable-cross-compile --target-os=none --arch=wasm32
    --cc=emcc --cxx=em++ --ld=emcc --ar=emar --ranlib=emranlib --nm=llvm-nm
    --disable-autodetect --disable-everything --disable-programs --disable-doc
    --disable-avdevice --disable-avfilter --disable-swscale --disable-postproc
    --disable-network --disable-gpl --disable-version3 --disable-nonfree
    --disable-pthreads --disable-w32threads --disable-os2threads
    --disable-asm --disable-inline-asm --disable-runtime-cpudetect
    --enable-lto
    --disable-stripping --disable-debug --disable-shared --enable-static
    --disable-iconv --disable-zlib --disable-bzlib --disable-lzma
    --enable-avformat --enable-avcodec --enable-avutil --enable-swresample
    --enable-demuxer=mpegts --enable-decoder=mpeg2video,aac,aac_latm
    --enable-parser=mpegvideo,aac,aac_latm
)
"$ffmpeg_source/configure" "${ffmpeg_flags[@]}"
make -j "${JOBS:-4}"     libavformat/libavformat.a libavcodec/libavcodec.a     libswresample/libswresample.a libavutil/libavutil.a

link_flags=(
    -O3 -flto -g1 --no-entry
    -sMODULARIZE=1 -sEXPORT_NAME=createMpeg2Decoder -sENVIRONMENT=worker
    -sFILESYSTEM=0 -sINCOMING_MODULE_JS_API=wasmBinary,printErr
    -sASYNCIFY=1 -sASYNCIFY_STACK_SIZE=131072 -sSTACK_SIZE=1048576
    -sASYNCIFY_IMPORTS=read_ts
    -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=50331648 -sMAXIMUM_MEMORY=134217728
    -sEXPORTED_FUNCTIONS=_player_open,_player_close,_player_demux,_player_state,_player_audio,_player_video,_player_next_video_time,_player_packet_seconds,_player_packet_bytes,_player_video_ms,_player_video_seconds,_player_first_video_pts,_player_video_diagnostics,_player_reset_video,_player_video_pid
    -sEXPORTED_RUNTIME_METHODS=ccall,HEAPU8,HEAPF32
)
emcc "${link_flags[@]}"     -I"$ffmpeg_source" -I"$work" "$decoder_dir/decoder.c"     libavformat/libavformat.a libavcodec/libavcodec.a     libswresample/libswresample.a libavutil/libavutil.a     -lm -o decoder-module.js
sed -i '${/^$/d;}' decoder-module.js
mv decoder-module.wasm decoder.wasm

{
    printf 'FFmpeg: %s (%s)\n' "$ffmpeg_version" "$ffmpeg_url"
    printf 'Emscripten: %s (%s)\n' "$emcc_first_line" "$emsdk_url"
    printf 'FFmpeg configure:'
    printf ' %q' "${ffmpeg_flags[@]}"
    printf '\nFFmpeg effective flags:\n'
    sed -n '/^CFLAGS=/p; /^LDFLAGS=/p' ffbuild/config.mak
    printf '\nWASM link flags:'
    printf ' %q' "${link_flags[@]}"
    printf '\n'
    (cd "$build_root" && sha256sum "${ffmpeg_archive##*/}")
    sha256sum decoder-module.js decoder.wasm
} > BUILD.txt
cp "$ffmpeg_source/COPYING.LGPLv2.1" COPYING.LGPLv2.1
{
    printf 'Emscripten SDK %s\n\n' "$emscripten_version"
    for license in LICENSE system/lib/libc/musl/COPYRIGHT system/lib/compiler-rt/LICENSE.TXT; do
        printf '\n--- %s ---\n\n' "$license"
        sed 's/[[:blank:]]*$//' "$emscripten_root/$license"
    done
} > NOTICE.emscripten.txt
for artifact in decoder-module.js decoder.wasm BUILD.txt COPYING.LGPLv2.1 NOTICE.emscripten.txt; do
    install -m 0644 "$artifact" "$decoder_dir/$artifact"
done
printf '生成済みファイル: %s\n' "$decoder_dir"
