// tomo-speech: on-device speech recognition for Tomo (macOS 26+).
//
// Built by Tomo on first use (`swiftc -O -parse-as-library`) and cached under
// `<tomoHome>/cache/speech/`; see src/voice/speech-helper.ts. Reads one audio
// file and prints ONE JSON object on stdout:
//
//   tomo-speech transcribe <audio-file> <locale>   -> {"text": "...", "locale": "zh-CN"}
//   tomo-speech locales                            -> {"locales": ["en-US", ...]}
//
// On failure it exits non-zero and prints {"error": "<code>", "message": "..."}
// on stdout. Codes: usage, unsupported-os, unsupported-locale, asset-install,
// unreadable-audio, transcribe-failed.
//
// Uses Apple's SpeechAnalyzer + SpeechTranscriber. The language model is
// downloaded on demand (AssetInventory) the first time a locale is used.

import AVFoundation
import Foundation
import Speech

struct Failure: Error {
  let code: String
  let message: String
}

func emit(_ object: [String: Any]) {
  let data = (try? JSONSerialization.data(withJSONObject: object, options: [])) ?? Data("{}".utf8)
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write(Data("\n".utf8))
}

@available(macOS 26.0, *)
func supportedLocales() async -> [String] {
  let locales = await SpeechTranscriber.supportedLocales
  return locales.map { $0.identifier(.bcp47) }.sorted()
}

@available(macOS 26.0, *)
func transcribe(path: String, localeId: String) async throws -> (String, String) {
  let requested = Locale(identifier: localeId)
  guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: requested) else {
    throw Failure(code: "unsupported-locale", message: "SpeechTranscriber does not support \(localeId)")
  }
  let transcriber = SpeechTranscriber(locale: locale, preset: .transcription)
  do {
    if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
      try await request.downloadAndInstall()
    }
  } catch {
    throw Failure(code: "asset-install", message: "Could not install the speech model for \(localeId): \(error)")
  }
  let file: AVAudioFile
  do {
    file = try AVAudioFile(forReading: URL(fileURLWithPath: path))
  } catch {
    throw Failure(code: "unreadable-audio", message: "Could not read audio: \(error)")
  }
  let collector = Task { () throws -> String in
    var out = ""
    for try await result in transcriber.results where result.isFinal {
      out += String(result.text.characters)
    }
    return out
  }
  do {
    let analyzer = SpeechAnalyzer(modules: [transcriber])
    if let last = try await analyzer.analyzeSequence(from: file) {
      try await analyzer.finalizeAndFinish(through: last)
    } else {
      await analyzer.cancelAndFinishNow()
    }
    let text = try await collector.value
    return (text.trimmingCharacters(in: .whitespacesAndNewlines), locale.identifier(.bcp47))
  } catch let failure as Failure {
    throw failure
  } catch {
    collector.cancel()
    throw Failure(code: "transcribe-failed", message: "\(error)")
  }
}

@main
struct TomoSpeech {
  static func main() async {
    let args = CommandLine.arguments
    guard #available(macOS 26.0, *) else {
      emit(["error": "unsupported-os", "message": "SpeechAnalyzer needs macOS 26 or later"])
      exit(3)
    }
    do {
      switch args.count > 1 ? args[1] : "" {
      case "locales":
        emit(["locales": await supportedLocales()])
      case "transcribe" where args.count == 4:
        let (text, locale) = try await transcribe(path: args[2], localeId: args[3])
        emit(["text": text, "locale": locale])
      default:
        emit(["error": "usage", "message": "usage: tomo-speech transcribe <file> <locale> | tomo-speech locales"])
        exit(2)
      }
    } catch let failure as Failure {
      emit(["error": failure.code, "message": failure.message])
      exit(1)
    } catch {
      emit(["error": "transcribe-failed", "message": "\(error)"])
      exit(1)
    }
  }
}
