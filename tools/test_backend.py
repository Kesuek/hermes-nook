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


if __name__ == "__main__":
    unittest.main()
