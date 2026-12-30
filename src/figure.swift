// macOS helper. Vision and bitmap processing stay on the machine.
import AppKit
import Vision

struct Label: Codable {
    let text: String
    let rect: CGRect
    var rows: Int? = nil
    var rotation: Int? = nil
    var leadingMarker: Bool? = nil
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

struct Scan: Encodable {
    var recognized: Int
    var labels = [Label]()
    var skipped = [String:Int]()
}

func bitmap(_ image: CGImage) throws -> CGContext {
    guard let ctx = CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0,
                              space: CGColorSpace(name: CGColorSpace.sRGB)!,
                              bitmapInfo: CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.premultipliedLast.rawValue) else { throw Failure.invalidOutput }
    ctx.draw(image, in: CGRect(x:0, y:0, width:image.width, height:image.height))
    return ctx
}

// Locate a real whitespace band between stacked labels. Do not split
// intersecting columns, duplicate detections, or labels without a clear gap.
func divideRows(_ ctx: CGContext, _ upper: CGRect, _ lower: CGRect) -> CGFloat? {
    let common = upper.intersection(lower)
    guard common.width >= min(upper.width, lower.width)*0.65,
          common.height <= min(upper.height, lower.height)*0.5 else { return nil }
    let bytes = ctx.data!.assumingMemoryBound(to: UInt8.self)
    let margin = Int(min(upper.height,lower.height)/10)
    let left = max(0,Int(common.minX)), right = min(ctx.width,Int(common.maxX))
    var best = 0, length = 0, cut = 0
    for y in max(0,Int(common.minY)-margin)..<min(ctx.height,Int(common.maxY)+margin) {
        let row = (ctx.height-1-y)*ctx.bytesPerRow
        var hi = 0, lo = 765
        for x in left..<right {
            let i = row+x*4
            let sum = Int(bytes[i])+Int(bytes[i+1])+Int(bytes[i+2])
            hi = max(hi,sum); lo = min(lo,sum)
            if hi-lo > 120 { break }
        }
        length = hi-lo <= 120 ? length+1 : 0
        if length > best { best = length; cut = y+1-length/2 }
    }
    return best >= 3 ? CGFloat(cut) : nil
}

