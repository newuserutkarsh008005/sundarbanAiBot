// Stage A — mechanical extraction (no interpretation). macOS built-ins only: PDFKit, CoreGraphics, Vision.
//
//   swift extract.swift <pdf> <out.extracted.json> <figuresDir> <figuresRelPrefix>
//
// For every page:
//   * renders the page and runs Vision OCR (accurate, language correction OFF so code/identifiers stay verbatim);
//   * finds embedded images with a CGPDFScanner (q/Q/cm/Do), exports the ORIGINAL image data (no page
//     overlay, no footer) and OCRs it separately;
//   * samples green pixels around each line (the source marks correct options in green);
//   * drops site boilerplate and the per-download footer BEFORE anything is written. Any e-mail-like
//     token aborts the run, so personal data can never reach the output.
import Foundation
import PDFKit
import CoreGraphics
import Vision
import AppKit
import CryptoKit

let args = CommandLine.arguments
guard args.count == 5 else { FileHandle.standardError.write("usage: extract.swift <pdf> <out.json> <figuresDir> <figuresRelPrefix>\n".data(using: .utf8)!); exit(2) }
let pdfURL = URL(fileURLWithPath: args[1]), outURL = URL(fileURLWithPath: args[2])
let figuresDir = URL(fileURLWithPath: args[3]), figuresRel = args[4]
let RENDER_SCALE: CGFloat = 3.0

func fail(_ m: String) -> Never { FileHandle.standardError.write("ERROR: \(m)\n".data(using: .utf8)!); exit(1) }
if FileManager.default.fileExists(atPath: outURL.path) { fail("output exists, refusing to overwrite: \(outURL.lastPathComponent)") }
if FileManager.default.fileExists(atPath: figuresDir.path) { fail("figures dir exists, refusing to overwrite: \(figuresDir.lastPathComponent)") }

// ── filters (applied before writing) ─────────────────────────────────────────
// E-mail addresses with real TLDs, or anything on the IITM domain. Deliberately does NOT match code such as `x@app.route`.
let emailLike = try! NSRegularExpression(pattern: "([A-Za-z0-9•._%+-]+@[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)*\\.(com|org|net|edu|gov|in|io|co|uk|us|me|ai|dev|info)\\b)|iitm\\.ac\\.in", options: [.caseInsensitive])
let boilerplate: [NSRegularExpression] = [
    "^Downloaded by", "^Page \\d+ of \\d+$", "quiz ?spacee?\\.com", "^Quiz Space,?", "^uizSpace$", "^Q?uiz ?Space$",
    "^A product by", "^Unknown IITians$", "^Join us on Telegram$", "^New papers and updates$", "^Notes for every course$",
    "^unknowniitians\\.com$", "^More practice questions$", "^See the solution on Quiz Space", "^The correct options are marked in green",
    "^PREVIOUS YEAR PAPER WITH ANSWER KEY$", "^(\\.?com|spacee|quiz|quizs|quizsp|quizspa|izspacee|spacee\\.com|pacee\\.com|e\\.com)$",
].map { try! NSRegularExpression(pattern: $0, options: [.caseInsensitive]) }
func matches(_ re: NSRegularExpression, _ s: String) -> Bool { re.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil }
var removedCounts = ["footerOrPII": 0, "boilerplate": 0]
var removedBoilerplate: [String] = []   // logged verbatim (not PII); PII/footer lines are only counted
func keep(_ text: String) -> Bool {
    let t = text.trimmingCharacters(in: .whitespaces)
    if t.isEmpty { return false }
    if matches(emailLike, t) || t.lowercased().hasPrefix("downloaded by") { removedCounts["footerOrPII"]! += 1; return false }
    if boilerplate.contains(where: { matches($0, t) }) { removedCounts["boilerplate"]! += 1; removedBoilerplate.append(t); return false }
    return true
}

