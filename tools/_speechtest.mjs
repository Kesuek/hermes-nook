
import { __test } from '../desktop/plugin.js'
const samples = [
  "Ja, das ist die VoxCPM2-Latenz auf dem Mac: ich hab's gerade nachgemessen, **16,7 s für einen kurzen Satz** (vormittags waren es 6–10 s; warm/kalt schwankt). Die Kette selbst ist ok — Text rein, WAV (184 KB) zurück, `provider: novaforge-tts`.",
  "Bitte einmal Plugins-Seite → `felix-avatar` **Update** + ⌘K Reload, z.B. mit plugins/felix-avatar … u.a. TTS/STT ca. 3 min, ggf. OK 👍",
  "Die Datei `plugin_api.py` (ganz unten) nutzt tts.providers.novaforge-tts.voice & https://example.com/abc?x=1 — vgl. Abs. 2, Nr. 5, 50% bzw. max. 3 Stück."
]
for (const s of samples) {
  console.log('IN :', s)
  console.log('OUT:', __test.cleanForSpeech(s))
  console.log('SENT:', JSON.stringify(__test.splitSentences(__test.cleanForSpeech(s))))
  console.log('---')
}
