"""Backend unit checks for hermes-nook (run with the Hermes Python).

Covers the profile-lookup fail-closed contract: if the host cannot resolve the
profile home, the plugin must fail instead of silently touching ~/.hermes.
"""
import importlib.util
import json
import pathlib
import sys
import tempfile
import types
import unittest

API_PATH = pathlib.Path(__file__).resolve().parent.parent / "dashboard" / "plugin_api.py"
_spec = importlib.util.spec_from_file_location("nook_plugin_api", API_PATH)
pa = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(pa)


def _fake_constants(getter):
    mod = types.ModuleType("hermes_constants")
    mod.get_hermes_home = getter
    return mod


class ProfileLookupTest(unittest.TestCase):
    def setUp(self):
        self._orig = sys.modules.get("hermes_constants")

    def tearDown(self):
        if self._orig is not None:
            sys.modules["hermes_constants"] = self._orig
        else:
            sys.modules.pop("hermes_constants", None)

    def test_lookup_error_fails_closed(self):
        def boom():
            raise RuntimeError("profile registry broken")

        sys.modules["hermes_constants"] = _fake_constants(boom)
        with self.assertRaises(RuntimeError):
            pa._hermes_home()
        with self.assertRaises(RuntimeError):
            pa._load()

    def test_lookup_missing_path_fails_closed(self):
        sys.modules["hermes_constants"] = _fake_constants(lambda: "")
        with self.assertRaises(RuntimeError):
            pa._hermes_home()

    def test_lookup_ok_uses_profile_home(self):
        with tempfile.TemporaryDirectory() as d:
            sys.modules["hermes_constants"] = _fake_constants(lambda: d)
            self.assertEqual(pa._hermes_home(), pathlib.Path(d))
            settings = pa._load()
            self.assertIn("layout", settings)
            self.assertNotIn("session", settings)
            self.assertNotIn("voice", settings)

    def test_legacy_session_is_dropped(self):
        with tempfile.TemporaryDirectory() as d:
            sys.modules["hermes_constants"] = _fake_constants(lambda: d)
            path = pa._settings_path()
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text('{"session": "old-pinned", "voice": "x", "avatar": "hermine"}', encoding="utf-8")
            settings = pa._load()
            self.assertNotIn("session", settings)
            self.assertNotIn("voice", settings)
            self.assertEqual(settings.get("avatar"), "hermine")


class SettingsWriteTest(unittest.TestCase):
    def setUp(self):
        self._orig = sys.modules.get("hermes_constants")
        self._tmp = tempfile.TemporaryDirectory()
        mod = types.ModuleType("hermes_constants")
        mod.get_hermes_home = lambda: self._tmp.name
        sys.modules["hermes_constants"] = mod

    def tearDown(self):
        self._tmp.cleanup()
        if self._orig is not None:
            sys.modules["hermes_constants"] = self._orig
        else:
            sys.modules.pop("hermes_constants", None)

    def test_put_settings_cannot_persist_session_or_unknown_keys(self):
        import asyncio

        res = asyncio.run(
            pa.put_settings({"session": "pinned", "voice": "felix", "bogus": 1, "avatar": "hermine"})
        )
        saved = res["settings"]
        self.assertEqual(saved.get("avatar"), "hermine")
        self.assertNotIn("session", saved)
        self.assertNotIn("voice", saved)
        self.assertNotIn("bogus", saved)
        on_disk = pa._settings_path().read_text(encoding="utf-8")
        self.assertNotIn("pinned", on_disk)


class SceneDocumentTest(unittest.TestCase):
    def setUp(self):
        self._orig = sys.modules.get("hermes_constants")
        self._tmp = tempfile.TemporaryDirectory()
        mod = types.ModuleType("hermes_constants")
        mod.get_hermes_home = lambda: self._tmp.name
        sys.modules["hermes_constants"] = mod

    def tearDown(self):
        self._tmp.cleanup()
        if self._orig is not None:
            sys.modules["hermes_constants"] = self._orig
        else:
            sys.modules.pop("hermes_constants", None)

    def test_scene_document_is_self_contained(self):
        html = pa._scene_document()
        self.assertNotIn("<!--THREE_VENDOR-->", html)
        self.assertIn("var __THREE", html)
        self.assertIn("<script>", html)
        # inline vendor must not be able to close its script tag early:
        # its script block ends at the first literal </script>
        first = html.split("<script>", 1)[1].split("</script>", 1)[0]
        self.assertNotRegex(first.lower(), r"</script")
        self.assertIn("<script>", html)

    def test_bootstrap_has_no_separate_vendor_js(self):
        import asyncio

        res = asyncio.run(pa.bootstrap())
        self.assertIn("scene_html", res)
        self.assertNotIn("vendor_js", res)
        self.assertNotIn("<!--THREE_VENDOR-->", res["scene_html"])
        self.assertIn("var __THREE", res["scene_html"])


