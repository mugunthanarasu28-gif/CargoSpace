// Reads the text on a screenshot and fails if any expected phrase is missing or sits under the clock.
//   swift read-screen.swift shot.png "phrase" "phrase"...
import AppKit
import Vision

let args = CommandLine.arguments
guard let image = NSImage(contentsOfFile: args[1])?.cgImage(forProposedRect: nil, context: nil, hints: nil) else { fatalError("no image") }
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
try VNImageRequestHandler(cgImage: image).perform([request])
let lines = (request.results ?? []).compactMap { r in r.topCandidates(1).first.map { (text: $0.string, top: 1 - r.boundingBox.maxY) } }
for l in lines { print(String(format: "%3.0f%%  %@", l.top * 100, l.text)) }
var ok = true
for phrase in args.dropFirst(2) {
    guard let hit = lines.first(where: { $0.text.localizedCaseInsensitiveContains(phrase) }) else { print("MISSING: \(phrase)"); ok = false; continue }
    if hit.top < 0.05 { print("UNDER THE STATUS BAR: \(phrase)"); ok = false }
}
exit(ok ? 0 : 1)