// ── OCR ──────────────────────────────────────────────────────────────────────
struct OCRLine { var text: String; var rect: CGRect; var conf: Float }   // rect: top-left origin, in the image's pixel space
func ocr(_ cg: CGImage) -> [OCRLine] {
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = .accurate
    req.usesLanguageCorrection = false
    req.recognitionLanguages = ["en-US"]
    req.minimumTextHeight = 0
    try? VNImageRequestHandler(cgImage: cg, options: [:]).perform([req])
    let W = CGFloat(cg.width), H = CGFloat(cg.height)
    return (req.results ?? []).compactMap { obs in
        guard let cand = obs.topCandidates(1).first else { return nil }
        let b = obs.boundingBox // normalized, bottom-left origin
        return OCRLine(text: cand.string, rect: CGRect(x: b.minX * W, y: (1 - b.maxY) * H, width: b.width * W, height: b.height * H), conf: cand.confidence)
    }
}

// ── embedded images via content-stream scanning ─────────────────────────────
final class ScanState {
    var ctm = CGAffineTransform.identity
    var clip = CGRect.infinite
    var stack: [(CGAffineTransform, CGRect)] = []
    var pendingRects: [CGRect] = []
    var clipPending = false
    var found: [(rect: CGRect, clip: CGRect, ctm: CGAffineTransform, stream: CGPDFStreamRef)] = []
    var table: CGPDFOperatorTableRef? = nil
}
func name(_ dict: CGPDFDictionaryRef, _ key: String) -> String? {
    var p: UnsafePointer<Int8>? = nil
    return CGPDFDictionaryGetName(dict, key, &p) ? String(cString: p!) : nil
}
let table = CGPDFOperatorTableCreate()!
CGPDFOperatorTableSetCallback(table, "q") { _, info in let s = Unmanaged<ScanState>.fromOpaque(info!).takeUnretainedValue(); s.stack.append((s.ctm, s.clip)) }
CGPDFOperatorTableSetCallback(table, "Q") { _, info in
    let s = Unmanaged<ScanState>.fromOpaque(info!).takeUnretainedValue()
    if let top = s.stack.popLast() { s.ctm = top.0; s.clip = top.1 } else { s.ctm = .identity; s.clip = .infinite }
}
// Rectangle clipping paths: `x y w h re` … `W n`. (Non-rectangular paths are approximated by their bounding boxes.)
CGPDFOperatorTableSetCallback(table, "re") { scanner, info in
    let s = Unmanaged<ScanState>.fromOpaque(info!).takeUnretainedValue()
    var f = [CGPDFReal](repeating: 0, count: 4)
    for i in (0..<4).reversed() { CGPDFScannerPopNumber(scanner, &f[i]) }
    s.pendingRects.append(CGRect(x: f[0], y: f[1], width: f[2], height: f[3]).standardized.applying(s.ctm))
}
for op in ["W", "W*"] {
    CGPDFOperatorTableSetCallback(table, op) { _, info in Unmanaged<ScanState>.fromOpaque(info!).takeUnretainedValue().clipPending = true }
}
for op in ["n", "f", "F", "f*", "S", "s", "B", "B*", "b", "b*"] {
    CGPDFOperatorTableSetCallback(table, op) { _, info in
        let s = Unmanaged<ScanState>.fromOpaque(info!).takeUnretainedValue()
        if s.clipPending, let first = s.pendingRects.first {
            let bounds = s.pendingRects.dropFirst().reduce(first) { $0.union($1) }
            s.clip = s.clip.intersection(bounds)
        }
        s.clipPending = false
        s.pendingRects.removeAll()
    }
}
CGPDFOperatorTableSetCallback(table, "cm") { scanner, info in
    let s = Unmanaged<ScanState>.fromOpaque(info!).takeUnretainedValue()
    var f = [CGPDFReal](repeating: 0, count: 6)
    for i in (0..<6).reversed() { CGPDFScannerPopNumber(scanner, &f[i]) }
    s.ctm = CGAffineTransform(a: f[0], b: f[1], c: f[2], d: f[3], tx: f[4], ty: f[5]).concatenating(s.ctm)
}
CGPDFOperatorTableSetCallback(table, "Do") { scanner, info in
    let s = Unmanaged<ScanState>.fromOpaque(info!).takeUnretainedValue()
    var nm: UnsafePointer<Int8>? = nil
    guard CGPDFScannerPopName(scanner, &nm), let nm else { return }
    let cs = CGPDFScannerGetContentStream(scanner)
    guard let obj = CGPDFContentStreamGetResource(cs, "XObject", nm) else { return }
    var stream: CGPDFStreamRef? = nil
    guard CGPDFObjectGetValue(obj, .stream, &stream), let stream, let dict = CGPDFStreamGetDictionary(stream) else { return }
    switch name(dict, "Subtype") {
    case "Image":
        s.found.append((CGRect(x: 0, y: 0, width: 1, height: 1).applying(s.ctm), s.clip, s.ctm, stream))
    case "Form":
        s.stack.append((s.ctm, s.clip))
        var arr: CGPDFArrayRef? = nil
        if CGPDFDictionaryGetArray(dict, "Matrix", &arr), let arr, CGPDFArrayGetCount(arr) == 6 {
            var f = [CGPDFReal](repeating: 0, count: 6)
            for i in 0..<6 { CGPDFArrayGetNumber(arr, i, &f[i]) }
            s.ctm = CGAffineTransform(a: f[0], b: f[1], c: f[2], d: f[3], tx: f[4], ty: f[5]).concatenating(s.ctm)
        }
        var res: CGPDFDictionaryRef? = nil
        CGPDFDictionaryGetDictionary(dict, "Resources", &res)
        let inner = CGPDFContentStreamCreateWithStream(stream, res ?? dict, cs)
        let sc = CGPDFScannerCreate(inner, s.table, info)
        CGPDFScannerScan(sc)
        if let top = s.stack.popLast() { s.ctm = top.0; s.clip = top.1 }
    default: break
    }
}

