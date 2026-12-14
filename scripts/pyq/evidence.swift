// Evidence imaging (read-only on PDFs). The page footer band (bottom 45pt), which carries the personal download
// watermark, is always painted white before anything is written.
//   crop <pdf> <page> <x> <y> <w> <h> <scale> <out.png> [hx hy hw hh]...   (points, top-left origin; red boxes = highlights)
//   diff <pdfA> <pdfB> <scale> <outDir>                                     (per-page pixel diff + side-by-side PNGs; JSON on stdout)
//   find <pdf> <text>                                                      (page and bounds of each match; JSON on stdout)
import Foundation
import PDFKit
import AppKit

let FOOTER: CGFloat = 45
func fail(_ m: String) -> Never { FileHandle.standardError.write("ERROR: \(m)\n".data(using: .utf8)!); exit(1) }
func open(_ p: String) -> PDFDocument { guard let d = PDFDocument(url: URL(fileURLWithPath: p)) else { fail("cannot open \(p)") }; return d }

func renderPage(_ page: PDFPage, _ s: CGFloat) -> (CGContext, CGFloat, CGFloat) {
    let box = page.bounds(for: .mediaBox)
    let w = Int(box.width * s), h = Int(box.height * s)
    let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: CGColorSpaceCreateDeviceRGB(),
                        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    ctx.setFillColor(.white); ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
    ctx.saveGState(); ctx.scaleBy(x: s, y: s); ctx.translateBy(x: -box.minX, y: -box.minY)
    page.draw(with: .mediaBox, to: ctx); ctx.restoreGState()
    ctx.setFillColor(.white); ctx.fill(CGRect(x: 0, y: 0, width: CGFloat(w), height: FOOTER * s)) // footer band (CG origin bottom-left)
    return (ctx, box.width, box.height)
}
func writePNG(_ img: CGImage, _ path: String) {
    if FileManager.default.fileExists(atPath: path) { fail("refusing to overwrite \(path)") }
    try! NSBitmapImageRep(cgImage: img).representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: path), options: .withoutOverwriting)
}

let a = CommandLine.arguments
switch a.count > 1 ? a[1] : "" {
case "crop":
    let doc = open(a[2]); let page = doc.page(at: Int(a[3])! - 1)!
    let v = a[4...7].map { CGFloat(Double($0)!) }; let s = CGFloat(Double(a[8])!)
    let (ctx, _, H) = renderPage(page, s)
    let hs = a.dropFirst(10).map { CGFloat(Double($0)!) }
    ctx.setStrokeColor(CGColor(red: 0.85, green: 0, blue: 0, alpha: 1)); ctx.setLineWidth(2.5)
    var i = 0
    while i + 3 < hs.count { ctx.stroke(CGRect(x: hs[i] * s, y: (H - hs[i + 1] - hs[i + 3]) * s, width: hs[i + 2] * s, height: hs[i + 3] * s)); i += 4 }
    let maxY = min(v[1] + v[3], H - FOOTER)
    let rect = CGRect(x: v[0] * s, y: v[1] * s, width: v[2] * s, height: (maxY - v[1]) * s).integral
    writePNG(ctx.makeImage()!.cropping(to: rect)!, a[9])
case "diff":
    let A = open(a[2]), B = open(a[3]); let s = CGFloat(Double(a[4])!); let dir = a[5]
    var pages: [[String: Any]] = []
    for i in 0..<max(A.pageCount, B.pageCount) {
        guard let pa = A.page(at: i), let pb = B.page(at: i) else { pages.append(["page": i + 1, "missing": true]); continue }
        let (ca, _, _) = renderPage(pa, s), (cb, _, _) = renderPage(pb, s)
        let w = min(ca.width, cb.width), h = min(ca.height, cb.height)
        let da = ca.data!.assumingMemoryBound(to: UInt8.self), db = cb.data!.assumingMemoryBound(to: UInt8.self)
        var n = 0, minX = Int.max, minY = Int.max, maxX = -1, maxY = -1
        for y in 0..<h { for x in 0..<w {
            let ia = (y * ca.width + x) * 4, ib = (y * cb.width + x) * 4
            if abs(Int(da[ia]) - Int(db[ib])) + abs(Int(da[ia+1]) - Int(db[ib+1])) + abs(Int(da[ia+2]) - Int(db[ib+2])) > 60 {
                n += 1; minX = min(minX, x); maxX = max(maxX, x); minY = min(minY, y); maxY = max(maxY, y)
            }
        } }
        var entry: [String: Any] = ["page": i + 1, "differingPixels": n]
        if n > 0 { entry["bboxPoints"] = ["x": Double(minX) / Double(s), "y": Double(minY) / Double(s), "w": Double(maxX - minX + 1) / Double(s), "h": Double(maxY - minY + 1) / Double(s)] }
        // side-by-side (A | B) with differing region boxed in red on both
        let out = CGContext(data: nil, width: w * 2 + 20, height: h, bitsPerComponent: 8, bytesPerRow: (w * 2 + 20) * 4, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        out.setFillColor(CGColor(gray: 0.6, alpha: 1)); out.fill(CGRect(x: 0, y: 0, width: w * 2 + 20, height: h))
        out.draw(ca.makeImage()!, in: CGRect(x: 0, y: 0, width: ca.width, height: ca.height))
        out.draw(cb.makeImage()!, in: CGRect(x: w + 20, y: 0, width: cb.width, height: cb.height))
        if n > 0 {
            out.setStrokeColor(CGColor(red: 0.9, green: 0, blue: 0, alpha: 1)); out.setLineWidth(3)
            for off in [0, w + 20] { out.stroke(CGRect(x: minX + off - 6, y: h - maxY - 7, width: maxX - minX + 13, height: maxY - minY + 13)) }
        }
        let file = String(format: "p%02d-side-by-side.png", i + 1)
        writePNG(out.makeImage()!, "\(dir)/\(file)"); entry["image"] = file
        pages.append(entry)
    }
    print(String(data: try! JSONSerialization.data(withJSONObject: ["pagesA": A.pageCount, "pagesB": B.pageCount, "pages": pages], options: [.sortedKeys]), encoding: .utf8)!)
case "find":
    let doc = open(a[2])
    let hits = doc.findString(a[3], withOptions: []).map { sel -> [String: Any] in
        let page = sel.pages.first!; let H = page.bounds(for: .mediaBox).height; let b = sel.bounds(for: page)
        return ["page": doc.index(for: page) + 1, "x": b.minX, "y": H - b.maxY, "w": b.width, "h": b.height]
    }
    print(String(data: try! JSONSerialization.data(withJSONObject: hits, options: [.sortedKeys]), encoding: .utf8)!)
default: fail("usage: evidence.swift crop|diff|find …")
}