class TtsCleanupTest(unittest.TestCase):
    def test_tts_deletes_all_provider_files(self):
        import asyncio

        with tempfile.TemporaryDirectory() as d:
            main = pathlib.Path(d) / "audio.wav"
            part = pathlib.Path(d) / "audio-part2.wav"
            main.write_bytes(b"RIFF0000")
            part.write_bytes(b"RIFF1111")

            class NS:
                pass

            svc = NS()
            svc.services = NS()
            svc.services.media = NS()
            audio = NS()
            audio.paths = [str(main), str(part)]
            audio.provider = "fake"
            svc.services.media.synthesize = lambda text: audio
            orig = pa._dashboard_services
            pa._dashboard_services = svc
            try:
                res = asyncio.run(pa.tts({"text": "hallo"}))
            finally:
                pa._dashboard_services = orig
            self.assertTrue(res.get("ok"))
            self.assertFalse(main.exists(), "main TTS temp file must be deleted")
            self.assertFalse(part.exists(), "TTS part temp file must be deleted")


class DeskSitClipTest(unittest.TestCase):
    """The authored Sit clip contains sit -> roll forward -> roll back -> stand.
    The desk entry trims it at 2.5 s (seated, rolled forward); Relax/Type must
    continue from that exact pose, for the avatar and the DeskChair module."""

    ROOM = API_PATH.parent.parent / "assets" / "room"

    @staticmethod
    def _load(path):
        import json, struct

        data = path.read_bytes()
        assert data[:4] == b"glTF"
        off, j, binc = 12, None, b""
        while off + 8 <= len(data):
            clen, ctype = struct.unpack_from("<II", data, off)
            chunk = data[off + 8 : off + 8 + clen]
            if ctype == 0x4E4F534A:
                j = json.loads(chunk)
            elif ctype == 0x004E4942:
                binc = chunk
            off += 8 + clen
        return j, binc

    @staticmethod
    def _acc(j, b, i):
        import struct

        a = j["accessors"][i]
        bv = j["bufferViews"][a["bufferView"]]
        n = {"SCALAR": 1, "VEC3": 3, "VEC4": 4}[a["type"]]
        off = bv.get("byteOffset", 0) + a.get("byteOffset", 0)
        return [struct.unpack_from("<" + "f" * n, b, off + 4 * n * k) for k in range(a["count"])]

    def _pose(self, j, b, clip, tsec):
        import bisect

        out = {}
        for c in clip["channels"]:
            node = j["nodes"][c["target"]["node"]]["name"]
            path = c["target"]["path"]
            s = clip["samplers"][c["sampler"]]
            t = [x[0] for x in self._acc(j, b, s["input"])]
            v = self._acc(j, b, s["output"])
            if tsec <= t[0]:
                val = v[0]
            elif tsec >= t[-1]:
                val = v[-1]
            else:
                i = bisect.bisect_right(t, tsec) - 1
                f = (tsec - t[i]) / (t[i + 1] - t[i])
                val = tuple(v[i][k] * (1 - f) + v[i + 1][k] * f for k in range(len(v[i])))
            out[(node, path)] = val
        return out

    def test_sit_cut_matches_relax_start(self):
        for name in ("Animations-no-tail.glb", "DeskChair.glb"):
            j, b = self._load(self.ROOM / name)
            clips = {a["name"]: a for a in j["animations"]}
            cut = self._pose(j, b, clips["Sit"], 2.5)
            loop = self._pose(j, b, clips["Relax"], 0.0)
            shared = [k for k in cut if k in loop]
            self.assertTrue(shared, name)
            worst = max(max(abs(x - y) for x, y in zip(cut[k], loop[k])) for k in shared)
            self.assertLess(worst, 0.05, f"{name}: Sit@2.5 != Relax@0 ({worst:.3f})")

    def test_scene_trims_desk_sit_for_avatar_and_modules(self):
        html = (API_PATH.parent.parent / "assets" / "scene.html").read_text()
        self.assertIn("const DESK_SIT_CUT_SEC = 2.5", html)
        self.assertGreaterEqual(html.count("trimSceneClip(c)"), 2, "avatar + module clip loaders must both trim scene clips")


