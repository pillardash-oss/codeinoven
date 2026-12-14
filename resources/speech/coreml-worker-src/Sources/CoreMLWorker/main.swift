import AVFoundation
import CoreML
import FluidAudio
import Foundation

private struct WorkerRequest: Decodable {
    let id: String
    let operation: String
    let model: String
    let audio: String?
    /// BCP-47-ish language code, or `auto` to let the model detect it.
    let language: String?
    /// `verbatim` keeps fillers, `clean` drops them.
    let transcriptMode: String?
}

private struct WorkerWord: Encodable {
    let text: String
    let start: Double
    let end: Double
}

private struct WorkerResponse: Encodable {
    let id: String
    let ok: Bool
    let text: String?
    let words: [WorkerWord]?
    let error: String?

    init(id: String, ok: Bool, text: String? = nil, words: [WorkerWord]? = nil, error: String? = nil) {
        self.id = id
        self.ok = ok
        self.text = text
        self.words = words
        self.error = error
    }
}

private enum WorkerError: LocalizedError {
    case missing(String)
    case unsupported(String)
    case invalidModel(String)
    case invalidVocabulary(String)
    case unsupportedSampleRate(Int)
    case unreadableAudio(String)

    var errorDescription: String? {
        switch self {
        case .missing(let field): "Missing required field: \(field)."
        case .unsupported(let operation): "Unsupported Core ML operation: \(operation)."
        case .invalidModel(let path):
            "Core ML Parakeet model is incomplete at \(path). Expected Preprocessor.mlmodelc, Encoder.mlmodelc, Decoder.mlmodelc, JointDecision.mlmodelc, and parakeet_vocab.json."
        case .invalidVocabulary(let path):
            "Core ML Parakeet vocabulary at \(path) is not a token table keyed by token id."
        case .unsupportedSampleRate(let rate):
            "Audio must be 16 kHz mono for Cohere Transcribe, received \(rate) Hz."
        case .unreadableAudio(let path): "Audio at \(path) could not be read as mono float samples."
        }
    }
}

/// A Parakeet Core ML bundle installed by CodeInOven: the four compiled model
/// bundles plus the vocabulary the model itself declares, all directly inside the
/// directory the speech service hands to this worker.
///
/// Loading the bundle itself keeps every catalog artifact self-describing. Nothing
/// is resolved from a repository folder layout and nothing is fetched at load
/// time, which is also what lets a compressed Parakeet release run without a
/// dedicated loader branch in the runtime library.
private enum ParakeetBundle {
    static let preprocessorFile = "Preprocessor.mlmodelc"
    static let encoderFile = "Encoder.mlmodelc"
    static let decoderFile = "Decoder.mlmodelc"
    static let jointFile = "JointDecision.mlmodelc"
    static let vocabularyFile = "parakeet_vocab.json"

    /// The two transducer contracts differ in how many tokens they reserve, and
    /// each model publishes a vocabulary exactly that wide: the English 0.6B v2
    /// table holds 1031 entries and reserves blank id 1024, while the v3 table
    /// holds 8192 entries and reserves blank id 8192. Reading the width from the
    /// installed model keeps the contract honest for a compressed conversion whose
    /// folder name says nothing about which contract it follows.
    private static let v3VocabularyWidth = 8192

    static func isComplete(at directory: URL) -> Bool {
        let fileManager = FileManager.default
        let required = [preprocessorFile, encoderFile, decoderFile, jointFile, vocabularyFile]
        return required.allSatisfy { fileName in
            fileManager.fileExists(atPath: directory.appendingPathComponent(fileName).path)
        }
    }

    static func load(from directory: URL) throws -> AsrModels {
        let vocabulary = try loadVocabulary(at: directory.appendingPathComponent(vocabularyFile))
        let version: AsrModelVersion = vocabulary.count >= v3VocabularyWidth ? .v3 : .v2
        return AsrModels(
            encoder: try compiled(encoderFile, in: directory, computeUnits: .cpuAndNeuralEngine),
            preprocessor: try compiled(preprocessorFile, in: directory, computeUnits: .cpuOnly),
            decoder: try compiled(decoderFile, in: directory, computeUnits: .cpuAndNeuralEngine),
            joint: try compiled(jointFile, in: directory, computeUnits: .cpuAndNeuralEngine),
            configuration: configuration(computeUnits: .cpuAndNeuralEngine),
            vocabulary: vocabulary,
            version: version
        )
    }