/// Decodes an image XObject to CGImage (JPEG/JPX directly; raw 8-bit Gray/RGB with optional SMask ignored).
func decodeImage(_ stream: CGPDFStreamRef) -> CGImage? {
    var fmt = CGPDFDataFormat.raw
    guard let data = CGPDFStreamCopyData(stream, &fmt) as Data?, let dict = CGPDFStreamGetDictionary(stream) else { return nil }
    if fmt == .jpegEncoded || fmt == .JPEG2000 {
        return NSBitmapImageRep(data: data)?.cgImage
    }
    var w: CGPDFInteger = 0, h: CGPDFInteger = 0, bpc: CGPDFInteger = 8
    CGPDFDictionaryGetInteger(dict, "Width", &w); CGPDFDictionaryGetInteger(dict, "Height", &h); CGPDFDictionaryGetInteger(dict, "BitsPerComponent", &bpc)
    guard w > 0, h > 0, bpc == 8 else { return nil }
    var comps = 3
    if let n = name(dict, "ColorSpace") { comps = (n == "DeviceGray") ? 1 : (n == "DeviceCMYK" ? 4 : 3) }
    else {
        var arr: CGPDFArrayRef? = nil
        if CGPDFDictionaryGetArray(dict, "ColorSpace", &arr), let arr {
            var first: UnsafePointer<Int8>? = nil
            CGPDFArrayGetName(arr, 0, &first)
            if let first, String(cString: first) == "ICCBased" {
                var icc: CGPDFStreamRef? = nil
                if CGPDFArrayGetStream(arr, 1, &icc), let icc, let idict = CGPDFStreamGetDictionary(icc) {
                    var n: CGPDFInteger = 3; CGPDFDictionaryGetInteger(idict, "N", &n); comps = Int(n)
                }
            } else { return nil } // Indexed/other: fall back to render crop
        }
    }
    guard comps == 1 || comps == 3, data.count >= Int(w) * Int(h) * comps else { return nil }
    let space = comps == 1 ? CGColorSpaceCreateDeviceGray() : CGColorSpaceCreateDeviceRGB()
    guard let provider = CGDataProvider(data: data as CFData) else { return nil }
    return CGImage(width: Int(w), height: Int(h), bitsPerComponent: 8, bitsPerPixel: 8 * comps, bytesPerRow: Int(w) * comps,
                   space: space, bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.none.rawValue), provider: provider,
                   decode: nil, shouldInterpolate: false, intent: .defaultIntent)
}

