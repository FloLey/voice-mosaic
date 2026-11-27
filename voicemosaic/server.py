"""The web app: record a voice library in the browser, then rebuild an uploaded sound with it.

    uv run voice-mosaic                 # http://127.0.0.1:8075

It listens on this computer only. Browsers give the microphone to http://localhost and to HTTPS pages only, so
to record from a phone, put an HTTPS address in front of it (see the README).
"""
from __future__ import annotations

import argparse
import json
import shutil
import tempfile
import threading
import time
import traceback
import uuid
from pathlib import Path

import numpy as np
import soundfile as sf
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from voicemosaic import engine, library
from voicemosaic.audio import extra_missing, heard_extra_missing, load_audio
from voicemosaic.library import Library

STATIC = Path(__file__).parent / "static"
app = FastAPI(title="Voice Mosaic")


def results_dir() -> Path:
    return library.DATA / "_results"


def _lib(lib: str) -> Library:
    try:
        return Library.open(lib)
    except KeyError:
        raise HTTPException(404, "unknown library")


def _upload(f: UploadFile, suffix: str) -> Path:
    tmp = Path(tempfile.mkstemp(suffix=suffix)[1])
    with tmp.open("wb") as fh:
        shutil.copyfileobj(f.file, fh)
    return tmp


# ---------------------------------------------------------------------------
# libraries and takes
# ---------------------------------------------------------------------------
def _summary(lb: Library) -> dict:
    return {"id": lb.root.name, "name": lb.data["name"], "kind": lb.kind, "recorded": len(lb.recorded()), "total": len(lb.sounds)}


@app.get("/api/libraries")
def libraries():
    return [_summary(lb) for lb in Library.all()]


@app.post("/api/libraries")
def new_library(name: str = Form(...), kind: str = Form("voice"), low: int = Form(45), high: int = Form(64),
                lang: str = Form("en")):
    """kind "voice": planned from the lowest and highest notes sung, with the sounds of `lang`; kind "sounds":
    empty, filled with files."""
    if kind == "voice" and not (24 <= low < high <= 96 and 5 <= high - low <= 48 and lang in library.SOUNDS):
        raise HTTPException(400, "notes out of range")
    try:
        return _summary(Library.create(name.strip(), low, high, lang) if kind == "voice" else Library.create(name.strip()))
    except FileExistsError as e:
        raise HTTPException(409, str(e))
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.get("/api/languages")
def languages(low: int = 45, high: int = 64):
    """The languages a voice library can be planned in, and how many sounds each would ask for this range."""
    return [{"id": k, "name": v["name"], "sounds": len(library.plan(low, high, lang=k))} for k, v in library.SOUNDS.items()]


@app.get("/api/libraries/{lib}")
def get_library(lib: str):
    lb = _lib(lib)
    return {**_summary(lb), "sounds": lb.sounds}


@app.post("/api/libraries/{lib}/sounds/{i}")
def save_take(lib: str, i: int, audio: UploadFile = File(...), video: UploadFile | None = File(None),
              video_offset: float = Form(0.0)):
    lb = _lib(lib)
    if not 0 <= i < len(lb.sounds):
        raise HTTPException(404, "unknown sound")
    wav = _upload(audio, ".wav")
    vid = _upload(video, ".mp4" if "mp4" in (video.content_type or "") else ".webm") if video is not None else None
    try:
        return lb.save_take(i, wav, vid, video_offset)
    except ValueError as e:
        raise HTTPException(400, str(e))
    finally:
        wav.unlink(missing_ok=True)
        if vid is not None:
            vid.unlink(missing_ok=True)


@app.post("/api/libraries/{lib}/files")
def add_files(lib: str, files: list[UploadFile] = File(...)):
    """Audio files added to a library of sounds, one sound per file."""
    lb = _lib(lib)
    if lb.kind != "sounds":
        raise HTTPException(400, "a voice library is recorded sound by sound")
    added, refused = 0, []
    for f in files:
        tmp = _upload(f, Path(f.filename or "sound").suffix or ".bin")
        try:
            lb.add_sound(tmp, Path(f.filename or "sound").stem)
            added += 1
        except Exception as e:
            refused.append(f"{f.filename}: {str(e)[:80] or 'not an audio file'}")
        finally:
            tmp.unlink(missing_ok=True)
    return {"added": added, "refused": refused}


@app.delete("/api/libraries/{lib}/sounds/{i}")
def delete_take(lib: str, i: int):
    lb = _lib(lib)
    if not 0 <= i < len(lb.sounds):
        raise HTTPException(404, "unknown sound")
    lb.delete_take(i)
    return {"ok": True}


@app.get("/api/libraries/{lib}/sounds/{i}/{kind}")
def take_file(lib: str, i: int, kind: str):
    lb = _lib(lib)
    p = {"audio": lb.audio_path(i), "video": lb.video_path(i)}.get(kind)
    if p is None or not p.exists():
        raise HTTPException(404, "no take")
    return FileResponse(p, headers={"Cache-Control": "no-store"})


# ---------------------------------------------------------------------------
# rebuilding an uploaded sound (in a background thread; the page polls the job)
# ---------------------------------------------------------------------------
JOBS: dict[str, dict] = {}