func recognize(_ image: CGImage) throws -> Scan {
    let request = VNRecognizeTextRequest()
    request.recognitionLanguages = ["en-US"]
    request.usesLanguageCorrection = false
    try VNImageRequestHandler(cgImage: image).perform([request])
    let observations = request.results ?? []
    var boxes = observations.map { VNImageRectForNormalizedRect($0.boundingBox, image.width, image.height).integral }
    var scan = Scan(recognized: observations.count)
    var pixels: CGContext?
    for i in boxes.indices {
        for j in boxes.indices where boxes[i].midY > boxes[j].midY && boxes[i].intersects(boxes[j]) {
            if pixels == nil { pixels = try bitmap(image) }
            if let cut = divideRows(pixels!,boxes[i],boxes[j]) {
                let top = boxes[i].maxY
                boxes[i].origin.y = cut
                boxes[i].size.height = top-cut
                boxes[j].size.height = cut-boxes[j].minY
            }
        }
    }
    for (i, observation) in observations.enumerated() {
        let box = boxes[i]
        guard let best = observation.topCandidates(1).first, best.confidence >= 0.5 else {
            scan.skipped["confidence",default:0] += 1; continue
        }
        let dy = (observation.topRight.y - observation.topLeft.y) * CGFloat(image.height)
        let dx = (observation.topRight.x - observation.topLeft.x) * CGFloat(image.width)
        let vertical = box.height > box.width*2 && abs(dx) < box.width*0.25 && abs(dy) > box.height*0.75
        guard min(box.width,box.height) >= 12,
              vertical || (box.width > box.height && abs(dy) < box.height*0.25) else {
            scan.skipped["geometry",default:0] += 1; continue
        }
        guard !boxes.indices.contains(where: { $0 != i && boxes[$0].intersection(box).height > box.height * 0.2 }) else {
            scan.skipped["overlap",default:0] += 1; continue
        }
        scan.labels.append(Label(text: best.string, rect: box, rotation: vertical ? (dy>0 ? 1 : -1) : nil))
    }
    return scan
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

// For lightly textured or shaded surfaces, replace only the glyph pixels.
// Sample the nearest clean span on each axis, preserving local paper grain.
// A stroke touching a boundary may belong to the chart, so leave it intact.
struct Patch {
    let area: CGRect
    let foreground: Color
    let apply: () -> Void
}

func texturedPatch(_ ctx: CGContext, _ box: CGRect, marker: Bool) -> Patch? {
    let bytes = ctx.data!.assumingMemoryBound(to: UInt8.self)
    func index(_ x: Int,_ y: Int) -> Int { (ctx.height-1-y)*ctx.bytesPerRow+x*4 }
    func color(_ i: Int) -> Color {
        Color(r:Int(bytes[i]),g:Int(bytes[i+1]),b:Int(bytes[i+2]))
    }
    let w = Int(box.width), h = Int(box.height)
    guard w >= 12, h >= 12, w*h < 1500000,
          box.minX >= 0, box.minY >= 0, box.maxX <= CGFloat(ctx.width), box.maxY <= CGFloat(ctx.height) else { return nil }
    let left = Int(box.minX), bottom = Int(box.minY)
    var samples = [Color]()
    for y in stride(from:bottom,to:bottom+h,by:max(1,h/25)) {
        for x in stride(from:left,to:left+w,by:max(1,w/50)) { samples.append(color(index(x,y))) }
    }
    func median(_ channel: (Color)->Int) -> Int { samples.map(channel).sorted()[samples.count/2] }
    let bg = Color(r:median{$0.r},g:median{$0.g},b:median{$0.b})
    let contrasts = samples.map { bg.distance($0) }.sorted()
    guard contrasts[contrasts.count*2/3] < 45 else { return nil }
    let threshold = min(90,max(48,contrasts[contrasts.count/2]*3))
    let ink = samples.filter { bg.distance($0) > threshold }.sorted { bg.distance($0) > bg.distance($1) }
    guard ink.count > samples.count/55, ink.count < samples.count/3 else { return nil }
    let fg = ink[ink.count/6]
    guard bg.distance(fg) > threshold+20,
          ink.prefix(ink.count/4).allSatisfy({ fg.distance($0) < 68 }) else { return nil }
    var startX = left, endX = left+w-1
    func marked(_ x:Int,_ y:Int) -> Bool {
        let limit = marker && x == startX ? max(threshold, bg.distance(fg)*2/3) : threshold
        return bg.distance(color(index(x,y))) > limit
    }

    // Find clean edges independently; OCR can include part of a neighbouring
    // row or miss the tail of a letter. Never accept a cut through a stroke.
    func edge(_ start:Int,_ direction:Int,_ limit:Int,_ isClear:(Int)->Bool) -> Int? {
        for offset in 0...min(32,max(4,min(w,h)/5)) {
            for pos in [start+offset*direction,start-offset*direction] where pos>=0 && pos<limit {
                if isClear(pos) { return pos }
            }
        }
        return nil
    }
    // A chart dot may be included as a bullet by Vision. Separate it at a clean column.
    if marker {
        // Transparent scatter points may abut dark text. Split between the
        // high-contrast cores and leave the marker side of the gap alone.
        let threshold = max(threshold,bg.distance(fg)*2/3)
        guard let split = (left..<left+min(w/4,h)).first(where:{ x in
            !(bottom..<bottom+h).contains{bg.distance(color(index(x,$0))) > threshold}
        }), let right = edge(endX,1,ctx.width,{ x in !(bottom..<bottom+h).contains{marked(x,$0)} }) else {return nil}
        startX = split
        endX = right
    }
    guard let y0 = edge(bottom,-1,ctx.height,{ y in !(startX...endX).contains{marked($0,y)} }),
          let y1 = edge(bottom+h-1,1,ctx.height,{ y in !(startX...endX).contains{marked($0,y)} }),
          y1-y0 >= h*3/4,
          let x0 = edge(startX,-1,ctx.width,{ x in !(y0...y1).contains{marked(x,$0)} }),
          let x1 = edge(endX,1,ctx.width,{ x in !(y0...y1).contains{marked(x,$0)} }),
          x1-x0 >= w*3/4 else { return nil }
    // Check the corners after any expansion.
    guard !(x0...x1).contains(where:{ marked($0,y0) || marked($0,y1) }) else { return nil }
    let width = x1-x0+1, height = y1-y0+1
    var mask = [Bool](repeating:false,count:width*height)
    var count = 0
    for y in y0...y1 {
        for x in x0...x1 {
            guard bytes[index(x,y)+3]==255 else { return nil }
            if marked(x,y) {
                count += 1
                // Include antialiased edges without repainting the entire box.
                let i = (y-y0)*width+x-x0
                for delta in [-width,0,width] {
                    for dx in -1...1 { mask[i+delta+dx] = true }
                }
            }
        }
    }
    guard count > mask.count/60, count < mask.count/3 else { return nil }
    let area = CGRect(x:x0,y:y0,width:width,height:height)
    var edits = [(Int,Color)]()
    for i in mask.indices where mask[i] {
        let x = i%width, y = i/width
        func span(_ step:Int,_ before:Int,_ after:Int) -> (Int,Int)? {
            var a = 1, b = 1
            let cap = max(6,min(64,min(w,h)/3))
            while a<before && a<=cap && mask[i-step*a] { a += 1 }
            while b<after && b<=cap && mask[i+step*b] { b += 1 }
            guard a<=min(before,cap),b<=min(after,cap) else {return nil}
            return (a,b)
        }
        let horizontal = span(1,x,width-1-x), vertical = span(width,y,height-1-y)
        let pos = index(x+x0,y+y0)
        var step = 4
        var chosen = horizontal
        if let v = vertical, horizontal.map({v.0+v.1 < $0.0+$0.1}) ?? true {
            chosen = v; step = -ctx.bytesPerRow
        }
        guard let (a,b) = chosen else {
            // Crossbars sometimes block both axes. Sample diagonally in that
            // case, but reject thick shapes without any nearby paper pixels.
            if x==0 || x==width-1 || y==0 || y==height-1 { continue }
            var nearest: Color?
            for radius in 1...max(3,min(32,min(w,h)/5)) {
                for dx in [-radius,0,radius] where x+dx>=0 && x+dx<width {
                    for dy in [-radius,0,radius] where y+dy>=0 && y+dy<height {
                        if !mask[i+dx+dy*width] { nearest = color(index(x+x0+dx,y+y0+dy)) }
                    }
                }
                if nearest != nil { break }
            }
            guard let sample = nearest else { return nil }
            edits.append((pos,sample))
            continue
        }
        let u = color(pos-a*step), v = color(pos+b*step)
        func mix(_ m:Int,_ n:Int) -> Int { (m*b+n*a)/(a+b) }
        edits.append((pos,Color(r:mix(u.r,v.r),g:mix(u.g,v.g),b:mix(u.b,v.b))))
    }
    return Patch(area:area,foreground:fg,apply:{
        for (i,c) in edits { bytes[i]=UInt8(c.r); bytes[i+1]=UInt8(c.g); bytes[i+2]=UInt8(c.b) }
    })
}

func patch(_ ctx: CGContext, _ box: CGRect, marker: Bool) -> Patch? {
    if let masked = texturedPatch(ctx,box,marker:marker) { return masked }
    if !marker, let (area,bg,fg) = palette(ctx,box) {
        return Patch(area:area,foreground:fg,apply:{ctx.setFillColor(bg.ns.cgColor);ctx.fill(area)})
    }
    return nil
}

struct RenderReport: Encodable {
    var count = 0
    var skipped = [String:Int]()
}

func render(_ image: CGImage, labels: [Label], output: String) throws -> RenderReport {
    let ctx = try bitmap(image)
    NSGraphicsContext.saveGraphicsState()
    defer { NSGraphicsContext.restoreGraphicsState() }
    NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: false)
    var result = RenderReport()
    for label in labels {
        let box = label.rect
        guard let patch = patch(ctx,box,marker:label.leadingMarker == true) else { result.skipped["background",default:0] += 1; continue }
        let area = patch.area
        let rows = label.rows ?? 1
        let rotated = label.rotation != nil
        let width = rotated ? area.height : area.width
        let height = rotated ? area.width : area.height
        let lineHeight = height / CGFloat(rows)
        var size = floor(lineHeight * 0.85)
        var drawn = false
        while size >= max(10, lineHeight * 0.48) {
            let font = NSFont.systemFont(ofSize: size, weight: size >= 30 ? .medium : .regular)
            let text = NSAttributedString(string: label.text, attributes: [.font: font, .foregroundColor: patch.foreground.ns])
            let bounds = text.boundingRect(with: CGSize(width: width-2, height: .greatestFiniteMagnitude), options: [.usesLineFragmentOrigin])
            if bounds.width <= width && bounds.height <= min(height+1, text.size().height * CGFloat(rows)+1) {
                let aligned = !rotated && (rows > 1 || box.minX < CGFloat(image.width)*0.08 || labels.contains {
                    $0.rect != box && abs($0.rect.minX-box.minX) < 6 && abs($0.rect.midY-box.midY) < box.height*2
                })
                ctx.saveGState()
                ctx.clip(to: area)
                patch.apply()
                ctx.translateBy(x:area.midX,y:area.midY)
                if let rotation = label.rotation {ctx.rotate(by:CGFloat(rotation)*CGFloat.pi/2)}
                let frame = CGRect(x:aligned ? -width/2+1 : -bounds.width/2, y:-bounds.height/2, width:width-2, height:ceil(bounds.height)+1)
                text.draw(with: frame, options: [.usesLineFragmentOrigin])
                ctx.restoreGState()
                drawn = true
                result.count += 1
                break
            }
            size -= 1
        }
        if !drawn { result.skipped["fit",default:0] += 1 }
    }
    if result.count > 0 {
        guard let image = ctx.makeImage(),
              let file = CGImageDestinationCreateWithURL(URL(fileURLWithPath: output) as CFURL, "public.png" as CFString, 1, nil) else { throw Failure.invalidOutput }
        CGImageDestinationAddImage(file, image, nil)
        guard CGImageDestinationFinalize(file) else { throw Failure.invalidOutput }
    }
    return result
}

do {
    let args = CommandLine.arguments
    guard args.count >= 3 else { exit(1) }
    let image = try load(args[2])
    if args[1] == "scan" {
        FileHandle.standardOutput.write(try JSONEncoder().encode(recognize(image)))
    } else if args[1] == "render", args.count == 5 {
        let labels = try JSONDecoder().decode([Label].self, from: Data(contentsOf: URL(fileURLWithPath: args[3])))
        FileHandle.standardOutput.write(try JSONEncoder().encode(render(image, labels: labels, output: args[4])))
    }
} catch { exit(1) }
