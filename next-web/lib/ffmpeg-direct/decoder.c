#include <errno.h>
#include <math.h>
#include <stddef.h>
#include <stdint.h>
#include <emscripten.h>
#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/error.h>
#include <libavutil/log.h>
#include <libavutil/mem.h>
#include <libavutil/pixdesc.h>
#include <libswresample/swresample.h>

#define IO_SIZE (64 * 1024)
#define MAX_WIDTH 1920
#define MAX_HEIGHT 1088
#define MAX_SAMPLES 8192
#define VIDEO_PACKET_LIMIT 384
#define VIDEO_QUEUE_BYTES (12 * 1024 * 1024)
#define INGRESS_BYTES (4 * 1024 * 1024)
#define VIDEO_QUEUE_SECONDS 6.0

/* JS waits for bytes or a real end of input. AVIO never sees an empty
 * temporary read. Output callbacks copy data before the AVFrame is reused. */
EM_JS(int, read_ts, (uint8_t *dest, int size), {
    return Asyncify.handleSleep((wakeUp) => {
        const count = Module.readTs(dest, size);
        if (count === -2) Module.waitTs(dest, size).then(wakeUp);
        else wakeUp(count);
    });
});
EM_JS(void, report_error, (const char *operation, const char *message), {
    Module.reportError(UTF8ToString(operation), UTF8ToString(message));
});
EM_JS(void, output_video, (double pts, double duration, int width, int height,
    int sar_num, int sar_den, int colorspace, int full, int interlaced, int top,
    int cw, int ch, const uint8_t *y, const uint8_t *u, const uint8_t *v,
    int ys, int us, int vs), {
    Module.outputVideo(pts, duration, width, height, sar_num, sar_den, colorspace,
                       full, interlaced, top, cw, ch, y, u, v, ys, us, vs);
});
EM_JS(void, output_audio, (double pts, const float *left, const float *right,
    int samples, int channels, int rate), {
    Module.outputAudio(pts, left, right, samples, channels, rate);
});
EM_JS(void, output_caption, (const uint8_t *data, int size, double pts), {
    Module.outputCaption(data, size, pts);
});
EM_JS(void, announce_audio, (int pid, const char *language, int selected), {
    Module.announceAudio(pid, language ? UTF8ToString(language) : "", selected);
});

typedef struct Decoder {
    AVCodecContext *codec;
    AVStream *stream;
    int receiving, flushing, ended;
} Decoder;

typedef struct VideoPacket {
    AVPacket packet;
    size_t bytes;
    double seconds;
} VideoPacket;

static AVFormatContext *format;
static AVIOContext *input;
static AVPacket *packet;
static AVFrame *frame;
static Decoder video, audio;
static AVProgram *selected_program;
static double last_av_pts = NAN;
static AVPacket audio_packet;
static VideoPacket video_packets[VIDEO_PACKET_LIMIT];
static unsigned video_head, video_count;
static size_t video_bytes, ingress_bytes;
static double video_queued_seconds, ingress_seconds;
static int audio_pending, ingress_pending, demux_eof;
static SwrContext *resampler;
static AVChannelLayout input_layout;
static int input_rate, input_sample_format, output_channels;
static float pcm[2][MAX_SAMPLES];
static int measure;
static double video_ms, video_seconds;
static int wait_video_packet, wait_video_frame, video_errors;
static double first_video_pts = NAN;

/* Sampled once a second by the Worker when measurements are enabled. */
static double video_diagnostics[] = {NAN, NAN, NAN, NAN, NAN, NAN, 0, 0, 0, 0, 0, 0};
enum {
    FIRST_PACKET_PTS, FIRST_PACKET_DTS, FIRST_KEY_PTS, FIRST_KEY_DTS, FIRST_KEY_SEQUENCE,
    FIRST_AUDIO_PTS, WAITING_PACKETS, INVALID_SEND, INVALID_RECEIVE, CORRUPT_FRAMES,
    VIDEO_RESETS, CORRUPT_PACKETS
};
static int first_packet_seen, first_key_seen;

static int fail(const char *operation, int code)
{
    char message[AV_ERROR_MAX_STRING_SIZE];
    av_strerror(code, message, sizeof(message));
    report_error(operation, message);
    return code;
}

