"""Backend unit checks for hermes-nook (run with the Hermes Python).

Covers the profile-lookup fail-closed contract: if the host cannot resolve the
profile home, the plugin must fail instead of silently touching ~/.hermes.
"""
import importlib.util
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


if __name__ == "__main__":
    unittest.main()