/// Upscales an image onto white (OCR on code screenshots is markedly better at 3x).
func upscale(_ src: CGImage, _ k: Int) -> CGImage? {
    let w = src.width * k, h = src.height * k
    guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: CGColorSpaceCreateDeviceRGB(),
                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
    ctx.interpolationQuality = .high
    ctx.setFillColor(.white); ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
    ctx.draw(src, in: CGRect(x: 0, y: 0, width: w, height: h))
    return ctx.makeImage()
}
/// Logged normalization of typographic characters that OCR substitutes in code screenshots.
let OCR_CHAR_MAP: [Character: Character] = ["\u{2039}": "<", "\u{203A}": ">", "\u{201C}": "\"", "\u{201D}": "\"", "\u{2018}": "'", "\u{2019}": "'"]
var normalizationCount = 0
func normalizeOCR(_ t: String) -> String {
    var changed = 0
    let out = String(t.map { c -> Character in if let m = OCR_CHAR_MAP[c] { changed += 1; return m }; return c })
    normalizationCount += changed
    return out
}
/// OCR at 3x (primary) and 2x (cross-check); each primary line is marked agree=false when the 2x reading differs.
func figureOCR(_ image: CGImage) -> [(OCRLine, Bool, String?)] {
    guard let i3 = upscale(image, 3), let i2 = upscale(image, 2) else { return ocr(image).map { ($0, true, nil) } }
    let primary = ocr(i3).map { OCRLine(text: normalizeOCR($0.text), rect: $0.rect.applying(CGAffineTransform(scaleX: 1.0/3, y: 1.0/3)), conf: $0.conf) }
    let secondary = ocr(i2).map { OCRLine(text: normalizeOCR($0.text), rect: $0.rect.applying(CGAffineTransform(scaleX: 0.5, y: 0.5)), conf: $0.conf) }
    return primary.map { line in
        let match = secondary.min(by: { abs($0.rect.midY - line.rect.midY) < abs($1.rect.midY - line.rect.midY) })
        let near = match.map { abs($0.rect.midY - line.rect.midY) < max(line.rect.height * 0.6, 3) } ?? false
        let agree = near && match!.text == line.text
        return (line, agree, near && !agree ? match!.text : nil)
    }
}