static int read_packet(void *opaque, uint8_t *dest, int size)
{
    (void)opaque;
    int count = read_ts(dest, size);
    if (count > 0)
        return count;
    return count == 0 ? AVERROR_EOF : AVERROR(EIO);
}

static int is_audio(const AVStream *stream)
{
    enum AVCodecID id = stream->codecpar->codec_id;
    return id == AV_CODEC_ID_AAC || id == AV_CODEC_ID_AAC_LATM;
}

static int select_streams(int video_pid)
{
    /* Prefer the first program containing both supported streams. */
    for (unsigned int i = 0; i < format->nb_programs; ++i) {
        AVProgram *program = format->programs[i];
        video.stream = audio.stream = NULL;
        for (unsigned int j = 0; j < program->nb_stream_indexes; ++j) {
            AVStream *stream = format->streams[program->stream_index[j]];
            if (!video.stream && stream->codecpar->codec_id == AV_CODEC_ID_MPEG2VIDEO &&
                (video_pid < 0 || stream->id == video_pid))
                video.stream = stream;
            if (!audio.stream && is_audio(stream))
                audio.stream = stream;
        }
        if (video.stream && audio.stream) {
            selected_program = program;
            return 0;
        }
    }
    if (format->nb_programs)
        return AVERROR_STREAM_NOT_FOUND;

    for (unsigned int i = 0; i < format->nb_streams; ++i) {
        AVStream *stream = format->streams[i];
        if (!video.stream && stream->codecpar->codec_id == AV_CODEC_ID_MPEG2VIDEO &&
            (video_pid < 0 || stream->id == video_pid))
            video.stream = stream;
        if (!audio.stream && is_audio(stream))
            audio.stream = stream;
    }
    return video.stream && audio.stream ? 0 : AVERROR_STREAM_NOT_FOUND;
}

static int in_selected_program(unsigned int index)
{
    if (!selected_program)
        return 1;
    for (unsigned int i = 0; i < selected_program->nb_stream_indexes; ++i) {
        if (selected_program->stream_index[i] == index)
            return 1;
    }
    return 0;
}

static int is_private_data(const AVStream *stream)
{
    return stream->codecpar->codec_id == AV_CODEC_ID_ARIB_CAPTION ||
           stream->codecpar->codec_tag == 0x06;
}

int player_video_pid(void)
{
    return video.stream->id;
}

static int open_decoder(Decoder *decoder)
{
    AVCodecParameters *parameters = decoder->stream->codecpar;
    const AVCodec *codec = avcodec_find_decoder(parameters->codec_id);
    if (!codec)
        return AVERROR_DECODER_NOT_FOUND;
    decoder->codec = avcodec_alloc_context3(codec);
    if (!decoder->codec)
        return AVERROR(ENOMEM);

    int result = avcodec_parameters_to_context(decoder->codec, parameters);
    if (result < 0)
        return result;
    decoder->codec->pkt_timebase = decoder->stream->time_base;
    decoder->codec->thread_count = 1;
    decoder->codec->max_pixels = MAX_WIDTH * MAX_HEIGHT;
    return avcodec_open2(decoder->codec, codec, NULL);
}

void player_close(void)
{
    swr_free(&resampler);
    av_channel_layout_uninit(&input_layout);
    avcodec_free_context(&video.codec);
    avcodec_free_context(&audio.codec);
    av_packet_free(&packet);
    av_packet_unref(&audio_packet);
    while (video_count) {
        av_packet_unref(&video_packets[video_head].packet);
        video_head = (video_head + 1) % VIDEO_PACKET_LIMIT;
        --video_count;
    }
    av_frame_free(&frame);
    avformat_close_input(&format);
    if (input)
        av_freep(&input->buffer);
    avio_context_free(&input);
    video = (Decoder){0};
    audio = (Decoder){0};
    selected_program = NULL;
    last_av_pts = NAN;
    video_head = 0;
    video_bytes = ingress_bytes = 0;
    video_queued_seconds = ingress_seconds = 0;
    audio_pending = ingress_pending = demux_eof = input_rate = 0;
    video_ms = video_seconds = 0;
}

