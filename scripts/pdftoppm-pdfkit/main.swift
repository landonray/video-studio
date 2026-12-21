// pdftoppm-pdfkit: a stand-in for poppler's `pdftoppm`, built on macOS's own PDFKit, for Macs where
// Homebrew can't install poppler (e.g. an older macOS that Homebrew no longer ships packages for). It supports only what server/decks.ts passes:
//
//   pdftoppm-pdfkit -png -scale-to-x <width> -scale-to-y -1 [-l <last page>] <in.pdf> <out prefix>
//
// and writes <out prefix>-1.png, -2.png, … (one per page, <width> px wide, height keeping the page's
// aspect ratio, white background), like pdftoppm. Exits 1 with a message on stderr on any failure.
//
// Build: swiftc -O scripts/pdftoppm-pdfkit/main.swift -o ~/.local/bin/pdftoppm-pdfkit
// Then set PDFTOPPM_BIN to that path in the app's .env.
import AppKit
import Foundation
import PDFKit

func fail(_ message: String) -> Never {
  FileHandle.standardError.write("pdftoppm-pdfkit: \(message)\n".data(using: .utf8)!)
  exit(1)
}

var width = 0
var lastPage = Int.max
var positional: [String] = []
var args = Array(CommandLine.arguments.dropFirst())
while !args.isEmpty {
  let a = args.removeFirst()
  switch a {
  case "-png": break
  case "-scale-to-x":
    guard let v = args.first.flatMap(Int.init), v > 0 else { fail("-scale-to-x needs a positive number") }
    width = v; args.removeFirst()
  case "-scale-to-y":
    guard args.first == "-1" else { fail("only -scale-to-y -1 is supported") }
    args.removeFirst()
  case "-l":
    guard let v = args.first.flatMap(Int.init), v > 0 else { fail("-l needs a positive number") }
    lastPage = v; args.removeFirst()
  default:
    if a.hasPrefix("-") { fail("unsupported option \(a)") }
    positional.append(a)
  }
}
guard positional.count == 2 else { fail("usage: pdftoppm-pdfkit -png -scale-to-x W -scale-to-y -1 [-l N] in.pdf outprefix") }
guard width > 0 else { fail("-scale-to-x is required") }
guard let doc = PDFDocument(url: URL(fileURLWithPath: positional[0])) else { fail("can't open \(positional[0]) as a PDF") }
if doc.isLocked { fail("the PDF is password-protected") }

let count = min(doc.pageCount, lastPage)
for i in 0..<count {
  guard let page = doc.page(at: i) else { fail("can't read page \(i + 1)") }
  let box = page.bounds(for: .cropBox)
  let rotated = page.rotation % 180 != 0
  let pw = rotated ? box.height : box.width
  let ph = rotated ? box.width : box.height
  guard pw > 0, ph > 0 else { fail("page \(i + 1) has no size") }
  let height = max(1, Int((Double(width) * Double(ph) / Double(pw)).rounded()))
  guard let ctx = CGContext(
    data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
    space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
  ) else { fail("can't allocate a \(width)x\(height) image") }
  ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
  ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
  ctx.interpolationQuality = .high
  let scale = CGFloat(width) / pw
  ctx.scaleBy(x: scale, y: scale)
  page.draw(with: .cropBox, to: ctx)
  guard let image = ctx.makeImage() else { fail("can't render page \(i + 1)") }
  let rep = NSBitmapImageRep(cgImage: image)
  guard let png = rep.representation(using: .png, properties: [:]) else { fail("can't encode page \(i + 1)") }
  let out = URL(fileURLWithPath: "\(positional[1])-\(i + 1).png")
  do { try png.write(to: out) } catch { fail("can't write \(out.path): \(error.localizedDescription)") }
}
