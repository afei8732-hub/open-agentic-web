#!/usr/bin/env python3
"""Build the narrated Open Agentic Web demo video.

Pipeline
  1. Parse the timed narration out of VIDEO_SCRIPT.md.
  2. Synthesize each segment with edge-tts (en-US neural voice). Falls back to
     an offline piper model when PIPER_MODEL is set and edge-tts is unavailable.
  3. Serve the repository on 127.0.0.1 only and drive headless Chromium through
     Playwright, recording the real page while following the script's shots.
  4. Lay the narration segments on the same clock, write subtitles.srt, and mux
     everything with ffmpeg into demo/demo.mp4.

Requirements: Python 3.10+, Playwright (Python package), ffmpeg, Node 22+, and
either the edge-tts package or piper. Example:

    python3 -m venv /tmp/demo-venv
    /tmp/demo-venv/bin/pip install edge-tts playwright
    /tmp/demo-venv/bin/python tools/make-demo.py

The page is never given a key; the keyless guided planner is used throughout.
No network request is allowed outside the local origin.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import textwrap
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "VIDEO_SCRIPT.md"
OUT_DIR = ROOT / "demo"
WORK = Path(tempfile.gettempdir()) / "benchlight-demo-work"

LEAD = 0.45   # breathing room before a segment's voice starts
TAIL = 0.30   # breathing room before the next shot
FPS = 30
WIDTH, HEIGHT = 1920, 1080


# --------------------------------------------------------------------------- #
# narration
# --------------------------------------------------------------------------- #
def parse_segments() -> list[dict]:
    text = SCRIPT.read_text(encoding="utf-8")
    body = text.split("## Timed narration", 1)[1].split("## Delivery notes", 1)[0]
    segments: list[dict] = []
    current = None
    for line in body.splitlines():
        heading = re.match(r"###\s+(\d+:\d+)\s+—\s+(.+)", line)
        if heading:
            current = {"clock": heading.group(1), "label": heading.group(2).strip(), "lines": []}
            segments.append(current)
            continue
        if current is not None and line.strip().startswith(">"):
            current["lines"].append(line.strip()[1:].strip())
    if len(segments) < 2:
        raise SystemExit("Could not parse the timed narration from VIDEO_SCRIPT.md")
    for segment in segments:
        segment["text"] = " ".join(segment["lines"]).strip()
    return segments


def speech_text(text: str) -> str:
    # Keep the written subtitle text intact, only coach the synthesizer where
    # the delivery notes ask for a specific pronunciation.
    text = text.replace("Benchlight", "Bench-light")
    text = re.sub(r"\bBYOK\b", "B Y O K", text)
    text = re.sub(r"\bHOCON\b", "HOE-con", text)
    return text


def ffprobe_duration(path: Path) -> float:
    out = subprocess.check_output(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "csv=p=0", str(path)],
        text=True,
    ).strip()
    return float(out)


def synthesize(text: str, out: Path, voice: str, rate: str) -> None:
    """edge-tts first, piper offline as a fallback.

    edge-tts also emits word-boundary subtitles, which keep the captions in
    step with the voice far better than a character-count estimate.
    """
    try:
        subprocess.run(
            [sys.executable, "-m", "edge_tts", "--voice", voice, "--rate", rate,
             "--text", speech_text(text), "--write-media", str(out),
             "--write-subtitles", str(out.with_suffix(".srt")), "--no-progress"],
            check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        return
    except (subprocess.CalledProcessError, OSError) as edge_error:
        blocked = getattr(edge_error, "stderr", "") or str(edge_error)
    model = os.environ.get("PIPER_MODEL")
    if not model or not shutil.which("piper"):
        raise SystemExit(
            "edge-tts failed and no offline piper fallback is configured "
            "(set PIPER_MODEL to a piper .onnx voice).\n" + blocked
        )
    wav = out.with_suffix(".wav")
    subprocess.run(
        ["piper", "--model", model, "--output_file", str(wav)],
        input=speech_text(text), text=True, check=True,
    )
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-i", str(wav),
         "-codec:a", "libmp3lame", "-b:a", "192k", str(out)],
        check=True,
    )
    wav.unlink(missing_ok=True)


def build_timeline(segments: list[dict], voice: str, rate: str) -> list[dict]:
    for index, segment in enumerate(segments):
        media = WORK / f"segment-{index:02d}.mp3"
        captions = media.with_suffix(".srt")
        if not media.exists() or media.stat().st_size < 1000 or not captions.exists():
            print(f"  voice {index + 1}/{len(segments)}: {segment['label']}")
            synthesize(segment["text"], media, voice, rate)
        segment["media"] = media
        segment["captions"] = captions
        segment["duration"] = ffprobe_duration(media)
    start = 0.0
    for segment in segments:
        segment["shot_start"] = start
        segment["voice_start"] = start + LEAD
        segment["shot_end"] = start + LEAD + segment["duration"] + TAIL
        start = segment["shot_end"]
    return segments


# --------------------------------------------------------------------------- #
# subtitles
# --------------------------------------------------------------------------- #
def srt_time(seconds: float) -> str:
    whole = max(0, int(math.floor(seconds)))
    ms = int(round((seconds - whole) * 1000))
    if ms == 1000:
        whole, ms = whole + 1, 0
    return f"{whole // 3600:02d}:{(whole % 3600) // 60:02d}:{whole % 60:02d},{ms:03d}"


def split_sentences(text: str) -> list[str]:
    parts = re.split(r"(?<=[.!?])\s+(?=[A-Z“\"])", text)
    return [part.strip() for part in parts if part.strip()]


def parse_srt(text: str) -> list[tuple[float, float, str]]:
    def seconds(stamp: str) -> float:
        hours, minutes, rest = stamp.split(":")
        secs, millis = rest.replace(".", ",").split(",")
        return int(hours) * 3600 + int(minutes) * 60 + int(secs) + int(millis) / 1000

    cues: list[tuple[float, float, str]] = []
    for block in re.split(r"\r?\n\r?\n", text.strip()):
        lines = [line for line in block.splitlines() if line.strip()]
        if len(lines) < 3 or "-->" not in lines[1]:
            continue
        start, end = (part.strip() for part in lines[1].split("-->"))
        cues.append((seconds(start), seconds(end), " ".join(lines[2:])))
    return cues


def display_text(text: str) -> str:
    # Undo the pronunciation coaching for the written captions.
    return (text.replace("Bench-light", "Benchlight")
                .replace("B Y O K", "BYOK")
                .replace("HOE-con", "HOCON"))


def write_srt(segments: list[dict], path: Path) -> None:
    cues: list[tuple[float, float, str]] = []
    for segment in segments:
        captions = segment.get("captions")
        if captions and captions.exists():
            local = parse_srt(captions.read_text(encoding="utf-8"))
            for index, (start, end, text) in enumerate(local):
                # edge-tts boundaries can touch; keep each cue from overlapping
                # the next one by a frame's worth.
                if index + 1 < len(local):
                    end = min(end, local[index + 1][0] - 0.01)
                cues.append((segment["voice_start"] + start,
                             segment["voice_start"] + end,
                             display_text(text)))
            continue
        # Fallback when only audio is available (piper).
        sentences = split_sentences(segment["text"]) or [segment["text"]]
        weights = [max(1, len(sentence.split())) for sentence in sentences]
        total_weight = sum(weights)
        cursor = segment["voice_start"]
        for sentence, weight in zip(sentences, weights):
            span = segment["duration"] * (weight / total_weight)
            cues.append((cursor, min(cursor + span, segment["voice_start"] + segment["duration"]), sentence))
            cursor += span
    lines: list[str] = []
    for number, (start, end, text) in enumerate(cues, 1):
        wrapped = textwrap.wrap(text, width=48, break_long_words=False, break_on_hyphens=False)
        lines.append(str(number))
        lines.append(f"{srt_time(start)} --> {srt_time(end)}")
        lines.extend(wrapped or [text])
        lines.append("")
    path.write_text("\n".join(lines), encoding="utf-8")


# --------------------------------------------------------------------------- #
# audio
# --------------------------------------------------------------------------- #
def build_narration(segments: list[dict], total: float, path: Path) -> None:
    command = ["ffmpeg", "-y", "-loglevel", "error",
               "-f", "lavfi", "-t", f"{total:.3f}", "-i", "anullsrc=r=44100:cl=mono"]
    for segment in segments:
        command += ["-i", str(segment["media"])]
    filters = []
    labels = ["[0:a]"]
    for index, segment in enumerate(segments):
        delay = int(round(segment["voice_start"] * 1000))
        filters.append(
            f"[{index + 1}:a]aresample=44100,aformat=channel_layouts=mono,"
            f"adelay=delays={delay}:all=1[a{index}]"
        )
        labels.append(f"[a{index}]")
    filters.append(
        "".join(labels) + f"amix=inputs={len(labels)}:duration=first:normalize=0,"
        f"loudnorm=I=-16:TP=-1.5:LRA=11,atrim=0:{total:.3f}[mix]"
    )
    command += [
        "-filter_complex", ";".join(filters), "-map", "[mix]",
        "-ar", "44100", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "192k", str(path),
    ]
    subprocess.run(command, check=True)


# --------------------------------------------------------------------------- #
# local server
# --------------------------------------------------------------------------- #
class LocalSite:
    def __init__(self) -> None:
        self.process = subprocess.Popen(
            ["node", "tools/static-server.mjs", "--root", ".", "--port", "0"],
            cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        line = self.process.stdout.readline().strip()
        match = re.search(r"(http://127\.0\.0\.1:\d+)", line)
        if not match:
            self.close()
            raise SystemExit(f"Could not start the local server: {line!r}")
        self.origin = match.group(1)
        if not self.origin.startswith("http://127.0.0.1:"):
            self.close()
            raise SystemExit(f"Refusing non-loopback origin {self.origin}")

    def close(self) -> None:
        self.process.terminate()
        try:
            self.process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.process.kill()


# --------------------------------------------------------------------------- #
# browser recording
# --------------------------------------------------------------------------- #
def record(segments: list[dict], video_dir: Path) -> dict:
    from playwright.sync_api import sync_playwright  # imported here so --help works

    site = LocalSite()
    print(f"  serving {site.origin} (loopback only)")
    shutil.rmtree(video_dir, ignore_errors=True)
    video_dir.mkdir(parents=True, exist_ok=True)
    console: list[str] = []
    page_errors: list[str] = []
    result: dict = {}

    def allowed(url: str) -> bool:
        return url.startswith(site.origin) or url.startswith(("data:", "blob:", "about:"))

    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(
                executable_path=os.environ.get("CHROMIUM", "/usr/bin/chromium"),
                args=[
                    "--no-sandbox", "--disable-dev-shm-usage", "--hide-scrollbars",
                    "--force-color-profile=srgb", "--disable-background-timer-throttling",
                    "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
                ],
            )
            context = browser.new_context(
                viewport={"width": WIDTH, "height": HEIGHT},
                device_scale_factor=1,
                record_video_dir=str(video_dir),
                record_video_size={"width": WIDTH, "height": HEIGHT},
                color_scheme="light",
                locale="en-US",
            )
            # Nothing may leave the machine while we record.
            context.route("**/*", lambda route: route.continue_() if allowed(route.request.url) else route.abort())
            page = context.new_page()
            page.on("console", lambda message: console.append(f"{message.type}: {message.text}")
                    if message.type in ("error", "warning") else None)
            page.on("pageerror", lambda error: page_errors.append(str(error)))

            # The page ships a strict CSP, so Playwright's injected
            # wait_for_function predicate is blocked. Poll plain expressions.
            def wait_js(expression: str, timeout: float = 15.0) -> None:
                deadline = time.monotonic() + timeout
                while time.monotonic() < deadline:
                    try:
                        if page.evaluate(f"Boolean({expression})"):
                            return
                    except Exception:
                        pass
                    page.wait_for_timeout(100)
                raise RuntimeError(f"timed out waiting for: {expression}")

            page.goto(f"{site.origin}/", wait_until="networkidle")
            wait_js("document.querySelectorAll('#spec-checks li').length >= 8")
            wait_js("document.querySelectorAll('.slot button').length > 0")
            wait_js("!document.querySelector('#conformance-text').textContent.includes('checking')")
            page.evaluate("document.fonts.ready")
            page.evaluate("window.scrollTo(0, 0)")
            page.wait_for_timeout(400)

            # ---- helpers ---------------------------------------------------
            def sleep_until(deadline: float) -> None:
                remaining = deadline - time.monotonic()
                if remaining > 0:
                    page.wait_for_timeout(int(remaining * 1000))

            def scroll_to(selector: str, block: str = "start", settle: float = 0.9) -> None:
                page.evaluate(
                    """([s, b]) => document.querySelector(s)
                        .scrollIntoView({block: b, behavior: "smooth"})""",
                    [selector, block],
                )
                page.wait_for_timeout(int(settle * 1000))

            def scroll_below(selector: str, offset: int = 96, settle: float = 0.9) -> None:
                # Inner panels have no scroll-margin, so place them just below
                # the sticky top bar instead of underneath it.
                page.evaluate(
                    """([s, off]) => {
                        const el = document.querySelector(s);
                        const y = el.getBoundingClientRect().top + window.scrollY - off;
                        window.scrollTo({top: y, behavior: "smooth"});
                    }""",
                    [selector, offset],
                )
                page.wait_for_timeout(int(settle * 1000))

            def slow_scroll(distance: int, duration_ms: int) -> None:
                page.evaluate(
                    """([distance, duration]) => new Promise((resolve) => {
                        const root = document.documentElement;
                        const previous = root.style.scrollBehavior;
                        root.style.scrollBehavior = "auto";
                        const from = window.scrollY;
                        const started = performance.now();
                        const step = (now) => {
                            const k = Math.min(1, (now - started) / duration);
                            window.scrollTo(0, Math.round(from + distance * k));
                            if (k < 1) requestAnimationFrame(step);
                            else { root.style.scrollBehavior = previous; resolve(); }
                        };
                        requestAnimationFrame(step);
                    })""",
                    [distance, duration_ms],
                )

            def type_into(selector: str, text: str, delay: int = 20) -> None:
                page.evaluate("(s) => document.querySelector(s).focus()", selector)
                page.keyboard.type(text, delay=delay)

            def submit(selector: str) -> None:
                page.evaluate("(s) => document.querySelector(s).requestSubmit()", selector)

            def click_selector(selector: str) -> None:
                page.evaluate("(s) => document.querySelector(s).click()", selector)

            def chat_to_last(top: bool = True) -> None:
                page.evaluate(
                    """(top) => {
                        const chat = document.querySelector('#chat');
                        const messages = [...document.querySelectorAll('.msg.assistant')];
                        const last = messages[messages.length - 1];
                        if (!last) return;
                        if (top) {
                            const c = chat.getBoundingClientRect();
                            const l = last.getBoundingClientRect();
                            chat.scrollTop += l.top - c.top - 4;
                        } else {
                            chat.scrollTo({top: chat.scrollHeight, behavior: 'smooth'});
                        }
                    }""",
                    top,
                )
                page.wait_for_timeout(500)

            # ---- shots -----------------------------------------------------
            shot_wall: list[float] = []
            shot_mono: list[float] = []
            anchor_wall = time.time()
            anchor_mono = time.monotonic()

            for index, segment in enumerate(segments):
                start = anchor_mono + segment["shot_start"]
                end = anchor_mono + segment["shot_end"]
                sleep_until(start)
                t0 = start
                shot_wall.append(time.time())
                shot_mono.append(start)
                print(f"  shot {index + 1}/{len(segments)}: {segment['label']} ({segment['duration']:.1f}s)")

                if index == 0:
                    # Home page: a very slow drift so the still hero has life.
                    page.wait_for_timeout(900)
                    slow_scroll(150, max(1200, int((end - t0 - 1.6) * 1000)))

                elif index == 1:
                    # Triage the kettle and reveal the guide.
                    scroll_to("#triage", "start", 0.8)
                    type_into("#fault-text", "My kettle K-1200 stays cold and the switch clicks.", 18)
                    page.wait_for_timeout(250)
                    submit("#triage-form")
                    wait_js("document.querySelector('#triage-result').hidden === false")
                    scroll_below("#triage-result", 96, 0.8)
                    sleep_until(t0 + 4.7)
                    slow_scroll(430, max(1200, int((end - time.monotonic() - 0.6) * 1000)))

                elif index == 2:
                    # Name, schedule, booking, then the ticket.
                    scroll_to("#triage", "start", 0.8)
                    page.evaluate("document.querySelector('#visitor-name').focus()")
                    page.keyboard.type("Sam", delay=70)
                    page.evaluate(
                        "document.querySelector('#visitor-name')"
                        ".dispatchEvent(new Event('change', {bubbles: true}))"
                    )
                    scroll_to("#schedule", "start", 0.9)
                    sleep_until(t0 + 2.9)
                    page.evaluate(
                        "[...document.querySelectorAll('.slot button')].find((b) => !b.disabled).click()"
                    )
                    wait_js("document.querySelectorAll('#ticket-list .ticket-row').length === 1")
                    scroll_below("#ticket-panel", 96, 0.9)
                    sleep_until(t0 + 4.9)
                    slow_scroll(330, max(1200, int((end - time.monotonic() - 0.6) * 1000)))

                elif index == 3:
                    # Stop-class referral: the booking is refused by the data.
                    scroll_to("#triage", "start", 0.8)
                    page.evaluate("document.querySelector('#fault-text').value = ''")
                    type_into("#fault-text", "A microwave that sparks when I run it.", 18)
                    page.wait_for_timeout(250)
                    submit("#triage-form")
                    wait_js(
                        "document.querySelector('#triage-result h3') && "
                        "/microwave/i.test(document.querySelector('#triage-result h3').innerText)"
                    )
                    scroll_below("#triage-result", 96, 0.8)
                    sleep_until(t0 + 6.0)
                    slow_scroll(110, 1600)

                elif index == 4:
                    # Keyless assistant answer, grounded in tool chips.
                    scroll_to("#assistant", "start", 0.9)
                    type_into("#chat-input", "My kettle K-1200 stays cold. What parts will I need?", 16)
                    submit("#chat-form")
                    wait_js(
                        "document.querySelector('#chat-send').disabled === false && "
                        "document.querySelectorAll('.msg.assistant').length >= 2", timeout=25
                    )
                    chat_to_last(top=True)
                    sleep_until(t0 + 7.2)
                    chat_to_last(top=False)
                    sleep_until(end)

                elif index == 5:
                    # Peer consent, then the Parts Co-op donor answer.
                    scroll_to("#assistant", "start", 0.8)
                    type_into(
                        "#chat-input",
                        "TOA-SWITCH-2 is out of stock. Ask the Parts Co-op for a donor part "
                        "for the Morningfield T4.", 14,
                    )
                    submit("#chat-form")
                    wait_js("document.querySelector('#consent-dialog').open === true", timeout=20)
                    sleep_until(t0 + 6.0)
                    click_selector('#consent-dialog button[value="allow"]')
                    wait_js(
                        "document.querySelector('#chat-send').disabled === false && "
                        "[...document.querySelectorAll('.msg.assistant')].pop().innerText.includes('TOA-SWITCH-2')",
                        timeout=25,
                    )
                    chat_to_last(top=False)
                    sleep_until(end)

                elif index == 6:
                    # Optional settings (key empty) and the green spec checks.
                    scroll_to("#settings", "start", 0.9)
                    sleep_until(t0 + 4.2)
                    scroll_to("#spec", "start", 0.9)

                elif index == 7:
                    # Close on the spec panel, then the kettle's repaired ticket.
                    page.wait_for_timeout(1400)
                    scroll_to("#tickets", "start", 0.9)
                    sleep_until(t0 + 3.4)
                    slow_scroll(140, max(800, int((end - time.monotonic() - 0.5) * 1000)))

                sleep_until(end)
                overrun = time.monotonic() - end
                if overrun > 0.05:
                    print(f"    warning: shot {index + 1} overran by {overrun:.2f}s")

            page.wait_for_timeout(700)
            end_wall = time.time()
            end_mono = time.monotonic()
            context.close()
            browser.close()

        videos = sorted(video_dir.glob("*.webm"))
        if not videos:
            raise SystemExit("Playwright did not produce a video file")
        result = {
            "raw": videos[-1],
            "anchor_wall": anchor_wall,
            "end_wall": end_wall,
            "end_mono": end_mono,
            "shot_wall": shot_wall,
            "shot_mono": shot_mono,
        }
        print(f"  raw recording: {videos[-1]} ({videos[-1].stat().st_size / 1e6:.1f} MB)")
    finally:
        site.close()

    result["console"] = console
    result["page_errors"] = page_errors
    return result


# --------------------------------------------------------------------------- #
# encode
# --------------------------------------------------------------------------- #
def encode(raw: Path, narration: Path, total: float, trim: float, out: Path) -> None:
    out.parent.mkdir(parents=True, exist_ok=True)
    filters = (
        f"[0:v]trim=start={trim:.3f},setpts=PTS-STARTPTS,fps={FPS},"
        f"scale={WIDTH}:{HEIGHT}:flags=lanczos,tpad=stop_mode=clone:stop_duration=2,"
        f"format=yuv420p[v]"
    )
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-i", str(raw), "-i", str(narration),
         "-filter_complex", filters, "-map", "[v]", "-map", "1:a", "-t", f"{total:.3f}",
         "-c:v", "libx264", "-preset", "slow", "-crf", "19", "-profile:v", "high",
         "-pix_fmt", "yuv420p", "-r", str(FPS),
         "-c:a", "aac", "-b:a", "192k", "-ar", "44100", "-ac", "1",
         "-movflags", "+faststart", str(out)],
        check=True,
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--voice", default=os.environ.get("DEMO_VOICE", "en-US-AvaNeural"))
    parser.add_argument("--rate", default=os.environ.get("DEMO_RATE", "+0%"))
    parser.add_argument("--keep-work", action="store_true", help="keep intermediate audio/frames")
    args = parser.parse_args()

    if WORK.exists() and not args.keep_work:
        shutil.rmtree(WORK)
    WORK.mkdir(parents=True, exist_ok=True)
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    print("1/5 reading VIDEO_SCRIPT.md")
    segments = parse_segments()

    print(f"2/5 synthesizing {len(segments)} narration segments with {args.voice}")
    segments = build_timeline(segments, args.voice, args.rate)
    total = segments[-1]["shot_end"]
    print(f"  narration {sum(s['duration'] for s in segments):.1f}s, video {total:.1f}s")
    if total >= 120:
        raise SystemExit(f"Timeline is {total:.1f}s; the challenge limit is under 2:00")

    print("3/5 recording the page in headless Chromium (Playwright)")
    recording = record(segments, WORK / "video")
    for line in recording["page_errors"]:
        print(f"  page error: {line}")
    for line in recording["console"]:
        print(f"  console {line}")

    raw = recording["raw"]
    raw_duration = ffprobe_duration(raw)
    # Playwright starts the file at browser-context creation. Anchor the file
    # clock to the first shot using the file's own duration.
    video_start_wall = recording["end_wall"] - raw_duration
    trim = recording["shot_wall"][0] - video_start_wall
    trim = min(max(0.0, trim), max(0.0, raw_duration - total - 0.5))
    print(f"  raw {raw_duration:.2f}s; trimming {trim:.2f}s of startup")

    print("4/5 writing narration.mp3 and subtitles.srt")
    narration = OUT_DIR / "narration.mp3"
    build_narration(segments, total, narration)
    write_srt(segments, OUT_DIR / "subtitles.srt")
    actual = ffprobe_duration(narration)
    print(f"  narration track {actual:.2f}s")

    print(f"5/5 encoding demo/demo.mp4 ({WIDTH}x{HEIGHT}, {FPS} fps)")
    encode(raw, narration, total, trim, OUT_DIR / "demo.mp4")

    info = {
        "voice": args.voice,
        "rate": args.rate,
        "segments": [
            {
                "label": segment["label"],
                "shot_start": round(segment["shot_start"], 3),
                "voice_start": round(segment["voice_start"], 3),
                "voice_end": round(segment["voice_start"] + segment["duration"], 3),
            }
            for segment in segments
        ],
        "duration": round(ffprobe_duration(OUT_DIR / "demo.mp4"), 3),
        "video": "demo/demo.mp4",
        "narration": "demo/narration.mp3",
        "subtitles": "demo/subtitles.srt",
    }
    (OUT_DIR / "build-info.json").write_text(json.dumps(info, indent=2) + "\n", encoding="utf-8")
    print(f"done: {info['duration']:.1f}s -> demo/demo.mp4")
    if not args.keep_work:
        shutil.rmtree(WORK, ignore_errors=True)


if __name__ == "__main__":
    main()