int player_open(int decode_video, int collect_metrics, int debug, int video_pid, int audio_pid)
{
    measure = collect_metrics;
    av_log_set_level(debug ? AV_LOG_WARNING : AV_LOG_QUIET);
    av_max_alloc(24 * 1024 * 1024);
    format = avformat_alloc_context();
    packet = av_packet_alloc();
    frame = av_frame_alloc();
    uint8_t *buffer = av_malloc(IO_SIZE);
    if (buffer)
        input = avio_alloc_context(buffer, IO_SIZE, 0, NULL, read_packet, NULL, NULL);
    if (!input)
        av_free(buffer);
    if (!format || !input || !packet || !frame) {
        if (format)
            avformat_free_context(format);
        format = NULL;
        return fail("AVIO 初期化", AVERROR(ENOMEM));
    }

    format->pb = input;
    format->flags |= AVFMT_FLAG_CUSTOM_IO;
    format->probesize = 2 * 1024 * 1024;
    format->max_streams = 64;

    const AVInputFormat *ts = av_find_input_format("mpegts");
    if (!ts)
        return fail("MPEG-TS demuxer", AVERROR_DEMUXER_NOT_FOUND);
    int result = avformat_open_input(&format, NULL, ts, NULL);
    if (result < 0)
        return fail("MPEG-TS 認識", result);
    /* PMT が判明した時点で decoders を選べる。追加の解析で
     * 別サービスのデコーダーを開いたりパケットを先読みしない。 */
    result = select_streams(video_pid);
    if (result < 0)
        return fail("同一番組の MPEG-2 Video と AAC の選択", result);
    if (audio_pid >= 0) {
        for (unsigned int i = 0; i < format->nb_streams; ++i) {
            AVStream *stream = format->streams[i];
            if (stream->id == audio_pid && in_selected_program(i) && is_audio(stream)) {
                audio.stream = stream;
                break;
            }
        }
        if (audio.stream->id != audio_pid)
            return fail("指定された AAC 音声の選択", AVERROR_STREAM_NOT_FOUND);
    }
    for (unsigned int i = 0; i < format->nb_streams; ++i) {
        AVStream *stream = format->streams[i];
        const int in_program = in_selected_program(i);
        if (in_program && is_audio(stream)) {
            const AVDictionaryEntry *language = av_dict_get(stream->metadata, "language", NULL, 0);
            announce_audio(stream->id, language ? language->value : NULL, stream == audio.stream);
        }
        if (stream != audio.stream && (!decode_video || stream != video.stream) &&
            !(in_program && is_private_data(stream)))
            stream->discard = AVDISCARD_ALL;
    }
    if (decode_video) {
        wait_video_packet = wait_video_frame = 1;
        result = open_decoder(&video);
        if (result < 0)
            return fail("MPEG-2 Video 初期化", result);
    }
    result = open_decoder(&audio);
    return result < 0 ? fail("AAC 初期化", result) : 0;
}

static double frame_pts(const Decoder *decoder)
{
    int64_t pts = frame->best_effort_timestamp;
    if (pts == AV_NOPTS_VALUE)
        pts = frame->pts;
    return pts == AV_NOPTS_VALUE ? NAN : pts * av_q2d(decoder->stream->time_base);
}

static double video_duration(void)
{
    double duration = frame->duration * av_q2d(video.stream->time_base);
    if (duration > 0)
        return duration;
    AVRational rate = av_guess_frame_rate(format, video.stream, frame);
    return rate.num > 0 && rate.den > 0 ? av_q2d(av_inv_q(rate)) : 1001.0 / 30000.0;
}

