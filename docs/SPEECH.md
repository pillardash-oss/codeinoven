# Local speech

CodeInOven treats speech as an app-owned local subsystem. The renderer captures audio, but it does not run inference, read model files, or receive absolute paths from the application data directory. Typed IPC connects the renderer to bounded main-process services and packaged workers.

## Runtime policy

The recommended runtime is platform-specific:

| Platform | Architecture  | Recommended runtime |
| -------- | ------------- | ------------------- |
| macOS    | Apple Silicon | MLX                 |
| Windows  | x64           | sherpa-onnx         |
| Linux    | x64 or arm64  | sherpa-onnx         |

The macOS package targets Apple Silicon. Intel macOS is not a supported target.

A user may override the recommendation with another installed, compatible runtime. An unavailable override fails with a compatibility error; CodeInOven never changes runtime, model, or network path silently after a failure.

Runtime executables and native libraries ship inside the application. The packaged feature never resolves a speech worker from `PATH` and never requires Bun, Python, or an interactive shell. Model weights are separate downloads and never belong in the application bundle.

Chromium's MediaRecorder output is decoded to mono 16 kHz WAV by the pinned packaged `ffmpeg-static` executable inside the sherpa worker thread before ASR. Decoding never runs on the renderer or Electron main event loop, and its temporary WAV is removed after inference.

## Model catalog and admission

`resources/speech/model-catalog.json` groups artifacts by logical family while keeping runtime-specific facts separate. A shared family name does not promise equal latency, memory use, accuracy, language coverage, voices, or licensing.

The initial families are:

- Parakeet TDT 0.6B v2 (English-optimized) and v3 (multilingual) for local ASR through sherpa-onnx, and through the packaged Core ML worker on Apple Silicon Parakeet variants are ranked first in the ASR tab.
- Fluid Speech Mini (English-only) for local ASR through Core ML on Apple Silicon a Parakeet TDT conversion compressed from Parakeet TDT 0.6B v3 and Moondream Parakeet Ultra. It is listed as an additional English option for dictation, ranked inside the Parakeet group ahead of Whisper, and it has deliberately not replaced v2: the published measurements never compare the two on the same clips, and Fluid Speech Mini's clearest advantage is holding on to the speaker when a second voice is in the room, while the larger Parakeet models stay ahead of it under steady traffic noise. The artifact requires attribution to FluidVoice, NVIDIA, and Moondream under CC BY 4.0.
- Whisper Base for local ASR through MLX or sherpa-onnx ranked after Parakeet, with runtime badges and Hugging Face links.
- Cohere Transcribe 2.0 Nano (Apache-2.0, 450M) for local ASR through Core ML on Apple Silicon, ranked after the Parakeet and Fluid Speech Mini options and ahead of Whisper. It is the only multilingual option at this size: 14 languages, automatic language detection, and word timestamps from the checkpoint's own alignment heads. Measured on six real CodeInOven recordings (2.9 s to 200 s), its normalized word error rate against the same clips' Parakeet TDT v2 transcripts was 12.4% over 371 reference words, so Parakeet stays the English default and the card says so. Its 200 s recording transcribed in 3.28 s on an Apple M1 Pro (61x real time) with a 258 MB peak resident set, which makes it the cheapest multilingual model here to keep resident.

### Core ML ASR bundles

A Core ML ASR artifact is self-contained: `Preprocessor.mlmodelc`, `Encoder.mlmodelc`, `Decoder.mlmodelc`, `JointDecision.mlmodelc`, and the model's own `parakeet_vocab.json` are installed together, and the packaged worker loads them directly from the installed directory. Nothing is resolved from a repository folder layout and nothing is fetched at load time, so a compressed conversion runs without a dedicated branch in the runtime library. The transducer contract is read from the model instead of its folder name: each model publishes a vocabulary exactly as wide as the tokens it reserves, and that width separates the English 0.6B v2 contract (1031 entries, blank id 1024) from the v3 contract (8192 entries, blank id 8192). An artifact that is not self-contained falls back to the runtime library's own repository-based loader. The runtime library routes Fluid Speech Mini through the same v3 transducer decoder it uses for Parakeet v3, so the v3 contract read from the vocabulary is the model's own contract rather than an approximation. Whole-recording decoding does not truncate: one 7.5 minute recording that carries 128 seconds of trailing silence transcribed to the same text whether it was submitted whole or as three separate 110 second clips. The first load of Fluid Speech Mini's 233 MB quantized encoder compiles it for the Neural Engine and takes about 30 s with a 324 MB peak on an Apple M1 Pro; later loads reuse the Core ML bundle cache and take about 2 s, which is what the resident-model policy is for.