class BedClipTest(unittest.TestCase):
    """Lie/GetUp are round-trip clips too: trim them so Sleep and Walk join
    without standing up / lying back down, and the standing pose sits on the
    Einstieg anchor while the Sleep pose sits on the bed rig anchor."""

    ROOM = API_PATH.parent.parent / "assets" / "room"

    def _clips(self, name="Animations-no-tail.glb"):
        j, b = DeskSitClipTest._load(self.ROOM / name)
        return j, b, {a["name"]: a for a in j["animations"]}

    def _dist(self, j, b, ca, ta, cb, tb):
        pa = DeskSitClipTest()._pose(j, b, ca, ta)
        pb = DeskSitClipTest()._pose(j, b, cb, tb)
        keys = [k for k in pa if k in pb]
        self.assertTrue(keys)
        return max(max(abs(x - y) for x, y in zip(pa[k], pb[k])) for k in keys)

    def test_lie_ends_in_sleep_pose(self):
        j, b, c = self._clips()
        self.assertLess(self._dist(j, b, c["Lie"], 3.0, c["Sleep"], 0.0), 0.05)
        self.assertGreater(self._dist(j, b, c["Lie"], 3.0, c["Sleep"], 0.0), -1)

    def test_getup_starts_lying_and_ends_standing_like_lie_start(self):
        j, b, c = self._clips()
        self.assertLess(self._dist(j, b, c["GetUp"], 0.0, c["Sleep"], 0.0), 0.05)
        self.assertLess(self._dist(j, b, c["GetUp"], 3.4, c["Lie"], 0.0), 0.05)

    def test_bed_standing_pose_lands_on_einstieg_anchor(self):
        j, b, c = self._clips()
        # Becken translation of the standing bed pose (Lie@0) in rig units * avatar scale,
        # rotated by the rig anchor yaw 180 => module-local anchor offset.
        pose = DeskSitClipTest()._pose(j, b, c["Lie"], 0.0)
        tx, ty, tz = pose[("Becken", "translation")]
        scale, yaw = 0.175, 3.141592653589793
        import math

        x = tx * scale * math.cos(yaw) + tz * scale * math.sin(yaw)
        z = -tx * scale * math.sin(yaw) + tz * scale * math.cos(yaw)
        self.assertAlmostEqual(x, 0.775, delta=0.03)
        self.assertAlmostEqual(z, 0.037, delta=0.03)

    def test_phase_events_do_not_cut_transition_clips(self):
        html = (API_PATH.parent.parent / "assets" / "scene.html").read_text()
        self.assertIn("if (pendingOnce) return", html)
        self.assertIn("playOnceThen('Sit', null, () => applyPhaseAction())", html)

    def test_scene_trims_bed_clips_and_uses_einstieg(self):
        html = (API_PATH.parent.parent / "assets" / "scene.html").read_text()
        self.assertIn("BED_CLIP_TRIMS", html)
        self.assertIn("rigAnchor: 'A2'", html)