static int emit_video(double duration)
{
    if (frame->width <= 0 || frame->width > MAX_WIDTH ||
        frame->height <= 0 || frame->height > MAX_HEIGHT)
        return AVERROR_INVALIDDATA;

    enum AVPixelFormat pixel_format = frame->format;
    if (pixel_format != AV_PIX_FMT_YUV420P && pixel_format != AV_PIX_FMT_YUV422P &&
        pixel_format != AV_PIX_FMT_YUV444P && pixel_format != AV_PIX_FMT_YUVJ420P &&
        pixel_format != AV_PIX_FMT_YUVJ422P && pixel_format != AV_PIX_FMT_YUVJ444P)
        return AVERROR(ENOSYS);

    const AVPixFmtDescriptor *pixel = av_pix_fmt_desc_get(pixel_format);
    AVRational sar = av_guess_sample_aspect_ratio(format, video.stream, frame);
    int full = frame->color_range == AVCOL_RANGE_JPEG ||
        pixel_format == AV_PIX_FMT_YUVJ420P || pixel_format == AV_PIX_FMT_YUVJ422P ||
        pixel_format == AV_PIX_FMT_YUVJ444P;
    int hsub = pixel->log2_chroma_w, vsub = pixel->log2_chroma_h;
    int cw = (frame->width + (1 << hsub) - 1) >> hsub;
    int ch = (frame->height + (1 << vsub) - 1) >> vsub;
    output_video(frame_pts(&video), duration, frame->width, frame->height,
                 sar.num, sar.den, frame->colorspace, full,
                 !!(frame->flags & AV_FRAME_FLAG_INTERLACED),
                 !!(frame->flags & AV_FRAME_FLAG_TOP_FIELD_FIRST), cw, ch,
                 frame->data[0], frame->data[1], frame->data[2],
                 frame->linesize[0], frame->linesize[1], frame->linesize[2]);
    return 0;
}

static int emit_audio(void)
{
    if (measure && !isfinite(video_diagnostics[FIRST_AUDIO_PTS]))
        video_diagnostics[FIRST_AUDIO_PTS] = frame_pts(&audio);
    static const AVChannelLayout mono = AV_CHANNEL_LAYOUT_MONO;
    static const AVChannelLayout stereo = AV_CHANNEL_LAYOUT_STEREO;
    int rate = frame->sample_rate;
    int channels = frame->ch_layout.nb_channels;
    if (channels < 1 || channels > 8 || rate < 7350 || rate > 96000 ||
        frame->nb_samples <= 0 || frame->nb_samples > MAX_SAMPLES)
        return AVERROR_INVALIDDATA;

    if (frame->format == AV_SAMPLE_FMT_FLTP && channels <= 2 &&
        av_channel_layout_compare(&frame->ch_layout, channels == 1 ? &mono : &stereo) == 0) {
        const float *left = (const float *)frame->extended_data[0];
        const float *right = channels == 2 ? (const float *)frame->extended_data[1] : NULL;
        output_audio(frame_pts(&audio), left, right, frame->nb_samples, channels, rate);
        return 0;
    }

    if (!resampler || input_rate != rate || input_sample_format != frame->format ||
        av_channel_layout_compare(&input_layout, &frame->ch_layout) != 0) {
        swr_free(&resampler);
        av_channel_layout_uninit(&input_layout);
        int result = av_channel_layout_copy(&input_layout, &frame->ch_layout);
        if (result < 0)
            return result;
        output_channels = channels == 1 ? 1 : 2;
        AVChannelLayout output_layout;
        av_channel_layout_default(&output_layout, output_channels);
        result = swr_alloc_set_opts2(&resampler, &output_layout, AV_SAMPLE_FMT_FLTP, rate,
                                    &input_layout, frame->format, rate, 0, NULL);
        av_channel_layout_uninit(&output_layout);
        if (result < 0)
            return result;
        result = swr_init(resampler);
        if (result < 0)
            return result;
        input_rate = rate;
        input_sample_format = frame->format;
    }

    uint8_t *out[] = {(uint8_t *)pcm[0], (uint8_t *)pcm[1]};
    int samples = swr_convert(resampler, out, MAX_SAMPLES,
                              (const uint8_t **)frame->extended_data, frame->nb_samples);
    if (samples < 0)
        return samples;
    if (samples)
        output_audio(frame_pts(&audio), pcm[0], pcm[1], samples, output_channels, rate);
    return 0;
}

/* The one ingress packet is retained if it cannot enter the FIFO yet.
 * Its allocation plus the FIFO are limited independently of the YUV budget. */
