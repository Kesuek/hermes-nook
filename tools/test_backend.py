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


if __name__ == "__main__":
    unittest.main()