func render(_ page: PDFPage, scale: CGFloat) -> CGImage? {
    let box = page.bounds(for: .mediaBox)
    let img = page.thumbnail(of: NSSize(width: box.width * scale, height: box.height * scale), for: .mediaBox)
    var r = CGRect(origin: .zero, size: img.size)
    return img.cgImage(forProposedRect: &r, context: nil, hints: nil)
}
func greenRatio(_ img: CGImage, _ rect: CGRect) -> Double {
    guard let crop = img.cropping(to: rect.integral.intersection(CGRect(x: 0, y: 0, width: img.width, height: img.height))),
          let ctx = CGContext(data: nil, width: crop.width, height: crop.height, bitsPerComponent: 8, bytesPerRow: crop.width * 4,
                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return 0 }
    ctx.draw(crop, in: CGRect(x: 0, y: 0, width: crop.width, height: crop.height))
    guard let p = ctx.data?.assumingMemoryBound(to: UInt8.self) else { return 0 }
    var green = 0
    let n = crop.width * crop.height
    for i in 0..<n {
        let r = Int(p[i * 4]), g = Int(p[i * 4 + 1]), b = Int(p[i * 4 + 2])
        if g > r + 25 && g > b + 15 { green += 1 }
    }
    return n == 0 ? 0 : Double(green) / Double(n)
}
/// Option controls (radio buttons / checkboxes) are drawn at a fixed column inside option boxes.
/// Finds square-ish blobs in x∈[57.5,68]pt whose left gutter x∈[52,56.5]pt is empty, outside figures.
struct Control { var y: CGFloat; var x: CGFloat; var size: CGFloat; var green: Double; var filled: Bool }
func findControls(_ img: CGImage, scale S: CGFloat, exclude: [CGRect]) -> [Control] {
    let w = img.width, h = img.height
    guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: CGColorSpaceCreateDeviceRGB(),
                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return [] }
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
    guard let base = ctx.data?.assumingMemoryBound(to: UInt8.self) else { return [] }
    // CGContext memory is top-down for this bitmap; row 0 = top.
    func px(_ x: Int, _ y: Int) -> (Int, Int, Int) { let i = (y * w + x) * 4; return (Int(base[i]), Int(base[i+1]), Int(base[i+2])) }
    func isInk(_ x: Int, _ y: Int) -> Bool {
        let (r, g, b) = px(x, y)
        if r > 232 && g > 232 && b > 232 { return false }                       // white
        if g > 200 && r > 195 && b > 195 && g >= r && g >= b { return false }    // pale green option-box fill
        return true
    }
    func isGreen(_ x: Int, _ y: Int) -> Bool { let (r, g, b) = px(x, y); return g > r + 40 && g > b + 25 }
    let x0 = Int(57.5 * S), x1 = Int(68 * S), l0 = Int(52 * S), l1 = Int(56.5 * S)
    var rowInk = [Int](repeating: 0, count: h), leftInk = [Int](repeating: 0, count: h)
    for y in 0..<h {
        var c = 0; for x in x0..<min(x1, w) where isInk(x, y) { c += 1 }; rowInk[y] = c
        var lc = 0; for x in l0..<min(l1, w) where isInk(x, y) { lc += 1 }; leftInk[y] = lc
    }
    var out: [Control] = []
    var y = 0
    while y < h {
        guard rowInk[y] > 0 else { y += 1; continue }
        var e = y; while e + 1 < h && rowInk[e + 1] > 0 { e += 1 }
        let height = CGFloat(e - y + 1) / S
        if height >= 6.5 && height <= 12 && leftInk[y...e].reduce(0, +) == 0 {
            var minX = Int.max, maxX = 0, greens = 0, total = 0
            for yy in y...e { for x in x0..<min(x1, w) where isInk(x, yy) { minX = min(minX, x); maxX = max(maxX, x); total += 1; if isGreen(x, yy) { greens += 1 } } }
            let width = CGFloat(maxX - minX + 1) / S
            let cy = (y + e) / 2, cx = (minX + maxX) / 2
            let ratio = width / height
            let center = CGRect(x: CGFloat(minX) / S, y: CGFloat(y) / S, width: width, height: height)
            let insideFigure = exclude.contains { $0.insetBy(dx: -1, dy: -1).intersects(center) }
            if width >= 6.5 && ratio > 0.75 && ratio < 1.33 && !insideFigure {
                out.append(Control(y: CGFloat(cy) / S, x: CGFloat(cx) / S, size: (width + height) / 2,
                                   green: Double(greens) / Double(max(total, 1)), filled: isInk(cx, cy)))
            }
        }
        y = e + 1
    }
    return out
}

/// 5th-percentile luminance of a region: real text is dark (< ~120); the diagonal site watermark is faint (> ~170).
func inkLuminance(_ img: CGImage, _ rect: CGRect) -> Int {
    guard let crop = img.cropping(to: rect.integral.intersection(CGRect(x: 0, y: 0, width: img.width, height: img.height))),
          let ctx = CGContext(data: nil, width: crop.width, height: crop.height, bitsPerComponent: 8, bytesPerRow: crop.width * 4,
                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return 255 }
    ctx.draw(crop, in: CGRect(x: 0, y: 0, width: crop.width, height: crop.height))
    guard let p = ctx.data?.assumingMemoryBound(to: UInt8.self) else { return 255 }
    var hist = [Int](repeating: 0, count: 256)
    let n = crop.width * crop.height
    for i in 0..<n {
        let r: Double = Double(p[i * 4]), g: Double = Double(p[i * 4 + 1]), b: Double = Double(p[i * 4 + 2])
        let lum: Double = 0.299 * r + 0.587 * g + 0.114 * b
        hist[min(255, Int(lum))] += 1
    }
    var acc = 0
    for v in 0..<256 { acc += hist[v]; if acc >= max(1, n / 20) { return v } }
    return 255
}

func pngData(_ cg: CGImage) -> Data? { NSBitmapImageRep(cgImage: cg).representation(using: .png, properties: [:]) }
func r1(_ v: CGFloat) -> Double { (Double(v) * 10).rounded() / 10 }