A Cohere Transcribe bundle is detected the same way, from its own files rather than its folder name: any of `cohere_encoder.mlmodelc` / `cohere_encoder_v2.mlmodelc` / `cohere_encoder_v3.mlmodelc`, a cache-external decoder, and `vocab.json`. `cohere_encoder_v3` and `cohere_decoder_cache_external_v4` are what the shipped artifact installs, because the earlier exports build their RMSNorm squares with an fp16 `pow` that some Neural Engines get wrong. The checkpoint is read out of the installed decoder instead of assumed from the repository: the worker loads the decoder descriptor once, counts `k_cache_N` / `v_cache_N` input pairs and reads the KV-head extent of `k_cache_0`, so 4 layers and 4 KV heads resolve to 2.0 Nano, 8 and 4 to 2.0, and 8 and 8 to 03-2026. `cohere_alignment_head.mlmodelc` plus `alignment_tokenizer.json` are optional and only add word timings, which the worker reports through the same timed-transcript path sherpa-onnx uses, so video captions get word times from this model too. Cohere Transcribe keeps audio to 35 s windows with a 5 s overlap in the runtime library, so a long recording is windowed there rather than in this app, and dictation asks for its `clean` transcript mode: fillers and false starts are dropped before the transcript ever reaches cleanup. The model itself is beta in the runtime library it comes from.

- Kokoro English for local TTS through MLX or sherpa-onnx shown in the TTS tab with **MLX / ONNX** runtime badges and Hugging Face links.
- Qwen3 1.7B and 0.6B official GGUF Q8_0 quantizations for local **instruct** cleanup and lesson learning.
- superwhisper **S1 mini** GGUF Q4_K_M a purpose-trained English dictation normalizer (punctuation, truecasing, filler removal, inverse text normalization). It speaks a fixed control-line protocol rather than free instructions: CodeInOven sends its exact trained system prompt plus `[Styling: semi-formal] [Structure: prose] [Context: general]`, and never injects lessons into it. S1 mini performs **cleanup only**; lesson learning runs through the conversation provider's cheapest model (title-route), with the Qwen3 instruct models as the offline fallback.

Both families run through a llama.cpp `llama-server` process that is either discovered on the machine or downloaded at the user's request; see the llama.cpp runtime section below. The server is always started with `--jinja --chat-template-kwargs '{"enable_thinking":false}'` because every supported cleanup model was trained with thinking off.

### llama.cpp runtime (discover or download)

Transcript cleanup and lesson learning require a real instruction-following model, so CodeInOven never bundles an inference runtime. Instead it mirrors the CUA-driver model:

1. **Discovery first.** At startup the speech service scans `$CODEINOVEN_LLAMA_SERVER_PATH`, the canonical `~/.local/bin` location, Homebrew prefixes, and every `PATH` directory for a `llama-server` binary and probes its version. An existing install is reused transparently and preferred when it matches the pinned release line.
2. **Consented download.** If nothing is found, Sound → Models shows a download action stating exactly what will be fetched: the pinned prebuilt CPU release of llama.cpp (`b10644`), its size, and that it will be installed into the CodeInOven configuration directory (`speech/runtime/llama-b10644`). The archive's SHA-256 is verified against a pinned digest before extraction; partial installs are impossible.
3. **Serving.** Cleanup inference runs in a locally spawned `llama-server` bound to `127.0.0.1` on an ephemeral port. The process belongs to the local AI runtime registry, not to speech: search embeddings launch the same binary through the same registry, which shares one server per (runtime, model file, port), journals it for the next launch, and unloads it on the single idle window configured on the Local AI page. Cleanup itself is interactive use, so it restarts that window.

Downloads are per-platform: macOS arm64/x64, Ubuntu arm64/x64, and Windows x64/arm64 CPU builds from the official ggml-org release assets.

Every downloadable file has a pinned repository revision, HTTPS URL, exact byte count, and SHA-256 digest. A catalog entry remains a non-selectable `candidate` until all of these admission gates pass:

