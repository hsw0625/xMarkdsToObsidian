// macOS helper. Vision and bitmap processing stay on the machine.
import AppKit
import Vision

struct Label: Codable {
    let text: String
    let rect: CGRect
    var rows: Int? = nil
}
enum Failure: Error { case invalidImage, invalidOutput }

func load(_ path: String) throws -> CGImage {
    guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
          CGImageSourceGetCount(source) == 1,
          let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [String: Any],
          (props[kCGImagePropertyOrientation as String] as? Int ?? 1) == 1,
          let w = props[kCGImagePropertyPixelWidth as String] as? Int,
          let h = props[kCGImagePropertyPixelHeight as String] as? Int,
          w > 0, h > 0, w <= 8192, h <= 8192, w*h <= 16_000_000,
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { throw Failure.invalidImage }
    return image
}

func recognize(_ image: CGImage) throws -> [Label] {
    let request = VNRecognizeTextRequest()
    request.recognitionLanguages = ["en-US"]
    request.usesLanguageCorrection = false
    try VNImageRequestHandler(cgImage: image).perform([request])
    let observations = request.results ?? []
    let boxes = observations.map { VNImageRectForNormalizedRect($0.boundingBox, image.width, image.height).integral }
    var labels = [Label]()
    for (i, observation) in observations.enumerated() {
        let box = boxes[i]
        guard let best = observation.topCandidates(1).first, best.confidence >= 0.5,
              box.height >= 12, box.width > box.height,
              abs(observation.topLeft.y - observation.topRight.y) * CGFloat(image.height) < box.height * 0.25,
              !boxes.indices.contains(where: { $0 != i && boxes[$0].intersection(box).height > box.height * 0.2 }) else { continue }
        labels.append(Label(text: best.string, rect: box))
    }
    return labels
}

struct Color {
    let r, g, b: Int
    var ns: NSColor {
        NSColor(srgbRed: CGFloat(r)/255, green: CGFloat(g)/255, blue: CGFloat(b)/255, alpha: 1)
    }
    func distance(_ c: Color) -> Int {
        max(abs(r-c.r), abs(g-c.g), abs(b-c.b))
    }
}

// Only cover labels surrounded by a nearly uniform margin. Reject gradients,
// transparency, intersecting strokes, and mixed foreground colors.
func palette(_ ctx: CGContext, _ box: CGRect) -> (CGRect, Color, Color)? {
    let bytes = ctx.data!.assumingMemoryBound(to: UInt8.self)
    func pixel(_ x: Int, _ y: Int) -> Color {
        let offset = (ctx.height-1-y)*ctx.bytesPerRow + x*4
        return Color(r: Int(bytes[offset]), g: Int(bytes[offset+1]), b: Int(bytes[offset+2]))
    }
    // Vision can cut off ascenders or include a pixel of the next row.
    for padding in Array(0...max(3,Int(box.height/6))) + [-1,-2,-3] {
        let area = box.insetBy(dx: CGFloat(-max(0,padding)), dy: CGFloat(-padding))
        let x0 = Int(area.minX), x1 = Int(area.maxX)-1, y0 = Int(area.minY), y1 = Int(area.maxY)-1
        guard x0 >= 0, y0 >= 0, x1 < ctx.width, y1 < ctx.height, x1 > x0, y1 > y0 else { return nil }
        let bg = pixel(x0, y0)
        if (x0...x1).contains(where: { bg.distance(pixel($0,y0)) > 38 || bg.distance(pixel($0,y1)) > 38 }) ||
           (y0...y1).contains(where: { bg.distance(pixel(x0,$0)) > 38 || bg.distance(pixel(x1,$0)) > 38 }) { continue }
        var ink = [Color]()
        var plain = 0
        for y in y0...y1 {
            for x in x0...x1 {
                if bytes[(ctx.height-1-y)*ctx.bytesPerRow + x*4 + 3] != 255 { return nil }
                let c = pixel(x,y)
                if bg.distance(c) <= 22 { plain += 1 }
                else if bg.distance(c) >= 55 { ink.append(c) }
            }
        }
        let count = (x1-x0+1)*(y1-y0+1)
        guard plain > count/2, ink.count > count/50 else { return nil }
        ink.sort { bg.distance($0) > bg.distance($1) }
        let fg = ink[ink.count/6]
        if ink.prefix(ink.count/4).filter({ $0.distance(fg) > 64 }).count > ink.count/20 { return nil }
        return (area,bg,fg)
    }
    return nil
}

func render(_ image: CGImage, labels: [Label], output: String) throws -> Int {
    guard let ctx = CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0,
                              space: CGColorSpace(name: CGColorSpace.sRGB)!,
                              bitmapInfo: CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.premultipliedLast.rawValue) else { throw Failure.invalidOutput }
    ctx.draw(image, in: CGRect(x:0, y:0, width:image.width, height:image.height))
    NSGraphicsContext.saveGraphicsState()
    defer { NSGraphicsContext.restoreGraphicsState() }
    NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: false)
    var drawn = 0
    for label in labels {
        let box = label.rect
        guard let (area,bg,fg) = palette(ctx,box) else { continue }
        let rows = label.rows ?? 1
        let lineHeight = box.height / CGFloat(rows)
        var size = floor(lineHeight * 0.85)
        while size >= max(10, lineHeight * 0.55) {
            let font = NSFont.systemFont(ofSize: size, weight: size >= 30 ? .semibold : .regular)
            let text = NSAttributedString(string: label.text, attributes: [.font: font, .foregroundColor: fg.ns])
            let bounds = text.boundingRect(with: CGSize(width: box.width-2, height: .greatestFiniteMagnitude), options: [.usesLineFragmentOrigin])
            if bounds.width <= box.width && bounds.height <= min(area.height + 2, text.size().height * CGFloat(rows) + 1) {
                let aligned = rows > 1 || box.minX < CGFloat(image.width)*0.08 || labels.contains {
                    $0.rect != box && abs($0.rect.minX-box.minX) < 6 && abs($0.rect.midY-box.midY) < box.height*2
                }
                let x = aligned ? box.minX+1 : box.midX-bounds.width/2
                ctx.saveGState()
                ctx.clip(to: area)
                ctx.setFillColor(bg.ns.cgColor)
                ctx.fill(area)
                let frame = CGRect(x: x.rounded(), y: (box.midY-bounds.height/2).rounded(), width: box.width-2, height: ceil(bounds.height)+1)
                text.draw(with: frame, options: [.usesLineFragmentOrigin])
                ctx.restoreGState()
                drawn += 1
                break
            }
            size -= 1
        }
    }
    if drawn > 0 {
        guard let result = ctx.makeImage(),
              let file = CGImageDestinationCreateWithURL(URL(fileURLWithPath: output) as CFURL, "public.png" as CFString, 1, nil) else { throw Failure.invalidOutput }
        CGImageDestinationAddImage(file, result, nil)
        guard CGImageDestinationFinalize(file) else { throw Failure.invalidOutput }
    }
    return drawn
}

do {
    let args = CommandLine.arguments
    guard args.count >= 3 else { exit(1) }
    let image = try load(args[2])
    if args[1] == "scan" {
        FileHandle.standardOutput.write(try JSONEncoder().encode(recognize(image)))
    } else if args[1] == "render", args.count == 5 {
        let labels = try JSONDecoder().decode([Label].self, from: Data(contentsOf: URL(fileURLWithPath: args[3])))
        print(try render(image, labels: labels, output: args[4]))
    }
} catch { exit(1) }
