# Local voice dictation in Rundix

Owner decisions (2027-01-02): Rundix has its own implementation and does not depend on any other extension; recognition is local; the Russian/English model ships inside the VSIX; the Kazakh model is downloaded from Hugging Face only after the user agrees.

Finish line: tests and package audit are green, and the owner dictates a phrase in Rundix and sees it in the input field. Text is sent only when the user presses Send (owner, 2027-01-02: Send works during a recording, like in messengers).

## Facts already verified

- A VS Code webview has no microphone access, so the extension side must record.
- PvRecorder 1.2.9 (npm integrity checked) loads in the VS Code 43.8 Electron Node runtime and lists a microphone. 16 kHz mono Int16.
- TinyASR WASM (`tinyasr-relaxed.wasm`, one thread) runs in the same runtime: load about 0.6 s, 25 s of Russian speech in 2.1 s, real Kazakh recordings at 0.19 of real time.

## Design

1. `runtime/dictation-worker.cjs`: a child process (`process.execPath`, `ELECTRON_RUN_AS_NODE=1`, IPC). It records with PvRecorder and feeds TinyASR while recording, so the end is quick. It isolates native crashes and frees memory on exit. Audio stays in memory: never on disk, in logs or on the network.
2. `runtime/dictation-engine.cjs`: TinyASR wrapper, pure and testable with supplied Float32 audio. Falls back from the relaxed to the plain WASM. Ports the "gaps" second look from Caplayer (Apache-2.0, same owner).
3. `runtime/dictation-models.cjs`: bundled model path; the Kazakh download. Fixed URL and commit, HTTPS only, bounded size and time, cancellable, gunzip, SHA-256 of the unpacked file, temporary file then atomic rename in `globalStorage/dictation-models/`. A damaged file is never used.
4. `runtime/dictation.cjs`: controller. One recording per window, owned by a session key and a request id. Late results from a cancelled or replaced recording are dropped. Limit 10 minutes, then it finishes and keeps the text. Hiding or recreating the page stops recording and saves the result to the owning draft. A pending model download may finish without starting the microphone. Closing the session or panel cancels. The worker streams sentences for recovery after interruption.
5. `ui/dictation.js` + CSS: microphone button and language choice in the composer; recording state with timer and live waveform beside Send; Stop (to the draft), Send (finish and send) and Cancel (Esc after menus and dialogs). Draft acknowledgements use the recording ID so reloading cannot insert a result twice.

## Checklist

- [x] Engine, worker, models, controller
- [x] Composer UI, Russian and English, both themes, narrow and wide
- [x] Tests, notices, README, CHANGELOG, version, package audit
- [x] Independent review
- [x] Live Kazakh download through the product code
- [x] Moving a chat finishes the recording first; an oversized draft does not leave dictation busy
- [x] Replacement dictionary: `rundix.dictationDictionary` (an array, so removed defaults stay removed), edited from the RU/KK menu, applied by the host before delivery
- [x] New chat defaults for all projects: GPT-6.3-Astra, Medium; access stays `workspace` for everyone, the owner sets `full` in their own settings
- [x] Messenger-style recording with a waveform; Send finishes and sends
- [ ] Owner's live check with a real microphone
- [ ] Publication to GitHub and Marketplace, only after the owner approves