def _rebuild(job: dict, libs: list[Library], src: Path, name: str, start: float, length: float, s: engine.Settings) -> None:
    try:
        job["message"] = "reading the sound"
        t = load_audio(src, engine.SR)
        t = t[int(start * engine.SR):]
        if length > 0:
            t = t[:int(length * engine.SR)]
        if len(t) < 0.5 * engine.SR:
            raise ValueError("sound too short (or start after its end)")
        t = (t * 0.89 / max(float(np.abs(t).max()), 1e-9)).astype(np.float32)
        takes = [(lb, k["id"]) for lb in libs for k in lb.recorded()]
        if not takes:
            raise ValueError("nothing recorded in the chosen libraries")
        job["message"] = f"rebuilding with {len(takes)} sounds"

        def progress(done: float) -> None:
            job["message"] = f"rebuilding with {len(takes)} sounds, {round(100 * done)} % done"
        y, info = engine.rebuild(t, [load_audio(lb.audio_path(i), engine.SR) for lb, i in takes], s, progress)
        extra, missing = extra_missing(t, y, engine.SR)
        heard = heard_extra_missing(t, y, engine.SR)
        rid = time.strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:4]
        out = results_dir() / rid
        out.mkdir(parents=True)
        sf.write(out / "target.wav", t, engine.SR)
        sf.write(out / "copy.wav", y, engine.SR)
        np.savez_compressed(out / "activity.npz", activity=info["activity"], hop_s=info["hop_s"],
                            sounds=np.array([f"{lb.root.name}/{i}" for lb, i in takes]))
        meta = {"id": rid, "name": name, "libraries": [lb.data["name"] for lb in libs], "seconds": round(len(t) / engine.SR, 2),
                "settings": {"start": start, "seg": s.seg, "layers": s.layers, "follow": s.follow, "size": s.size},
                "takes": len(takes), "sounds_used": info["sounds_used"], "at_once": round(info["layers"], 1),
                "max_at_once": int((info["activity"] > 0).sum(axis=0).max()), "mean_length_s": round(info["run_s"], 2),
                "extra": round(extra, 3), "missing": round(missing, 3),
                "heard_extra": round(heard[0], 3), "heard_missing": round(heard[1], 3)}
        (out / "result.json").write_text(json.dumps(meta, indent=1, ensure_ascii=False))
        job.update(state="done", result=meta)
    except Exception as e:
        traceback.print_exc()
        job.update(state="error", message=str(e)[:300])
    finally:
        src.unlink(missing_ok=True)


@app.post("/api/rebuild")
def rebuild(libs: str = Form(...), sound: UploadFile = File(...), start: float = Form(0.0), length: float = Form(0.0),
            seg: float = Form(0.2), layers: int = Form(20), follow: float = Form(0.03), size: str = Form("music")):
    """libs: library ids separated by commas (their sounds are pooled). length 0 = to the end of the sound."""
    chosen = [_lib(x) for x in libs.split(",") if x]
    if not chosen:
        raise HTTPException(400, "choose at least one library")
    if size not in engine.SIZES or not (0.06 <= seg <= 3 and 1 <= layers <= 60 and 0 <= follow <= 1 and start >= 0 and length >= 0):
        raise HTTPException(400, "setting out of range")
    src = _upload(sound, Path(sound.filename or "sound").suffix or ".bin")
    jid = uuid.uuid4().hex[:10]
    JOBS[jid] = {"state": "running", "message": "waiting"}
    threading.Thread(target=_rebuild, daemon=True, args=(JOBS[jid], chosen, src, Path(sound.filename or "sound").stem[:60], start,
                     length, engine.Settings(seg=seg, layers=layers, follow=follow, size=size))).start()
    return {"job": jid}


@app.get("/api/jobs/{jid}")
def job(jid: str):
    if jid not in JOBS:
        raise HTTPException(404, "unknown job")
    return JOBS[jid]


@app.get("/api/results")
def results():
    out = []
    for p in sorted(results_dir().glob("*/result.json"), reverse=True):
        r = json.loads(p.read_text())
        if "heard_extra" not in r:          # a result made before this measure existed: measured once, then kept
            e, m = heard_extra_missing(load_audio(p.parent / "target.wav", engine.SR),
                                       load_audio(p.parent / "copy.wav", engine.SR), engine.SR)
            r.update(heard_extra=round(e, 3), heard_missing=round(m, 3))
            p.write_text(json.dumps(r, indent=1, ensure_ascii=False))
        out.append(r)
    return out[:30]


@app.get("/api/results/{rid}/{name}")
def result_file(rid: str, name: str):
    if name not in ("target.wav", "copy.wav", "activity.npz") or not rid.replace("-", "").isalnum():
        raise HTTPException(404, "unknown file")
    p = results_dir() / rid / name
    if not p.exists():
        raise HTTPException(404, "unknown file")
    return FileResponse(p, filename=f"{rid}-{name}")


@app.middleware("http")
async def fresh_pages(request, call_next):
    """The page, its script and its styles are checked against the server on every load: no stale copy after an update."""
    response = await call_next(request)
    if not request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-cache"
    return response


app.mount("/", StaticFiles(directory=STATIC, html=True), name="static")


def main() -> None:
    import uvicorn
    ap = argparse.ArgumentParser(description="Voice Mosaic web app")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8075)
    ap.add_argument("--no-browser", action="store_true", help="do not open the page in the browser")
    a = ap.parse_args()
    url = f"http://{'127.0.0.1' if a.host == '0.0.0.0' else a.host}:{a.port}"
    print(f"Voice Mosaic: {url}   (data: {library.DATA})   Ctrl+C to stop", flush=True)
    if not a.no_browser:
        import threading
        import webbrowser
        threading.Timer(1.0, webbrowser.open, [url]).start()      # once the server answers
    uvicorn.run(app, host=a.host, port=a.port, log_level="warning")


if __name__ == "__main__":
    main()
