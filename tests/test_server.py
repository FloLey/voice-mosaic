import io
import time

import soundfile as sf
from fastapi.testclient import TestClient

from conftest import SR, tone
from voicemosaic.library import Library, plan
from voicemosaic.server import app


def wav(y, sr=SR) -> bytes:
    buf = io.BytesIO()
    sf.write(buf, y, sr, format="WAV", subtype="FLOAT")
    return buf.getvalue()


def test_plan():
    p = plan(45, 64, lang="fr")                          # speaking pitch deduced: 45 + 6
    assert len(p) == 2 * 20 + 9 * 13 + 6 * 5 + 10 and p[0]["say"] == "aaa"
    en = plan(45, 64, lang="en")
    assert len(en) == 2 * 20 + 10 * 13 + 13 * 5 + 13 and en[0]["say"] == "aah (father)" and en[-1]["group"] == "Plosives: p, t, k, b, d, g, ch, j"
    assert [s["id"] for s in p] == list(range(len(p))) and p[0]["note"] == "A2" and p[-1]["midi"] is None


def test_record_then_rebuild(data):
    c = TestClient(app)
    assert c.get("/api/libraries").json() == []
    lib = c.post("/api/libraries", data={"name": "Ma voix", "low": 52, "high": 60}).json()
    assert lib["id"] == "ma-voix" and lib["recorded"] == 0
    assert [(x["id"], x["sounds"]) for x in c.get("/api/languages?low=52&high=60").json()] == [("en", 226), ("fr", 175)]
    assert c.post("/api/libraries", data={"name": "x", "low": 52, "high": 60, "lang": "xx"}).status_code == 400
    assert c.post("/api/libraries", data={"name": "Ma voix", "low": 52, "high": 60}).status_code == 409

    for i in range(4):                                   # “aaa” on E3 .. G3, sung in tune, at the browser's 48 kHz
        r = c.post(f"/api/libraries/ma-voix/sounds/{i}", files={"audio": ("p.wav", wav(tone(52 + i, 2.0, 48000), 48000))}).json()
        assert r["recorded"] and abs(r["cents"]) <= 3 and r["warning"] == ""
    r = c.post("/api/libraries/ma-voix/sounds/4", files={"audio": ("p.wav", wav(tone(60, 2.0)))}).json()
    assert "closer to C4" in r["warning"]              # sound 4 is “aaa” on G#3: kept, but flagged
    assert c.post("/api/libraries/ma-voix/sounds/5", files={"audio": ("p.wav", wav(tone(58, 0.1)))}).status_code == 400
    assert c.delete("/api/libraries/ma-voix/sounds/4").json() == {"ok": True}
    assert c.get("/api/libraries/ma-voix/sounds/4/audio").status_code == 404
    assert sf.info(Library.open("ma-voix").audio_path(0)).samplerate == SR
    assert c.get("/api/libraries/ma-voix").json()["recorded"] == 4

    # a second library, made of files
    assert c.post("/api/libraries", data={"name": "Notes", "kind": "sounds"}).json()["kind"] == "sounds"
    r = c.post("/api/libraries/notes/files", files=[("files", ("do.wav", wav(tone(60)))), ("files", ("mi.wav", wav(tone(64)))),
                                                    ("files", ("texte.txt", b"pas un son"))]).json()
    assert r["added"] == 2 and len(r["refused"]) == 1
    assert [s["sound"] for s in c.get("/api/libraries/notes").json()["sounds"]] == ["do", "mi"]
    assert c.post("/api/libraries/ma-voix/files", files=[("files", ("do.wav", wav(tone(60))))]).status_code == 400

    job = c.post("/api/rebuild", data={"libs": "ma-voix,notes", "seg": 0.3, "layers": 2},
                 files={"sound": ("air.wav", wav(tone(54, 1.5)))}).json()["job"]
    for _ in range(200):
        j = c.get(f"/api/jobs/{job}").json()
        if j["state"] != "running":
            break
        time.sleep(0.1)
    assert j["state"] == "done", j
    res = j["result"]
    assert res["name"] == "air" and res["takes"] == 6 and res["libraries"] == ["Ma voix", "Notes"] and 1 <= res["max_at_once"] <= 4
    assert c.get("/api/results").json()[0]["id"] == res["id"]
    y, sr = sf.read(io.BytesIO(c.get(f"/api/results/{res['id']}/copy.wav").content))
    assert sr == SR and abs(len(y) - int(1.5 * SR)) <= 1
    assert c.get(f"/api/results/{res['id']}/../library.json").status_code == 404