class PackIntegrationTest(unittest.TestCase):
    """New Wohnstudio pack: clocks settings, wall photo, dining spoons on table,
    cabinet drawers, fridge station, new avatar (Riva as Hermobot)."""

    ROOM = API_PATH.parent.parent / "assets" / "room"

    def test_clocks_settings_validation(self):
        c = pa._clean_clocks({"zone": "Asia/Tokyo", "format": "12", "date": False, "seconds": True})
        self.assertEqual(c, {"zone": "Asia/Tokyo", "format": "12", "date": False, "seconds": True})
        bad = pa._clean_clocks({"zone": "bad zone!", "format": "x", "date": 1})
        self.assertEqual(bad["zone"], pa.DEFAULTS["clocks"]["zone"])
        self.assertEqual(bad["format"], "24")
        self.assertTrue(bad["date"])

    def test_lights_settings_validation(self):
        c = pa._clean_lights({"on": False, "multi": False, "power": 999, "spread": 1, "tint": "#AABBCC"})
        for k, v in {"on": False, "multi": False, "power": 300, "spread": 5, "tint": "#aabbcc"}.items():
            self.assertEqual(c[k], v, k)
        bad = pa._clean_lights({"tint": "red", "power": "x"})
        self.assertEqual(bad["tint"], "#32cfff")
        self.assertEqual(bad["power"], 100)

    def test_photo_roundtrip(self):
        with tempfile.TemporaryDirectory() as d:
            orig = pa._hermes_home
            pa._hermes_home = lambda: pathlib.Path(d)
            try:
                self.assertEqual(pa._photo_payload(), "")
                res = __import__("asyncio").run(pa.put_photo({"dataUrl": "data:image/png;base64,AAAA"}))
                self.assertTrue(res["ok"])
                self.assertEqual(pa._photo_payload(), "data:image/png;base64,AAAA")
                with self.assertRaises(Exception):
                    __import__("asyncio").run(pa.put_photo({"dataUrl": "not-an-image"}))
            finally:
                pa._hermes_home = orig

    def test_new_modules_and_files_exist(self):
        mods = json.loads((self.ROOM / "Module.json").read_text(encoding="utf-8"))
        for key in ("Fridge", "Cabinet", "DiningGroup", "Spoon", "LightPanel", "PictureFrame",
                    "Television", "AnalogClock", "DigitalClock"):
            self.assertIn(key, mods, key)
            self.assertTrue((self.ROOM / mods[key]["file"]).is_file(), mods[key]["file"])
        self.assertEqual(mods["Fridge"]["clips"], ["FridgeOpen", "FridgeSearch", "FridgeClose"])
        self.assertEqual(mods["Cabinet"]["clips"], ["Rummage", "Drawer1", "Drawer2", "Drawer3"])
        self.assertEqual(mods["DiningGroup"]["file"], "DiningGroup.glb")

    def test_dining_spoons_rest_on_table(self):
        import struct

        raw = (self.ROOM / "DiningGroup.glb").read_bytes()
        jlen = int.from_bytes(raw[12:16], "little")
        doc = json.loads(raw[20:20 + jlen])
        nodes = doc["nodes"]
        spoons = [n for n in nodes if str(n.get("name", "")).startswith("Loeffel_")]
        self.assertEqual(len(spoons), 4)
        for n in spoons:
            t = n.get("translation")
            self.assertIsNotNone(t, n.get("name"))
            self.assertAlmostEqual(t[1], 0.786, places=2)  # table height, not 0 (under chair)

    def test_video_roundtrip(self):
        with tempfile.TemporaryDirectory() as d:
            orig = pa._hermes_home
            pa._hermes_home = lambda: pathlib.Path(d)
            try:
                self.assertEqual(pa._video_payload(), "")
                res = __import__("asyncio").run(pa.put_video({"dataUrl": "data:video/mp4;base64,AAAA"}))
                self.assertTrue(res["ok"])
                self.assertEqual(pa._video_payload(), "data:video/mp4;base64,AAAA")
                with self.assertRaises(Exception):
                    __import__("asyncio").run(pa.put_video({"dataUrl": "data:image/png;base64,AAAA"}))
            finally:
                pa._hermes_home = orig

    def test_scene_has_clocks_media_drawers_fridge_and_lips(self):
        html = (API_PATH.parent.parent / "assets" / "scene.html").read_text(encoding="utf-8")
        for needle in ("setupWallModule", "imageOrientation: 'from-image'", "flipY = false", "VideoTexture", "setVideo", "setupStudioLighting", "applyStudioLighting", "changePanelColor", "HemisphereLight(0xfffaff, 0xbfbad9, 1.53)", "NoToneMapping", "name === 'lights'", "applyLightCommand", "name === 'light'",
                       "FridgeOpen", "FridgeSearch", "FridgeClose", "Drawer1", "Drawer2", "Drawer3",
                       "name === 'clocks'", "name === 'lips'", "1.3107864105900364", "updateClocks"):
            self.assertIn(needle, html, needle)

    def test_plugin_interim_lips_and_clock_ui(self):
        js = (API_PATH.parent.parent / "desktop" / "plugin.js").read_text(encoding="utf-8")
        self.assertIn("name: 'lips'", js)
        self.assertIn("nook-set-clock-zone", js)
        self.assertIn("scene.lights", js)
        self.assertIn("nook-set-video", js)
        self.assertIn("framePhoto", js)
        self.assertIn("tvVideo", js)

    def test_riva_asset_is_hermobot(self):
        self.assertTrue((self.ROOM / "Hermobot.glb").is_file())
        self.assertFalse((self.ROOM / "Riva.glb").exists())
        self.assertEqual(pa._BUILTIN_AVATAR_FILES.get("hermobot"), "Hermobot.glb")

    def test_shared_animation_sets_have_new_clips(self):
        import struct

        def read(path):
            raw = path.read_bytes()
            jlen = int.from_bytes(raw[12:16], "little")
            doc = json.loads(raw[20:20 + jlen])
            off = 20 + jlen + 8
            binc = raw[off:]
            return doc, binc

        def dur(doc, binc, anim):
            acc = doc["accessors"][anim["samplers"][0]["input"]]
            if "max" in acc:
                return acc["max"][0]
            bv = doc["bufferViews"][acc["bufferView"]]
            start = bv.get("byteOffset", 0) + acc.get("byteOffset", 0)
            return struct.unpack_from("<f", binc, start + (acc["count"] - 1) * 4)[0]

        for fname in ("Animations-no-tail.glb", "Animations-with-tail.glb"):
            doc, binc = read(self.ROOM / fname)
            clips = {a["name"]: a for a in doc.get("animations", [])}
            for name in ("Walk", "LookOut", "Clap", "Cheer", "Laugh", "BellyRub",
                         "Drawer1", "Drawer2", "Drawer3", "FridgeOpen", "FridgeSearch",
                         "FridgeClose", "PanelUse", "DockEnter"):
                self.assertIn(name, clips, f"{fname}: {name}")
            self.assertAlmostEqual(dur(doc, binc, clips["Walk"]), 0.9667, delta=0.01)
            self.assertAlmostEqual(dur(doc, binc, clips["LookOut"]), 14.0, delta=0.05)
            self.assertEqual(doc.get("skins", []), [])
            # only tiny morph-placeholder meshes are allowed (for weights tracks)
            self.assertLessEqual(len(doc.get("meshes", [])), 9)

    def test_avatars_have_no_embedded_animations(self):
        import struct

        def anim_count(path):
            raw = path.read_bytes()
            jlen = int.from_bytes(raw[12:16], "little")
            doc = json.loads(raw[20:20 + jlen])
            return len(doc.get("animations") or []), len(doc.get("skins") or [])

        for fname in ("Herman.glb", "Hermine.glb", "Hermobot.glb"):
            anims, skins = anim_count(self.ROOM / fname)
            self.assertEqual(anims, 0, f"{fname} must use the shared animation sets")
            self.assertEqual(skins, 1, fname)
        html = (API_PATH.parent.parent / "assets" / "scene.html").read_text(encoding="utf-8")
        self.assertIn("sanitizeNodeName", html)

    def test_howlmes_avatar_in_repo(self):
        self.assertTrue((self.ROOM / "Howlmes.glb").is_file())
        self.assertEqual(pa._BUILTIN_AVATAR_FILES.get("howlmes"), "Howlmes.glb")
        names = [a["value"] for a in pa._avatar_choices()]
        self.assertIn("howlmes", names)

    def test_dock_uses_root_rig_anchor(self):
        html = (API_PATH.parent.parent / "assets" / "scene.html").read_text(encoding="utf-8")
        self.assertIn("rigAnchor: 'A10_Root'", html)
        self.assertIn("anchor: 'A10_Zugang'", html)

    def test_wall_finish_settings(self):
        c = pa._clean_lights({
            "wall": "#AABBCC", "wallLeft": "#112233", "ink": "#445566",
            "paper": "linen", "paperSize": 400,
        })
        self.assertEqual(c["wall"], "#aabbcc")
        self.assertEqual(c["wallLeft"], "#112233")
        self.assertEqual(c["ink"], "#445566")
        self.assertEqual(c["paper"], "linen")
        self.assertEqual(c["paperSize"], 80)  # out of range -> keep default
        html = (API_PATH.parent.parent / "assets" / "scene.html").read_text(encoding="utf-8")
        for needle in ("prepareFinish", "paintPaper", "applyFinish", "paperMaps", "paperSize"):
            self.assertIn(needle, html)
        js = (API_PATH.parent.parent / "desktop" / "plugin.js").read_text(encoding="utf-8")
        self.assertIn("roomFinish", js)
        self.assertIn("finish_wallLeft", js)

    def test_free_standing_random_gestures(self):
        html = (API_PATH.parent.parent / "assets" / "scene.html").read_text(encoding="utf-8")
        for needle in ("startFreeStanding", "updateFreeStanding", "pickFreeGesture", "FREE_GESTURES",
                       "0.75 + Math.random() * 0.5", "Cooldown 5", "startFreeStanding()", "const FREE_GESTURES = ['Ponder']", "EMOTE_BODY", "playSeatedBodyEmote", "makeClipAdditive", "EMOTE_LOWER_RE", "setTvPower", "name === 'tv'"):
            self.assertIn(needle, html, needle)
        self.assertNotIn("state.station = 'roam'\n    playLoop('Ponder')", html)

    def test_procedural_relax(self):
        html = (API_PATH.parent.parent / "assets" / "scene.html").read_text(encoding="utf-8")
        for needle in ("PROC_RELAX_BONES", "startProceduralRelax", "updateProceduralRelax", "stopProceduralRelax", "if (name === 'Relax')"):
            self.assertIn(needle, html, needle)

    def test_files_drawer_cycle(self):
        html = (API_PATH.parent.parent / "assets" / "scene.html").read_text(encoding="utf-8")
        for needle in ("nextFilesDrawer", "playFilesDrawer", "others.length ? others : list", "actions[name] ? name : nextFilesDrawer"):
            self.assertIn(needle, html, needle)

    def test_shared_set_keeps_morph_weights(self):
        import struct

        raw = (self.ROOM / "Animations-no-tail.glb").read_bytes()
        jlen = int.from_bytes(raw[12:16], "little")
        doc = json.loads(raw[20:20 + jlen])
        charge = next(a for a in doc["animations"] if a["name"] == "ChargeIdle")
        wtargets = {doc["nodes"][ch["target"]["node"]]["name"] for ch in charge["channels"] if ch["target"]["path"] == "weights"}
        self.assertIn("LED0", wtargets)
        self.assertIn("LED1", wtargets)
        self.assertIn("Akku0", wtargets)
        # weights tracks need a morph mesh on the target node so GLTFLoader builds them
        by_name = {n.get("name"): n for n in doc["nodes"]}
        for name, count in (("LED0", 14), ("LED1", 13), ("LED-1", 13), ("Akku0", 1)):
            mesh = doc["meshes"][by_name[name]["mesh"]]
            prim = mesh["primitives"][0]
            self.assertEqual(len(prim["targets"]), count, name)
            if count > 1:
                self.assertIn("Standby", mesh["extras"]["targetNames"])
        html = (API_PATH.parent.parent / "assets" / "scene.html").read_text(encoding="utf-8")
        self.assertIn("setShape('Standby', 0)", html)

    def test_corner_light_removed(self):
        html = (API_PATH.parent.parent / "assets" / "scene.html").read_text(encoding="utf-8")
        self.assertNotIn("[-1.3, 1.0, -3.78, 1, 0xffb565]", html)

    def test_station_exits_clean(self):
        import struct

        html = (API_PATH.parent.parent / "assets" / "scene.html").read_text(encoding="utf-8")
        for needle in ("exit: ['StandUp']", "exit: ['CouchUp']", "DESK_STANDUP_CUT_SEC", "state.queuedGo", "state.exitingStation"):
            self.assertIn(needle, html, needle)
        # StandUp is a round-trip clip: trimmed at 2.9 s it ends in the standing Sit@0 pose
        raw = (self.ROOM / "Animations-no-tail.glb").read_bytes()
        jlen = int.from_bytes(raw[12:16], "little")
        doc = json.loads(raw[20:20 + jlen])
        off = 20 + jlen + 8
        binc = raw[off:]

        def acc(i):
            a = doc["accessors"][i]
            bv = doc["bufferViews"][a["bufferView"]]
            o = bv.get("byteOffset", 0) + a.get("byteOffset", 0)
            ct = {5126: "f", 5123: "H", 5125: "I", 5121: "B"}[a["componentType"]]
            n = {"SCALAR": 1, "VEC3": 3, "VEC4": 4}[a["type"]]
            sz = struct.calcsize(ct) * n
            st = bv.get("byteStride", sz)
            return [struct.unpack_from("<" + ct * n, binc, o + k * st) for k in range(a["count"])]

        nodes = doc["nodes"]
        clips = {a["name"]: a for a in doc["animations"]}

        def pose(name, t):
            out = {}
            for ch in clips[name]["channels"]:
                s = clips[name]["samplers"][ch["sampler"]]
                times = [x[0] for x in acc(s["input"])]
                vals = acc(s["output"])
                i = min(range(len(times)), key=lambda k: abs(times[k] - t))
                tn = ch["target"].get("node")
                out[(nodes[tn].get("name") if tn is not None else "?", ch["target"]["path"])] = vals[i]
            return out

        a = pose("StandUp", 2.9)
        b = pose("Sit", 0.0)
        dist = max(max(abs(x - y) for x, y in zip(a[k], b[k])) for k in set(a) & set(b))
        self.assertLess(dist, 0.06, f"StandUp@2.9 should end in the standing Sit@0 pose ({dist})")

    def test_free_stand_relaxed_pose(self):
        html = (API_PATH.parent.parent / "assets" / "scene.html").read_text(encoding="utf-8")
        for needle in ("FREE_STAND_BONES", "updateFreeStandIdle", "actions['BellyRub'] || actions['Sit']", "lastVideoSrc"):
            self.assertIn(needle, html, needle)

    def test_multiple_cabinets(self):
        html = (API_PATH.parent.parent / "assets" / "scene.html").read_text(encoding="utf-8")
        for needle in ("filesCabinetList", "chooseFilesCabinet", "state.cabinets.push", "lastFilesCabinetInst", "otherCabinet", "keyCounts[it.key]"):
            self.assertIn(needle, html, needle)

    def test_meeting_natural_speech_and_reveal(self):
        js = (API_PATH.parent.parent / "desktop" / "plugin.js").read_text(encoding="utf-8")
        for needle in ("surface: 'voice-live'", "startMeetReveal", "meetReveal.pending", "speechWillSpeak",
                       "Technische Einzelteile"):
            self.assertIn(needle, js, needle)
        # full cleaned reply is spoken: no 3-sentence / 300-char cut any more
        self.assertNotIn("return out.slice(0, 3)", js)
        self.assertNotIn("Kurz halten: gesprochen wird nur der Anfang", js)
        # node cross-check with real samples (skipped when node is unavailable)
        try:
            node = subprocess.run(["node", "--version"], capture_output=True, text=True, timeout=5)
        except Exception:
            node = None
        if node and node.returncode == 0:
            k = js.index("const SPEECH_GENERIC")
            j = js.index("async function synthSentence")
            script = js[k:j] + """
const sample = "Der TV war noch an im Hintergrund, ich hab ihn ausgeschaltet. Die Dateien liegen unter /home/felix/x und die Config ist in settings.json. Sprechen wir weiter. Noch ein letzter Satz.";
const out = cleanForSpeech(sample);
console.log(JSON.stringify({ out, sentences: splitSentences(out) }));
"""
            r = subprocess.run(["node", "-e", script], capture_output=True, text=True, timeout=20)
            self.assertEqual(r.returncode, 0, r.stderr)
            res = json.loads(r.stdout)
            self.assertIn("Noch ein letzter Satz", res["out"])
            self.assertNotIn("settings.json", res["out"])
            self.assertNotIn("/home/felix/x", res["out"])
            self.assertGreaterEqual(len(res["sentences"]), 3)

    def test_media_playlists_and_room_config(self):
        aio = __import__("asyncio")
        img = "data:image/png;base64,AAAA"
        vid = "data:video/mp4;base64,BBBB"
        with tempfile.TemporaryDirectory() as d:
            orig = pa._hermes_home
            pa._hermes_home = lambda: pathlib.Path(d)
            try:
                res = aio.run(pa.put_media_one("PictureFrame", {"seconds": 4, "items": [
                    {"kind": "image", "name": "a.png", "dataUrl": img},
                    {"kind": "video", "name": "b.mp4", "dataUrl": vid},
                    {"kind": "image", "name": "bad", "dataUrl": "nope"},
                ]}))
                self.assertEqual(res["playlist"]["seconds"], 4)
                self.assertEqual([it["kind"] for it in res["playlist"]["items"]], ["image", "video"])
                self.assertEqual(pa._media_all()["PictureFrame"]["seconds"], 4)
                # empty playlist stays empty (no legacy reseed)
                aio.run(pa.put_media_one("Television", {"seconds": 3, "items": []}))
                self.assertEqual(pa._media_playlist("Television")["items"], [])
                with self.assertRaises(Exception):
                    aio.run(pa.put_media_one("Unknown", {"items": []}))
            finally:
                pa._hermes_home = orig
        html = (API_PATH.parent.parent / "assets" / "scene.html").read_text(encoding="utf-8")
        self.assertIn("let tvOn = false", html)
        self.assertNotIn("tvOn = true", html)
        for needle in ("setMediaPlaylist", "advanceMedia", "el.onended", "imageOrientation: 'from-image'"):
            self.assertIn(needle, html, needle)
        mods = json.loads((self.ROOM / "Module.json").read_text(encoding="utf-8"))
        self.assertIn("media", mods["PictureFrame"]["config"])
        self.assertIn("media", mods["Television"]["config"])
        js = (API_PATH.parent.parent / "desktop" / "plugin.js").read_text(encoding="utf-8")
        self.assertIn("def.config.media", js)
        self.assertIn("addMediaFiles", js)

    def test_per_wall_paper(self):
        c = pa._clean_lights({"paperLeft": "stripes", "paperRight": "leaves", "paperBack": "plain", "paperFront": "deco", "paperSize": 90})
        self.assertEqual((c["paperLeft"], c["paperRight"], c["paperBack"], c["paperFront"]), ("stripes", "leaves", "plain", "deco"))
        bad = pa._clean_lights({"paperLeft": "nope"})
        self.assertIn(bad["paperLeft"], ("strokes", "plain", "linen", "stripes", "deco", "leaves", "diamonds"))
        html = (API_PATH.parent.parent / "assets" / "scene.html").read_text(encoding="utf-8")
        for needle in ("paperForSurface", "paperBack: 'strokes'", "paperLeft: patterns.includes(raw.paperLeft)"):
            self.assertIn(needle, html, needle)
        js = (API_PATH.parent.parent / "desktop" / "plugin.js").read_text(encoding="utf-8")
        for needle in ("wallPatterns", "data-paper", "paperBack', 'paperFront', 'paperLeft', 'paperRight"):
            self.assertIn(needle, js, needle)

    def test_files_drawer_handover_and_rummage_hands(self):
        html = (API_PATH.parent.parent / "assets" / "scene.html").read_text(encoding="utf-8")
        self.assertIn("function retireAction", html)
        self.assertIn("tameRummageClip", html)
        self.assertIn("track.name.endsWith('.quaternion')", html)
        # finished handler no longer stops the action before the next clip starts
        fin = html[html.index("function playOnceThen(name, after, afterFn)"):html.index("function playOnceThenChain")]
        self.assertNotIn("pendingOnce = null\n    a.stop()", fin)
        self.assertIn("retireAction(a)", fin)

    def test_walk_starts_after_clip_evaluated(self):
        html = (API_PATH.parent.parent / "assets" / "scene.html").read_text(encoding="utf-8")
        self.assertIn("waitFrames: 0", html)
        step = html[html.index("function stepWalker(dt)"):html.index("/* Build", html.index("function stepWalker(dt)"))]
        guard = step.index("if (walker.waitFrames > 0)")
        move = step.index("walker.speed * dt")
        self.assertLess(guard, move)
        self.assertGreaterEqual(html.count("walker.waitFrames = 1"), 2)


if __name__ == "__main__":
    unittest.main()