// ── main ─────────────────────────────────────────────────────────────────────
guard let doc = PDFDocument(url: pdfURL), let cgDoc = CGPDFDocument(pdfURL as CFURL) else { fail("cannot open PDF") }
let pdfData = try! Data(contentsOf: pdfURL)
let sha = SHA256.hash(data: pdfData).map { String(format: "%02x", $0) }.joined()
try! FileManager.default.createDirectory(at: figuresDir, withIntermediateDirectories: true)

var pagesOut: [[String: Any]] = []
var figureCount = 0
for i in 0..<doc.pageCount {
    let pageNo = i + 1
    guard let page = doc.page(at: i), let cgPage = cgDoc.page(at: pageNo) else { continue }
    let box = page.bounds(for: .mediaBox)
    let W = box.width, H = box.height
    guard let raster = render(page, scale: RENDER_SCALE) else { fail("render failed p\(pageNo)") }

    // embedded images
    let state = ScanState(); state.table = table
    let unmanaged = Unmanaged.passUnretained(state).toOpaque()
    let cs = CGPDFContentStreamCreateWithPage(cgPage)
    let scanner = CGPDFScannerCreate(cs, table, unmanaged)
    CGPDFScannerScan(scanner)

    var images: [[String: Any]] = []
    var imageRectsTop: [(String, CGRect)] = []
    var spriteCache: [Int: CGImage] = [:]
    for (k, f) in state.found.enumerated() {
        let pageRect = CGRect(x: box.minX, y: box.minY + 45, width: W, height: H - 45 - 34)   // excludes footer band (45pt) and header icons (34pt)
        let visible = f.rect.standardized.intersection(f.clip).intersection(pageRect)
        if visible.isNull || visible.width < 60 || visible.height < 18 { continue }          // icons / logos / off-page
        let top = CGRect(x: visible.minX - box.minX, y: H - (visible.maxY - box.minY), width: visible.width, height: visible.height)
        figureCount += 1
        let id = String(format: "p%02d-i%02d", pageNo, k + 1)
        var image: CGImage? = nil
        var origin = "embedded-crop"
        let key = unsafeBitCast(f.stream, to: Int.self)
        if let sprite = spriteCache[key] ?? decodeImage(f.stream) {
            spriteCache[key] = sprite
            // page space → image unit square (origin bottom-left) → sprite pixels (origin top-left)
            let u = visible.applying(f.ctm.inverted())
            let px = CGRect(x: u.minX * CGFloat(sprite.width), y: (1 - u.maxY) * CGFloat(sprite.height),
                            width: u.width * CGFloat(sprite.width), height: u.height * CGFloat(sprite.height)).integral
            image = sprite.cropping(to: px.intersection(CGRect(x: 0, y: 0, width: sprite.width, height: sprite.height)))
        }
        if image == nil {   // fallback: crop the render (header/footer bands already excluded)
            image = raster.cropping(to: CGRect(x: top.minX * RENDER_SCALE, y: top.minY * RENDER_SCALE, width: top.width * RENDER_SCALE, height: top.height * RENDER_SCALE).integral)
            origin = "render-crop"
        }
        guard let image else { continue }
        let lines = figureOCR(image).filter { keep($0.0.text) }
        let file = "\(id).png"
        try! pngData(image)!.write(to: figuresDir.appendingPathComponent(file), options: .withoutOverwriting)
        let sx = top.width / CGFloat(image.width), sy = top.height / CGFloat(image.height)
        images.append([
            "id": id, "x": r1(top.minX), "y": r1(top.minY), "w": r1(top.width), "h": r1(top.height),
            "pixelW": image.width, "pixelH": image.height, "origin": origin, "file": "\(figuresRel)/\(file)",
            "ocr": lines.map { (l, agree, alt) -> [String: Any] in
                var e: [String: Any] = ["text": l.text, "x": r1(top.minX + l.rect.minX * sx), "y": r1(top.minY + l.rect.minY * sy),
                                        "w": r1(l.rect.width * sx), "h": r1(l.rect.height * sy), "conf": (Double(l.conf) * 100).rounded() / 100, "agree": agree]
                if let alt { e["alt"] = alt }
                return e
            },
        ])
        imageRectsTop.append((id, top))
    }

    // page OCR
    var lines: [[String: Any]] = []
    for l in ocr(raster) {
        guard keep(l.text) else { continue }
        let rect = CGRect(x: l.rect.minX / RENDER_SCALE, y: l.rect.minY / RENDER_SCALE, width: l.rect.width / RENDER_SCALE, height: l.rect.height / RENDER_SCALE)
        if rect.minY > H - 45 { removedCounts["footerOrPII"]! += 1; continue }   // footer band, whatever it says
        if rect.maxY < 34 { removedCounts["boilerplate"]! += 1; continue }        // header icon band
        let center = CGPoint(x: rect.midX, y: rect.midY)
        let inImage = imageRectsTop.first(where: { $0.1.insetBy(dx: -2, dy: -2).contains(center) })?.0
        // green: strip from the left card edge to the line start (radio + option box fill), and the line itself
        let strip = CGRect(x: 45 * RENDER_SCALE, y: l.rect.minY, width: max(l.rect.minX - 45 * RENDER_SCALE, 1), height: l.rect.height)
        var entry: [String: Any] = ["text": l.text, "x": r1(rect.minX), "y": r1(rect.minY), "w": r1(rect.width), "h": r1(rect.height),
                                    "conf": (Double(l.conf) * 100).rounded() / 100,
                                    "greenLeft": (greenRatio(raster, strip) * 1000).rounded() / 1000,
                                    "greenText": (greenRatio(raster, l.rect) * 1000).rounded() / 1000,
                                    "ink": inkLuminance(raster, l.rect)]
        if let inImage { entry["inImage"] = inImage }
        lines.append(entry)
    }
    lines.sort { (($0["y"] as! Double), ($0["x"] as! Double)) < (($1["y"] as! Double), ($1["x"] as! Double)) }
    // PDF text layer (cross-check only: fragmented and lossy in these files)
    var textLayer: [[String: Any]] = []
    if let sel = page.selection(for: box) {
        for ls in sel.selectionsByLine() {
            let b = ls.bounds(for: page)
            let t = (ls.string ?? "").replacingOccurrences(of: "\n", with: " ")
            let y = H - (b.maxY - box.minY)
            guard keep(t), y < H - 45, y + b.height > 34 else { continue }
            textLayer.append(["text": t, "x": r1(b.minX - box.minX), "y": r1(y), "w": r1(b.width), "h": r1(b.height)])
        }
    }
    let controls = findControls(raster, scale: RENDER_SCALE, exclude: imageRectsTop.map { $0.1 })
        .filter { $0.y > 34 && $0.y < H - 45 }
        .map { ["y": r1($0.y), "x": r1($0.x), "size": r1($0.size), "green": ($0.green * 100).rounded() / 100, "filled": $0.filled] as [String: Any] }
    pagesOut.append(["page": pageNo, "width": r1(W), "height": r1(H), "lines": lines, "images": images, "textLayer": textLayer, "controls": controls])
}

let out: [String: Any] = [
    "stage": "extraction",
    "source": ["file": pdfURL.lastPathComponent, "sha256": sha, "pages": doc.pageCount],
    "pipeline": ["version": "m4-extract-2", "renderScale": Double(RENDER_SCALE),
                 "ocr": "Apple Vision VNRecognizeTextRequest (accurate, languageCorrection=false, en-US)",
                 "images": "CoreGraphics CGPDFScanner; original embedded image data, OCR'd separately",
                 "coordinates": "PDF points, top-left origin"],
    "removed": removedCounts,
    "removedBoilerplateLines": removedBoilerplate,
    "ocrCharNormalizations": normalizationCount,
    "figureCount": figureCount,
    "pages": pagesOut,
]
let json = try! JSONSerialization.data(withJSONObject: out, options: [.prettyPrinted, .sortedKeys])
// Final PII guard over the serialized output.
if let s = String(data: json, encoding: .utf8), matches(emailLike, s) || s.lowercased().contains("downloaded by") { fail("PII guard tripped; nothing written") }
try! json.write(to: outURL, options: .withoutOverwriting)
print("ok pages=\(doc.pageCount) figures=\(figureCount) removed=\(removedCounts)")