    private static func compiled(
        _ fileName: String,
        in directory: URL,
        computeUnits: MLComputeUnits
    ) throws -> MLModel {
        try MLModel(
            contentsOf: directory.appendingPathComponent(fileName),
            configuration: configuration(computeUnits: computeUnits)
        )
    }

    /// Mirrors the runtime's own compute-unit policy: the mel preprocessor maps to
    /// the CPU, every other Parakeet component prefers the Neural Engine.
    private static func configuration(computeUnits: MLComputeUnits) -> MLModelConfiguration {
        let configuration = AsrModels.defaultConfiguration()
        configuration.computeUnits = computeUnits
        return configuration
    }

    /// Accepts the token table formats the Parakeet releases publish: a dictionary
    /// keyed by token id, or an array whose position is the token id.
    private static func loadVocabulary(at url: URL) throws -> [Int: String] {
        let json = try JSONSerialization.jsonObject(with: Data(contentsOf: url))
        var vocabulary: [Int: String] = [:]
        if let entries = json as? [String] {
            for (index, token) in entries.enumerated() { vocabulary[index] = token }
        } else if let entries = json as? [String: String] {
            for (key, token) in entries {
                guard let tokenId = Int(key) else { continue }
                vocabulary[tokenId] = token
            }
        }
        guard !vocabulary.isEmpty else { throw WorkerError.invalidVocabulary(url.path) }
        return vocabulary
    }
}

/// A Cohere Transcribe Core ML bundle: a FastConformer encoder, a cache-external
/// transformer decoder, and the model's own 16,384-token SentencePiece table.
///
/// Cohere Transcribe 2.0 and 2.0 Nano publish the same file names and decoder
/// contract, so the checkpoint is read from the installed decoder instead of a
/// folder name: the layer count and the KV-head count of `k_cache_0` separate
/// them (4 layers / 4 KV heads is 2.0 Nano, 8 / 4 is 2.0, 8 / 8 is 03-2026).
/// The word timestamp heads are optional: an artifact without them still
/// transcribes, it just reports no word timings.
private enum CohereBundle {
    /// Newest export first. `cohere_encoder_v3` is the 2.0 re-export whose
    /// RMSNorm squares are `x * x`, which the fp16 `pow` of the earlier exports
    /// got wrong on some Neural Engines.
    static let encoderFiles = [
        "cohere_encoder_v3.mlmodelc", "cohere_encoder_v2.mlmodelc", "cohere_encoder.mlmodelc",
    ]
    static let decoderFiles = [
        "cohere_decoder_cache_external_v4.mlmodelc", "cohere_decoder_cache_external_v3.mlmodelc",
        "cohere_decoder_cache_external_v2.mlmodelc", "cohere_decoder_cache_external.mlmodelc",
    ]
    static let vocabularyFile = "vocab.json"
    static let alignmentHeadFile = "cohere_alignment_head.mlmodelc"
    static let alignmentTokenizerFile = "alignment_tokenizer.json"

    static func isComplete(at directory: URL) -> Bool {
        let fileManager = FileManager.default
        let hasEncoder = encoderFiles.contains {
            fileManager.fileExists(atPath: directory.appendingPathComponent($0).path)
        }
        let hasDecoder = decoderFiles.contains {
            fileManager.fileExists(atPath: directory.appendingPathComponent($0).path)
        }
        let hasVocabulary = fileManager.fileExists(
            atPath: directory.appendingPathComponent(vocabularyFile).path)
        return hasEncoder && hasDecoder && hasVocabulary
    }

    static func load(from directory: URL) async throws -> CoherePipeline.LoadedModels {
        guard let decoderFile = firstPresent(decoderFiles, in: directory) else {
            throw WorkerError.invalidModel(directory.path)
        }
        let model = try checkpoint(forDecoder: directory.appendingPathComponent(decoderFile))
        return try await CoherePipeline.loadModels(
            encoderDir: directory,
            decoderDir: directory,
            vocabDir: directory,
            model: model,
            wordTimestamps: hasWordTimestamps(at: directory)
        )
    }