1. The model family, backend, platform, architecture, languages, and voices are accurate.
2. Every file matches its declared byte count and SHA-256 digest.
3. The model and each selected voice have a reviewed license and attribution.
4. The packaged runtime loads the artifact without repository code or an external interpreter.
5. Peak memory, latency, real-time factor where applicable, and task-specific quality are measured on named hardware and operating-system versions.
6. A reviewer promotes the artifact only after compatibility, checksum, license, and benchmark records are complete.

Run `bun run speech:catalog` during development to validate the manifest and list blocked candidates. The same command accepts an explicit packaged-worker path and bounded sample set once workers are available. It prints measurements for CodeInOven's lifecycle evidence; it does not silently rewrite the reviewed catalog.

### User model import

Sound → **Models** is a tabbed surface with three sub-tabs **ASR**, **TTS**, and **LLM** (cleanup) each showing its artifacts as individual cards in a fixed-height, internally scrollable container (`max-h-[520px] overflow-y-auto`). Cards are ranked: Parakeet TDT v2 (**Best for English**) then v3 (**Best for Multilingual**) first in ASR, followed by Whisper variants; Kokoro variants in TTS; Qwen MLX then sherpa punctuation in LLM. Each card shows a **runtime badge** (MLX / ONNX / GGUF), a ranking/best-for badge where applicable, size, license, qualification, languages, and a **Hugging Face link** (`sourcePageUrl`). Each card has its **own Import and Paste Path buttons** (in addition to per-sub-tab header buttons), so the user can paste and import directly from any card; a fixed-height scroll keeps the section bounded. Users can import their own models by pointing at a local folder or file via **Import** (native file picker) or **Paste Path** (paste a filesystem path). Both actions ... (very long line, trimmed to 1000 chars)

Pasting a path opens **Paste model path** a modal with a focused input that validates live on paste and on edit. The modal trims surrounding whitespace and matching outer quotes before validation and shows when normalization occurred. Validation runs in the main process (filesystem access never leaves the renderer) and is debounced to avoid blocking the UI. The modal shows:

- **Supported model found** (with detected type: MLX or GGUF) Import enabled.
- **Empty** guidance with supported formats.
- **Not found** no file or folder exists at that path.
- **Permission denied** the path cannot be read.
- **Unsupported format / platform** wrong extension, directory vs file mismatch (e.g. a `.gguf` directory), or MLX on non-Apple Silicon.

Import remains disabled until validation passes. The modal is fully keyboard-accessible: focus lands on the input when opened, **Escape** closes it, **Enter** imports when valid, and tab order is trapped by the shared modal behavior. No network download is performed from the paste flow; it only validates and registers a local path.

Pasting also shows a **detected model breakup** directly from the filesystem path: the modal parses the basename (e.g. `parakeet-tdt-0.6b-v2`) into family/variant/size/version/quantization and displays a structured preview with confidence, detail chips, and raw token breakup. This preview is live on edit (debounced main validation) and also appears for imported models in the **Imported models** list. The parse is heuristic and never blocks validation. See `src/lib/speech/model-path-validation.ts` (`parseModelIdentityFromPath`) and `docs/SPEECH.md`.

### Active model and single-resident policy

Each capability **ASR**, **TTS**, and **LLM (cleanup)** has at most **one active model** at a time (`sound.asrArtifactId`, `sound.ttsArtifactId`, `sound.cleanupArtifactId` in `src/lib/speech/types.ts`). The Sound → Models header shows the current active for the selected sub-tab (e.g. “Active for ASR: Parakeet TDT 0.6B v2 only this model stays resident”) and a **Clear** action; when no active is set the UI explains that the first qualified installed model is used. Each catalog card that is installed shows **Set Active** (which displaces the previous active for that capability) or an **Active** badge and highlight when it is the active model; imported models show the same parsed identity breakup and an **Active** toggle per capability. Activating a model for a capability implicitly displaces the previous one only the active model is considered resident in memory and the selection is persisted in app config (`src/main/ipc/ipc-handlers.ts`). Catalog and imported models shar ... (very long line, trimmed to 1000 chars)

IPC: `speech:validateModelPath` (main-process filesystem validation, returns `ModelPathValidationResult`) and `speech:importModel` (shared registration for both picker and paste, now `speech:importModel(path, capability)`). See `src/lib/speech/model-path-validation.ts` for the shared normalization and extension allowlist, and `src/main/speech/speech-service.ts` for the main-process validation and registration logic.

### History retention