static int can_queue_video(void)
{
    return video_count < VIDEO_PACKET_LIMIT &&
           video_bytes + ingress_bytes <= VIDEO_QUEUE_BYTES &&
           (!video_count || video_queued_seconds + ingress_seconds <= VIDEO_QUEUE_SECONDS);
}

static size_t packet_bytes(const AVPacket *pkt)
{
    size_t bytes = pkt->buf ? pkt->buf->size : (size_t)pkt->size;
    for (int i = 0; i < pkt->side_data_elems; ++i)
        bytes += pkt->side_data[i].size;
    return bytes;
}

static double packet_seconds(const AVPacket *pkt)
{
    const double duration = pkt->duration * av_q2d(video.stream->time_base);
    if (duration > 0 && duration <= 1.0)
        return duration;
    const AVRational rate = av_guess_frame_rate(format, video.stream, NULL);
    const double estimated = rate.num > 0 && rate.den > 0 ? av_q2d(av_inv_q(rate)) : 0;
    return estimated > 0 && estimated <= 1.0 ? estimated : 1001.0 / 30000.0;
}

static double video_packet_time(int64_t stamp)
{
    return stamp == AV_NOPTS_VALUE ? NAN : stamp * av_q2d(video.stream->time_base);
}

/* The demuxer and MPEG parser already split pictures and mark I packets.
 * Only inspect the elementary header for the first key packet's diagnosis. */
static int has_sequence_header(const AVPacket *pkt)
{
    for (int i = 0; i + 3 < pkt->size; ++i) {
        if (pkt->data[i] || pkt->data[i + 1] || pkt->data[i + 2] != 1)
            continue;
        if (pkt->data[i + 3] == 0xb3)
            return 1;
        if (pkt->data[i + 3] == 0)
            break;
    }
    return 0;
}

int player_demux(void)
{
    if (demux_eof || audio_pending || (ingress_pending && !can_queue_video()))
        return 0;
    if (!ingress_pending) {
        if (video_count == VIDEO_PACKET_LIMIT || video_bytes >= VIDEO_QUEUE_BYTES ||
            video_queued_seconds >= VIDEO_QUEUE_SECONDS)
            return 0;
        int result = av_read_frame(format, packet);
        if (result == AVERROR_EOF) {
            demux_eof = 1;
            return 2;
        }
        if (result < 0)
            return fail("MPEG-TS 読み込み", result);
        const int index = packet->stream_index;
        const AVStream *stream = format->streams[index];
        const double pts = packet->pts == AV_NOPTS_VALUE ? NAN :
                           packet->pts * av_q2d(stream->time_base);
        if ((stream == audio.stream || stream == video.stream) && isfinite(pts))
            last_av_pts = pts;
        if (stream == audio.stream) {
            if (packet_bytes(packet) > INGRESS_BYTES)
                return fail("圧縮音声パケット上限", AVERROR_INVALIDDATA);
            av_packet_move_ref(&audio_packet, packet);
            audio_pending = 1;
            return 2;
        }
        if (!video.codec || packet->stream_index != video.stream->index) {
            /* FFmpeg has already reassembled the PES payload. ARIB carries
             * captions (0x80) and superimpose (0x81) as independent data. */
            if (!(packet->flags & AV_PKT_FLAG_CORRUPT) && packet->size >= 3 &&
                packet->size <= 65536 && is_private_data(stream) &&
                in_selected_program(index) && packet->data[1] == 0xff &&
                (packet->data[0] == 0x80 || packet->data[0] == 0x81)) {
                const double caption_pts = isfinite(pts) ? pts :
                    (packet->data[0] == 0x81 ? last_av_pts : NAN);
                if (isfinite(caption_pts))
                    output_caption(packet->data, packet->size, caption_pts);
            }
            av_packet_unref(packet);
            return 2;
        }
        if (measure && !first_packet_seen) {
            first_packet_seen = 1;
            video_diagnostics[FIRST_PACKET_PTS] = video_packet_time(packet->pts);
            video_diagnostics[FIRST_PACKET_DTS] = video_packet_time(packet->dts);
        }
        ingress_bytes = packet_bytes(packet);
        if (ingress_bytes > INGRESS_BYTES)
            return fail("圧縮映像パケット上限", AVERROR_INVALIDDATA);
        ingress_seconds = packet_seconds(packet);
        ingress_pending = 1;
        if (!can_queue_video())
            return 2;
    }

    VideoPacket *entry = &video_packets[(video_head + video_count) % VIDEO_PACKET_LIMIT];
    av_packet_move_ref(&entry->packet, packet);
    entry->bytes = ingress_bytes;
    entry->seconds = ingress_seconds;
    video_bytes += ingress_bytes;
    video_queued_seconds += ingress_seconds;
    ++video_count;
    ingress_pending = 0;
    ingress_bytes = 0;
    ingress_seconds = 0;
    return 2;
}