    /// Whether the optional word timestamp heads ship with this artifact.
    static func hasWordTimestamps(at directory: URL) -> Bool {
        let fileManager = FileManager.default
        let head = directory.appendingPathComponent(alignmentHeadFile).path
        let tokenizer = directory.appendingPathComponent(alignmentTokenizerFile).path
        return fileManager.fileExists(atPath: head) && fileManager.fileExists(atPath: tokenizer)
    }

    private static func firstPresent(_ names: [String], in directory: URL) -> String? {
        let fileManager = FileManager.default
        return names.first {
            fileManager.fileExists(atPath: directory.appendingPathComponent($0).path)
        }
    }

    /// Reads the checkpoint out of the decoder's own graph description.
    ///
    /// Loading the descriptor costs one load of the decoder (160 MB for 2.0
    /// Nano) per model install, which buys a correct answer for any imported
    /// bundle instead of a guess from its file names or byte sizes.
    private static func checkpoint(forDecoder url: URL) throws -> CohereAsrConfig.Model {
        let configuration = MLModelConfiguration()
        configuration.computeUnits = .cpuOnly
        let decoder = try MLModel(contentsOf: url, configuration: configuration)
        let inputs = decoder.modelDescription.inputDescriptionsByName
        let names = Set(inputs.keys)
        var layers = 0
        while names.contains("k_cache_\(layers)"), names.contains("v_cache_\(layers)") { layers += 1 }
        guard layers > 0, let constraint = inputs["k_cache_0"]?.multiArrayConstraint,
            constraint.shape.count == 4
        else {
            throw CohereAsrError.modelNotFound(
                "Decoder at \(url.path) is not cache-external (no k_cache_N/v_cache_N inputs).")
        }
        let kvHeads = constraint.shape[1].intValue
        guard let model = CohereAsrConfig.Model.matching(decoderLayers: layers, kvHeads: kvHeads)
        else {
            throw CohereAsrError.modelNotFound(
                "Decoder at \(url.path) has \(layers) layers and \(kvHeads) KV heads, which is no known Cohere Transcribe export.")
        }
        return model
    }
}

private enum LoadedModel {
    case parakeet(AsrManager)
    case cohere(CoherePipeline, CoherePipeline.LoadedModels)
}

private struct Transcript {
    let text: String
    let words: [WorkerWord]?
}

private actor ModelCache {
    private var models: [String: LoadedModel] = [:]

    func warmup(modelPath: String) async throws {
        _ = try await load(modelPath: modelPath)
    }

    /// A chunk with no speech is a normal answer, never a broken install:
    /// footage is full of silence, and the caller decides what an empty
    /// transcript means. Reporting it as an incomplete model sent the agent
    /// chasing a reinstall of a model that is perfectly fine.
    func transcribe(
        modelPath: String,
        audioPath: String,
        language: String?,
        transcriptMode: String?
    ) async throws -> Transcript {
        switch try await load(modelPath: modelPath) {
        case .parakeet(let manager):
            var decoderState = TdtDecoderState.make(decoderLayers: 2)
            let result = try await manager.transcribe(
                URL(fileURLWithPath: audioPath), decoderState: &decoderState)
            return Transcript(text: normalized(result.text), words: nil)
        case .cohere(let pipeline, let loaded):
            let samples = try readSamples(audioPath)
            if samples.isEmpty { return Transcript(text: "", words: nil) }
            let result = try await pipeline.transcribeLong(
                audio: samples,
                models: loaded,
                language: cohereLanguage(language),
                transcriptMode: cohereTranscriptMode(transcriptMode)
            )
            let words = result.wordTimings?.map {
                WorkerWord(text: $0.word, start: $0.startTime, end: $0.endTime)
            }
            return Transcript(
                text: normalized(result.text), words: (words?.isEmpty ?? true) ? nil : words)
        }
    }

    private func load(modelPath: String) async throws -> LoadedModel {
        if let cached = models[modelPath] { return cached }
        let directory = URL(fileURLWithPath: modelPath, isDirectory: true)
        let loaded: LoadedModel
        if CohereBundle.isComplete(at: directory) {
            let models = try await CohereBundle.load(from: directory)
            loaded = .cohere(CoherePipeline(), models)
        } else {
            loaded = .parakeet(try await parakeetManager(at: directory, modelPath: modelPath))
        }
        models[modelPath] = loaded
        return loaded
    }

    private func parakeetManager(at directory: URL, modelPath: String) async throws -> AsrManager {
        let models: AsrModels
        if ParakeetBundle.isComplete(at: directory) {
            models = try ParakeetBundle.load(from: directory)
        } else {
            let version: AsrModelVersion = modelPath.lowercased().contains("v2") ? .v2 : .v3
            guard AsrModels.modelsExist(at: directory, version: version) else {
                throw WorkerError.invalidModel(modelPath)
            }
            models = try await AsrModels.load(from: directory, version: version)
        }
        let manager = AsrManager(config: .default)
        try await manager.loadModels(models)
        return manager
    }
}