Speech history defaults to 30 attempts (1–500) and evicts oldest-first at the configured limit, removing the evicted attempt's app-owned audio. Every attempt success or failure records the audio plus its raw transcript and cleaned transcript; retries append results without duplicating retained audio. Explicit deletion always requires confirmation.

Apple Silicon packages build the pinned Swift worker with `bun run speech:build-mlx`. Packaging copies that executable and the checksum-verified MLX Metal library into the application resources; model weights remain separate downloads. Whisper Base and Kokoro BF16 are qualified on an Apple M1 Pro with the exact measurements recorded in the catalog. Kokoro's verified English G2P resources are part of its downloadable artifact so first synthesis does not perform a hidden network fetch.

Every Apple Silicon checkout resolves the three Swift speech workers (`mlx-worker`, `coreml-worker`, and `speech-capture-worker`) through `scripts/lib/speech-worker-build.ts` instead of compiling them from scratch. The packages live in `resources/speech/mlx-worker-src`, `resources/speech/coreml-worker-src`, and `resources/speech/native-capture-src`; their compiled output goes into `resources/speech/runtime/darwin-arm64/`, which is gitignored. Resolution is cheapest-first: an artifact whose state file at `.cio/tmp/speech-worker-state/<worker>.json` records the current source revision is reused, then a compiled artifact in the machine-local shared cache at `<config root>/build-cache/speech-workers/v1/<cache-name>/<key>/` is installed without compiling, and only a real miss compiles and publishes its result for every other checkout. The cache key is the SHA-256 content hash of `Package.swift`, `Package.resolved` when the package pins one, and every file under `Sources/`, combined with the platform and architecture, and the cache keeps only the two newest revisions per worker. The MLX Metal library (`mlx.metallib`) is cached separately, keyed by the pinned SHA-256 of the MLX Metal wheel it is extracted from, so replacing it never recompiles the worker. A cache hit means a new checkout does not compile at all. A real MLX compile has one prerequisite that Xcode does not install by default, the separable Xcode Metal toolchain, installed once with `xcodebuild -downloadComponent MetalToolchain`; the Core ML and native capture packages need no such component.

## Recording and storage

Recording begins and ends only through the microphone control unless permission is revoked, the capture device disappears, the application shuts down, storage fails, or disk space becomes insufficient. There is no duration cutoff.

Microphone permission is requested at the recording gesture, never at launch. macOS shows its prompt to a process that touches the input device, so the capture worker only ever opens the device behind a decision that already exists (`microphoneAccessGranted`): a user who has recorded before gets a ready first take, while a fresh install stays silent until a recording asks for access (`speech:ensureMicrophoneAccess`). A refusal settles that recording as a permission failure with the System Settings path in the message rather than silently falling back.

Nothing the user did not ask for may open the microphone, and that includes the launch itself. The capture worker's process is spawned at launch because starting it costs up to a second, but spawning opens no audio device and never lights the system microphone indicator. The device opens on exactly one kind of trigger: an explicit gesture. The renderer arms the recorder on the gesture that precedes the take (a pointer press or hover on a mic, the shortcut's first tap), the worker buffers that audio in memory, and pressing record only opens the file and hands over the audio captured from the press onwards. There is no boot-time or settle-time warmup, no priming when an ASR model is installed, enabled or imported, and no timer that opens the device on its own, because a device opened without the user asking reads as the app recording itself. The engine survives the take, so a later press costs tens of milliseconds, a device configuration change rebuilds it into the same file, and a take that still comes up short is stored with its captured length and reported to the user.

A live take also refuses to die politely. One take lost 35 of its 44 seconds because something outside the process sent it `SIGTERM` nine seconds in, and the worker held the only copy of that audio. The worker now ignores `SIGTERM`, `SIGINT` and `SIGHUP` while a take is live, logs each ignored signal, and honours them as soon as the take is not running. The only path that needs the process gone sooner is the app's own failed-stop recovery, which escalates to `SIGKILL` after a grace period.

If the recorder process is killed outright anyway, the take does not end: the adapter starts a fresh worker into a continuation segment and the bundled decoder merges the segments into the take's own file when it finishes. What is lost is the gap between the death and the resume, not the rest of the recording. Three resumes per take bound a recorder that keeps dying, a killed segment stays readable because the CAF header is written as it goes, and a merge that fails keeps its segments on disk rather than discarding audio.

