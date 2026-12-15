# Runs INSIDE a Luxor sandbox only (src/luxor-voice.js uploads it for every job, next to the audio).
# Turns speech into text with the open speech model faster-whisper and prints ONE json line on stdout.
#
#   python voice-transcribe.py MODEL_DIR MAX_SECONDS AUDIO_FILE...
#
# It only measures: the text of every segment and Whisper's own confidence numbers. Deciding what is
# doubtful (a sentence invented on silence or noise) is done by the caller, src/luxor-voice.js, where it
# is tested. Nothing is printed except the json line; the audio and the text stay in this machine until
# the caller reads that line, and the machine is deleted right after.
#
# Settings that matter for speed and honesty: 4 threads, int8, beam 1, one decoding pass (temperature 0,
# so no retries that invent text), no carrying of earlier text into the next window, and the voice
# activity filter, which cuts silence and plain noise before the model ever sees it.
import json
import sys
import time


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=True) + "\n")
    sys.stdout.flush()


def main():
    model_dir, max_seconds, paths = sys.argv[1], float(sys.argv[2]), sys.argv[3:]
    t0 = time.time()
    from faster_whisper import WhisperModel

    t1 = time.time()
    model = WhisperModel(model_dir, device="cpu", compute_type="int8", cpu_threads=4, local_files_only=True)
    t2 = time.time()

    files = []
    for path in paths:
        started = time.time()
        try:
            segments, info = model.transcribe(
                path,
                beam_size=1,
                temperature=0.0,
                condition_on_previous_text=False,
                vad_filter=True,
                vad_parameters={"min_silence_duration_ms": 500},
                no_speech_threshold=0.6,
                log_prob_threshold=-1.0,
                compression_ratio_threshold=2.4,
            )
            duration, language, language_prob = info.duration, info.language, info.language_probability
        except ValueError:
            # Some faster-whisper versions fail on a file where the voice filter removes everything (there
            # is nothing to detect a language from). That simply means "no speech".
            from faster_whisper.audio import decode_audio

            segments, duration, language, language_prob = [], len(decode_audio(path, sampling_rate=16000)) / 16000.0, None, 0.0
        # The duration is known before any text is made: a long file is refused without transcribing it.
        if duration > max_seconds:
            files.append({"tooLong": True, "duration": round(duration, 2), "segments": []})
            continue
        out = []
        for s in segments:
            out.append(
                {
                    "text": s.text.strip(),
                    "avgLogprob": round(float(s.avg_logprob), 3),
                    "noSpeechProb": round(float(s.no_speech_prob), 3),
                    "compressionRatio": round(float(s.compression_ratio), 3),
                    "start": round(float(s.start), 2),
                    "end": round(float(s.end), 2),
                }
            )
        files.append(
            {
                "tooLong": False,
                "duration": round(duration, 2),
                "language": language,
                "languageProb": round(float(language_prob), 3),
                "segments": out,
                "ms": int((time.time() - started) * 1000),
            }
        )
    emit({"ok": True, "importMs": int((t1 - t0) * 1000), "loadMs": int((t2 - t1) * 1000), "files": files})


if __name__ == "__main__":
    try:
        main()
    except Exception as err:  # the caller decides what to tell the person; here only the kind of failure
        emit({"ok": False, "error": type(err).__name__})
        sys.exit(2)