static int decoder_ready(const Decoder *decoder, int has_packet)
{
    return decoder->codec && !decoder->ended &&
           (decoder->receiving || has_packet || demux_eof);
}

enum {
    CAN_DEMUX = 1,
    CAN_AUDIO = 2,
    CAN_VIDEO = 4,
    AUDIO_EOF = 8,
    VIDEO_EOF = 16,
    VIDEO_PRESSURE = 32,
    DEMUX_EOF = 64
};

int player_state(void)
{
    const int room = ingress_pending ? can_queue_video() :
        video_count < VIDEO_PACKET_LIMIT && video_bytes < VIDEO_QUEUE_BYTES &&
        video_queued_seconds < VIDEO_QUEUE_SECONDS;
    return (!demux_eof && !audio_pending && room ? CAN_DEMUX : 0) |
           (decoder_ready(&audio, audio_pending) ? CAN_AUDIO : 0) |
           (decoder_ready(&video, video_count != 0) ? CAN_VIDEO : 0) |
           (audio.ended ? AUDIO_EOF : 0) |
           (!video.codec || video.ended ? VIDEO_EOF : 0) |
           (!demux_eof && !room ? VIDEO_PRESSURE : 0) |
           (demux_eof ? DEMUX_EOF : 0);
}

double player_next_video_time(void)
{
    if (video.receiving || !video_count)
        return NAN;

    const AVPacket *next = &video_packets[video_head].packet;
    const int64_t timestamp = next->dts != AV_NOPTS_VALUE ? next->dts : next->pts;
    return timestamp == AV_NOPTS_VALUE ? NAN : timestamp * av_q2d(video.stream->time_base);
}

double player_packet_seconds(void)
{
    return video_queued_seconds + ingress_seconds;
}

int player_packet_bytes(void)
{
    return (int)(video_bytes + ingress_bytes);
}

static void release_video_packet(void)
{
    VideoPacket *entry = &video_packets[video_head];
    video_bytes -= entry->bytes;
    video_queued_seconds -= entry->seconds;
    av_packet_unref(&entry->packet);
    video_head = (video_head + 1) % VIDEO_PACKET_LIMIT;
    if (!--video_count)
        video_queued_seconds = 0;
}

void player_reset_video(void)
{
    if (!video.codec || video.ended)
        return;
    avcodec_flush_buffers(video.codec);
    video.receiving = video.flushing = 0;
    wait_video_packet = wait_video_frame = 1;
    video_errors = 0;
    if (measure)
        video_diagnostics[VIDEO_RESETS]++;
}

static void video_error(void)
{
    if (wait_video_frame || ++video_errors >= 3)
        player_reset_video();
}

double player_first_video_pts(void)
{
    return first_video_pts;
}

const double *player_video_diagnostics(void)
{
    return video_diagnostics;
}

/* One call produces at most one output. Callers reserve an entire YUV slot
 * before calling the video path, including for receive and EOF drainage. */