Media chunks are fixed-size and backpressured. Main writes them into a staging file beneath the CodeInOven configuration directory, finalizes that file atomically, and records an opaque audio ID. Audio, transcripts, model state, history, and learned rules never go into the user's repository.

Speech history defaults to 30 attempts and can be set from 1 through 500. Every permission, capture, ASR, cleanup, cancellation, success, and failure outcome belongs to its original attempt. Retries append results without duplicating retained audio. After a new history index is committed, oldest-first eviction removes the evicted attempt's app-owned audio. Explicit deletion always requires confirmation.

Unlimited recording can still consume substantial disk space. The Sound page reports duration and byte use. Low-disk detection stops capture with a visible failed attempt rather than risking broader application storage.

## Dictation and clipboard

Every agent-directed editor receives the same microphone control immediately before its send or submit action. The control is a slim `h-8 w-8` icon button that matches the send button: its `Mic` SVG turns filled red and pulses while capturing, shows a small animated waveform while the recording is being processed, and returns to the plain `Mic` when idle. There is no recording-duration display. Clicking once starts capture; clicking again stops it. Distinct cues mark active capture, successful stop, and finalized transcription.

In the chat composer the mic swaps into the send-button slot whenever nothing is sendable (idle and empty), and sits beside the send button when there is content to send. Other agent-directed editors keep the mic before their send/submit action.

The controller snapshots the editor and its selection before the microphone button moves focus. Final text replaces that selected range or inserts at the saved caret without overwriting adjacent text. If the target disappears or changes, CodeInOven keeps the transcript in history and the operating-system clipboard but does not insert it into an unrelated editor.

Writing finalized dictation replaces the current operating-system clipboard contents. This is intentional so supported operating systems can include the transcript in clipboard history.

### Voice recording without a local model

The mic is hidden on machines with no installed local speech-to-text model unless the user explicitly enables **Enable voice recording** in the Sound page. This toggle is OFF by default and is the only exception that allows audio bytes to leave the device: when ON and no local ASR is installed, a finished recording is sent as an audio attachment to an audio-capable conversation model (a disposable, tool-free session) for transcription, and the resulting transcript then flows through cleanup as usual. When a local ASR model is installed it remains the preferred path. Audio never leaves the device while this toggle is OFF.

## Cleanup and privacy

Local cleanup is enabled by default. The cleanup system prompt is assembled from three user-facing behavior toggles (Sound → Preferences → Cleanup behavior) plus the user's enabled learned lessons for the current scope:

- **Smart cleanup** remove disfluencies ("um", "uh") and filler phrases, add punctuation and capitalization.
- **Self-correction** drop "no wait / scratch that" retracts and keep only the final intent.
- **Preserve technical** keep code identifiers and paths exact; dictate `index dot tsx` → `index.tsx`, `src slash components` → `src/components`.

Before any model sees the transcript, CodeInOven deterministically collapses ASR loop artifacts pathological repetitions like "URL URL URL…" or "thanks for watching" repeated six or more times, including CJK loops which small refine models otherwise truncate around and larger ones echo verbatim. Rhetorical repetition below the threshold is preserved.

The instruct model then applies the assembled prompt and the scoped style lessons; there is no rule or pattern-matching correction layer. If no cleanup model is installed (or the runtime is unavailable), CodeInOven inserts the raw transcript unchanged, records `modelMissing` in the attempt provenance, and the Sound → Models page shows a prominent download call-to-action. Cleanup failure never switches backend or contacts a remote model.

Remote cleanup is a separate `Switch` that defaults off. Enabling it requires an explicit fixed model or the current conversation model. Only transcript text and minimal formatting context may leave the machine: view kind, project or thread labels, active branch, the bounded lesson set scoped to the current mode, and the behavior toggles. Audio bytes, source files, full conversation history, and unrelated project content are excluded.

The former separate "Local-LLM base URL" preference was removed: the discover-or-download llama.cpp runtime described above is the local LLM path.

## Model memory

Models are kept resident so later use is instant, and are unloaded after an idle delay.

The speech workers speech-to-text and text-to-speech expose a per-subsystem window on Sound → Preferences: `5`, `10`, `20`, or `30 minutes`, or `keep until the application closes`, defaulting to 30 minutes. Both the idle and the memory-pressure paths schedule with non-blocking timers, so neither ever stalls the main thread.

