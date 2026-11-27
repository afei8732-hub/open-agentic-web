# Narrated demo

The submission video for the Open Agentic Web Challenge entry.

| File | What it is |
| --- | --- |
| `demo.mp4` | 1920×1080, H.264/AAC, **1:19.7** — real page footage recorded in headless Chromium through Playwright |
| `narration.mp3` | The same voice track, mono 44.1 kHz, aligned to the shots |
| `subtitles.srt` | English captions at the voice's own word-boundary timings |

- **Voice:** `en-US-AvaNeural` from edge-tts (free Microsoft Edge neural TTS),
  rate +0%. No music and no third-party audio.
- **Shots:** follow `VIDEO_SCRIPT.md` — home, kettle triage, schedule and
  ticket, stop-class referral, keyless assistant, peer consent and Parts Co-op
  answer, settings/spec checks, close.
- **No secrets:** the page never receives an API key; the settings panel is
  shown empty. The site is served on `127.0.0.1` with an ephemeral port and all
  non-local browser requests are aborted.
- **No network at record time** beyond that loopback origin.

Rebuild with the Python tool. It needs Playwright, ffmpeg and edge-tts:

```sh
python3 -m venv /tmp/demo-venv
/tmp/demo-venv/bin/pip install edge-tts playwright
/tmp/demo-venv/bin/python tools/make-demo.py
```

`build-info.json` records the voice, the per-shot clock and the segment
timings that were used for this cut.