/// Collapses whitespace runs and trims, so a transcript is one line of text
/// whatever the model's tokenizer left behind.
private func normalized(_ text: String) -> String {
    text.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
}

/// `auto` (or nothing) lets Cohere Transcribe 2.0 detect the language; an
/// unknown code is treated the same way rather than failing dictation over it.
private func cohereLanguage(_ value: String?) -> CohereAsrConfig.Language? {
    let raw = (value ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !raw.isEmpty, raw != "auto" else { return nil }
    return CohereAsrConfig.Language(rawValue: raw)
}

/// Dictation is transcribed clean by default: fillers and false starts are what
/// the user wants removed, and `verbatim` stays available for callers that want
/// every word that was spoken.
private func cohereTranscriptMode(_ value: String?) -> CohereAsrConfig.TranscriptMode {
    guard let raw = value?.lowercased(),
        let mode = CohereAsrConfig.TranscriptMode(rawValue: raw)
    else { return .clean }
    return mode
}

/// The speech service hands this worker a mono 16 kHz WAV it decoded with the
/// pinned ffmpeg, which is exactly what Cohere Transcribe expects: anything at
/// another rate is refused instead of silently resampled into garbage.
private func readSamples(_ path: String) throws -> [Float] {
    let file = try AVAudioFile(forReading: URL(fileURLWithPath: path))
    let rate = Int(file.processingFormat.sampleRate.rounded())
    guard rate == CohereAsrConfig.sampleRate else {
        throw WorkerError.unsupportedSampleRate(rate)
    }
    let frames = AVAudioFrameCount(file.length)
    guard frames > 0 else { return [] }
    guard let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: frames)
    else { throw WorkerError.unreadableAudio(path) }
    try file.read(into: buffer)
    guard let channels = buffer.floatChannelData, buffer.format.channelCount > 0 else {
        throw WorkerError.unreadableAudio(path)
    }
    return Array(UnsafeBufferPointer(start: channels[0], count: Int(buffer.frameLength)))
}

private let decoder = JSONDecoder()
private let encoder = JSONEncoder()
private let cache = ModelCache()

private func emit(_ response: WorkerResponse) {
    guard let data = try? encoder.encode(response) else { return }
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([0x0A]))
}

private func handle(_ request: WorkerRequest) async throws -> WorkerResponse {
    switch request.operation {
    case "warmup":
        try await cache.warmup(modelPath: request.model)
        return WorkerResponse(id: request.id, ok: true)
    case "transcribe":
        guard let audio = request.audio else { throw WorkerError.missing("audio") }
        let transcript = try await cache.transcribe(
            modelPath: request.model,
            audioPath: audio,
            language: request.language,
            transcriptMode: request.transcriptMode
        )
        return WorkerResponse(
            id: request.id, ok: true, text: transcript.text, words: transcript.words)
    default:
        throw WorkerError.unsupported(request.operation)
    }
}

@main
private enum CoreMLWorker {
    static func main() async {
        while let line = readLine(strippingNewline: true) {
            guard let data = line.data(using: .utf8) else { continue }
            do {
                let request = try decoder.decode(WorkerRequest.self, from: data)
                emit(try await handle(request))
            } catch {
                let id = (try? decoder.decode(WorkerRequest.self, from: data).id) ?? "unknown"
                emit(WorkerResponse(id: id, ok: false, error: error.localizedDescription))
            }
        }
    }
}