The cleanup LLM is a `llama.cpp` server, so its window moved with the process to the Local AI page (`llamaCppUnload` in app config): one setting there covers every local server the app owns, which is what lets speech cleanup and search embeddings share one process. A background search index pass never extends that window; only a cleanup, a search, or an explicit warm-up does. Unloading ends the process through the owned-process journal, and the journal is drained on application close.

## Lesson learning

When the user edits a dictation before sending it, CodeInOven compares the inserted transcript with the sent text. Whitespace-only differences are ignored. For a real edit, an instruct LLM receives both texts and distills what changed vocabulary substitutions, punctuation habits, phrasing rewrites, formatting or stylistic transforms into **structured lessons**: a short imperative instruction plus concrete example pairs. This is deliberately not regex substitution and never fine-tunes model weights.

Lesson extraction runs through `provideCheapModel` the same reusable cheap-model utility as thread title generation: a single self-contained prompt, no conversation history, per-candidate timeout, run in a disposable session against the active conversation provider's cheapest available model (`speech_lesson` auxiliary feature, tracked in diagnostics). The transcript already leaves the machine when the user sends the message, so this adds no new privacy exposure. If the harness or provider cannot run the auxiliary completion, extraction falls back to the local instruct cleanup model (Qwen3), when installed. S1 mini never extracts or consumes lessons it is a single-purpose normalizer with frozen weights and a fixed prompt protocol.

Lessons are bucketed per mode: lessons learned while dictating inside a project apply only in that project's views, lessons learned in chat/inbox apply across chats, and the store also allows a global layer for universal habits (caps: 500 global, 200 per context; disabled/lowest-confidence/oldest-reinforced lessons are evicted first). Reinforcing an existing lesson raises its confidence toward 0.99.

Every lesson is visible in Sound → Learning with kind, scope, confidence, evidence count, and examples. Lessons can be toggled per-lesson and deleted after confirmation.

## Spoken responses

Completed agent responses expose one speaker control beside copy and fork. Only one playback session exists at a time. Starting another response stops the current session.

Markdown normalization preserves reading order. Headings, paragraphs, and list items are spoken naturally. Link labels are followed by the word “link”; raw destinations are omitted. Fenced code blocks are skipped unless the user enables code reading in Sound settings.

Long responses are split at heading and sentence boundaries. The speech service retains only the playing segment and one prepared segment, which starts playback after the first segment is ready rather than waiting for the full response.

## Accessibility and controls

Microphone, download, retry, deletion, and playback controls keep stable dimensions. Every icon-only button has an action-specific `title` and `aria-label`, which also integrates with the shared tooltip host. Essential controls remain keyboard-visible and are never hover-only.

Every destructive action uses the shared confirmation modal. The modal focuses its first input, or the primary confirmation button when no input exists. Cancel and Escape leave data unchanged.

## Troubleshooting

- **Microphone unavailable:** Check the operating-system permission and the active capture device. CodeInOven grants media capture only to its trusted renderer; embedded browser origins do not inherit it. Access is only requested when a recording starts, so no prompt appears before the user records for the first time.
- **Model cannot be selected:** The artifact may be missing, corrupt, incompatible with the active runtime, or still awaiting qualification.
- **Checksum mismatch:** Retry the download. Staging bytes are discarded and never become selectable.
- **Cleanup failed:** The raw transcript is retained and inserted. Details remain on the original history attempt.
- **Speech does not start offline:** Confirm that a compatible qualified model and packaged runtime are installed. No cloud fallback is attempted.
- **Imported model moved:** Imported folders remain user-owned references. Restore the folder or choose it again; removing the registration does not delete external files.

## Release qualification status

The Apple Silicon Whisper and Kokoro artifacts are qualified and selectable after their verified downloads complete. Portable sherpa artifacts and standalone cleanup-model candidates remain blocked until their own platform-specific gates pass; a shared family name never inherits another backend's results. Package and release commands rebuild the pinned MLX worker, and packaged verification rejects missing runtime resources or bundled model weights. These gates fail closed and never enable sherpa or a remote provider silently.

The Sound page persists the default-off remote-cleanup consent and model-source choice. When enabled for an active conversation, cleanup runs in a disposable, tool-free session using either that conversation's model or an explicitly entered model ID on the same harness and provider. Its request contains only the transcript; it does not include audio, attachments, source files, or conversation history. Local or remote cleanup failure continues to return the raw transcript without switching paths.
