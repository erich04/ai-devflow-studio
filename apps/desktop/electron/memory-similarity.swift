// One local invocation per batch. No files, credentials, sockets or model downloads.
import Foundation
import NaturalLanguage

struct Lane: Decodable {
    let query: String
    let texts: [String]
}

func similarities(_ lane: Lane) -> [Double]? {
    guard lane.query.utf8.count <= 384, lane.texts.count <= 16,
          lane.texts.allSatisfy({ $0.utf8.count <= 512 }),
          let language = NLLanguageRecognizer.dominantLanguage(for: lane.query),
          let model = NLEmbedding.sentenceEmbedding(for: language),
          let query = model.vector(for: lane.query) else { return nil }
    let length = sqrt(query.reduce(0) { $0 + $1 * $1 })
    guard length > 0 else { return nil }
    return lane.texts.map { text in
        guard let v = model.vector(for: text), v.count == query.count else { return 0 }
        var dot = 0.0, square = 0.0
        for i in query.indices {
            dot += query[i] * v[i]
            square += v[i] * v[i]
        }
        guard square > 0 else { return 0 }
        return min(1, max(-1, dot / (length * sqrt(square))))
    }
}

let input = FileHandle.standardInput.readDataToEndOfFile()
guard input.count <= 131072, let batches = try? JSONDecoder().decode([Lane].self, from: input),
      batches.count <= 4 else { exit(2) }
let scores = batches.compactMap(similarities)
if scores.count == batches.count, let data = try? JSONEncoder().encode(scores) {
    FileHandle.standardOutput.write(data)
} else {
    print("null")
}
