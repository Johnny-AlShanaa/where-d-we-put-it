# Runs INSIDE a Luxor sandbox only (src/luxor-voice.js uploads it for every job, next to the audio).
# Turns speech into text with the open speech model faster-whisper and prints ONE json line on stdout.
#
#   python voice-transcribe.py MODEL_DIR MAX_SECONDS LANGUAGES HOME_LANGUAGE AUDIO_FILE...
#
# LANGUAGES are the languages the bot speaks (en,ar,de,es,fr), HOME_LANGUAGE the one this person is usually
# answered in. They are only hints, see pick_language.
#
# It only measures: the text of every segment and Whisper's own confidence numbers. Deciding what is
# doubtful (a sentence invented on silence or noise) is done by the caller, src/luxor-voice.js, where it
# is tested. Nothing is printed except the json line; the audio and the text stay in this machine until
# the caller reads that line, and the machine is deleted right after.
#
# Settings that matter for speed and honesty: 4 threads, int8, one decoding pass (temperature 0, so no
# retries that invent text), no carrying of earlier text into the next window, and the voice activity
# filter, which cuts silence and plain noise before the model ever sees it. A short clip is searched with
# beam 5 (better words for about half a second more), a long one with beam 1 to stay inside the time limit.
import json
import sys
import time

SHORT_SECONDS = 20.0  # up to here a clip gets the wider search and, when its words are weak, a second language
SURE = 0.7  # a language the bot speaks is taken as heard from this probability on
CERTAIN = 0.9  # any other language only from here on, and from here on no second language is tried
WEAK_LOGPROB = -0.6  # clear speech in the right language is above this; below it the language may be wrong


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=True) + "\n")
    sys.stdout.flush()


def pick_language(probs, languages, home):
    """The language to write the words in. `probs` is a list of (language, probability), best first.

    Two seconds of speech with an accent are too little to tell 99 languages apart: an English question was
    heard as Persian, and the words came out as nonsense in another script. So a guess the model is not sure
    of is made again among the languages the bot speaks, where the person's usual one counts three times.
    """
    if not probs:
        return home
    best, p = probs[0]
    if p >= (SURE if best in languages else CERTAIN):
        return best
    known = [(q * (3.0 if lang == home else 1.0), lang) for lang, q in probs if lang in languages]
    return max(known)[1] if known else home


def confidence(segments):
    """Mean log probability over the words of all segments (by length of text); no words is the worst."""
    weight = sum(len(s["text"]) for s in segments)
    return sum(s["avgLogprob"] * len(s["text"]) for s in segments) / weight if weight else float("-inf")


def measure(segments):
    return [
        {
            "text": s.text.strip(),
            "avgLogprob": round(float(s.avg_logprob), 3),
            "noSpeechProb": round(float(s.no_speech_prob), 3),
            "compressionRatio": round(float(s.compression_ratio), 3),
            "start": round(float(s.start), 2),
            "end": round(float(s.end), 2),
        }
        for s in segments
    ]


def transcribe_file(model, path, max_seconds, languages, home):
    from faster_whisper.audio import decode_audio

    started = time.time()
    audio = decode_audio(path, sampling_rate=16000)
    duration = len(audio) / 16000.0
    # The duration is known before any text is made: a long file is refused without transcribing it.
    if duration > max_seconds:
        return {"tooLong": True, "duration": round(duration, 2), "segments": []}
    short = duration <= SHORT_SECONDS

    def run(language):
        return model.transcribe(
            audio,
            language=language,
            beam_size=5 if short else 1,
            temperature=0.0,
            condition_on_previous_text=False,
            vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 500},
            no_speech_threshold=0.6,
            log_prob_threshold=-1.0,
            compression_ratio_threshold=2.4,
        )

    heard, heard_prob, language, tried, out = None, 0.0, None, [], []
    try:
        segments, info = run(None)  # nothing is decoded until the segments are read
        heard, heard_prob = info.language, float(info.language_probability)
        if info.duration_after_vad > 0:
            language = pick_language(info.all_language_probs or [(heard, heard_prob)], languages, home)
            if language != heard:
                segments, info = run(language)
            out = measure(segments)
            tried.append(language)
            # Neither the language nor the words are sure: once more in the person's usual language, the surer text wins.
            if short and out and heard_prob < CERTAIN and confidence(out) < WEAK_LOGPROB and home not in tried:
                again = measure(run(home)[0])
                tried.append(home)
                if confidence(again) > confidence(out):
                    language, out = home, again
    except ValueError:
        # Some faster-whisper versions fail on a file where the voice filter removes everything (there
        # is nothing to detect a language from). That simply means "no speech".
        out = []
    return {
        "tooLong": False,
        "duration": round(duration, 2),
        "language": language,
        "heardAs": heard,
        "languageProb": round(heard_prob, 3),
        "tried": len(tried),
        "segments": out,
        "ms": int((time.time() - started) * 1000),
    }


def main():
    model_dir, max_seconds, languages, home, paths = sys.argv[1], float(sys.argv[2]), sys.argv[3].split(","), sys.argv[4], sys.argv[5:]
    t0 = time.time()
    from faster_whisper import WhisperModel

    t1 = time.time()
    model = WhisperModel(model_dir, device="cpu", compute_type="int8", cpu_threads=4, local_files_only=True)
    t2 = time.time()
    files = [transcribe_file(model, path, max_seconds, languages, home) for path in paths]
    emit({"ok": True, "importMs": int((t1 - t0) * 1000), "loadMs": int((t2 - t1) * 1000), "files": files})


if __name__ == "__main__":
    try:
        main()
    except Exception as err:  # the caller decides what to tell the person; here only the kind of failure
        emit({"ok": False, "error": type(err).__name__})
        sys.exit(2)