static int decode_one(Decoder *decoder, int export_video)
{
    const int is_video = decoder == &video;
    const int has_packet = is_video ? video_count != 0 : audio_pending;
    if (!decoder_ready(decoder, has_packet))
        return 0;

    const int timed = measure && is_video;
    if (decoder->receiving) {
        const double start = timed ? emscripten_get_now() : 0;
        int result = avcodec_receive_frame(decoder->codec, frame);
        if (timed)
            video_ms += emscripten_get_now() - start;
        if (result >= 0) {
            if (is_video) {
                if ((frame->flags & AV_FRAME_FLAG_CORRUPT) || frame->decode_error_flags ||
                    frame->width <= 0 || frame->height <= 0) {
                    if (measure)
                        video_diagnostics[CORRUPT_FRAMES]++;
                    av_frame_unref(frame);
                    video_error();
                    return 2;
                }
                if (wait_video_frame) {
                    double pts = frame_pts(&video);
                    if (frame->pict_type != AV_PICTURE_TYPE_I || !isfinite(pts)) {
                        av_frame_unref(frame);
                        return 2;
                    }
                    wait_video_frame = 0;
                    if (!isfinite(first_video_pts))
                        first_video_pts = pts;
                }
                video_errors = 0;
                const double duration = (timed || export_video) ? video_duration() : 0;
                if (timed)
                    video_seconds += duration;
                result = export_video ? emit_video(duration) : 0;
            } else {
                result = emit_audio();
            }
            av_frame_unref(frame);
            return result < 0 ? fail("フレーム変換", result) : (is_video ? 3 : 1);
        }
        if (result == AVERROR_EOF) {
            decoder->ended = 1;
            return 2;
        }
        if (result != AVERROR(EAGAIN) && result != AVERROR_INVALIDDATA)
            return fail("デコード", result);
        if (is_video && result == AVERROR_INVALIDDATA) {
            if (measure)
                video_diagnostics[INVALID_RECEIVE]++;
            video_error();
        }
        if (decoder->flushing) {
            if (result == AVERROR(EAGAIN))
                return fail("デコーダー終端処理", AVERROR_INVALIDDATA);
        } else {
            decoder->receiving = 0;
        }
        return 2;
    }

    if (!has_packet && !demux_eof)
        return 0;
    const AVPacket *next = NULL;
    if (has_packet)
        next = is_video ? &video_packets[video_head].packet : &audio_packet;
    if (is_video && next) {
        if ((next->flags & AV_PKT_FLAG_CORRUPT) ||
            (wait_video_packet && !(next->flags & AV_PKT_FLAG_KEY))) {
            if (next->flags & AV_PKT_FLAG_CORRUPT) {
                if (measure)
                    video_diagnostics[CORRUPT_PACKETS]++;
                video_error();
            } else if (measure) {
                video_diagnostics[WAITING_PACKETS]++;
            }
            release_video_packet();
            return 2;
        }
        if (measure && !first_key_seen && (next->flags & AV_PKT_FLAG_KEY)) {
            first_key_seen = 1;
            video_diagnostics[FIRST_KEY_PTS] = video_packet_time(next->pts);
            video_diagnostics[FIRST_KEY_DTS] = video_packet_time(next->dts);
            video_diagnostics[FIRST_KEY_SEQUENCE] = has_sequence_header(next);
        }
    }
    const double start = timed ? emscripten_get_now() : 0;
    const int result = avcodec_send_packet(decoder->codec, next);
    if (timed)
        video_ms += emscripten_get_now() - start;
    if (result == AVERROR(EAGAIN)) {
        decoder->receiving = 1;
        return 2;  /* Retain the same packet until send accepts it. */
    }
    if (result < 0 && result != AVERROR_INVALIDDATA && !(result == AVERROR_EOF && !next))
        return fail("パケットのデコード", result);
    if (has_packet) {
        if (is_video) {
            release_video_packet();
            if (result == AVERROR_INVALIDDATA) {
                if (measure)
                    video_diagnostics[INVALID_SEND]++;
                video_error();
            } else {
                wait_video_packet = 0;
            }
        } else {
            av_packet_unref(&audio_packet);
            audio_pending = 0;
        }
    } else {
        decoder->flushing = 1;
        if (result == AVERROR_EOF)
            decoder->ended = 1;
        else if (result < 0)
            return fail("デコーダー終端処理", result);
    }
    decoder->receiving = result >= 0;
    return 2;
}

int player_audio(void)
{
    return decode_one(&audio, 0);
}

int player_video(int export_video)
{
    return decode_one(&video, export_video);
}

double player_video_ms(void)
{
    return video_ms;
}

double player_video_seconds(void)
{
    return video_seconds;
}
