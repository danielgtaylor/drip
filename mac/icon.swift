import AppKit

// The same master painting supplies the Mac and web icons.
let path = "mac/Mark.png"
let source = try Data(contentsOf: URL(fileURLWithPath: path))
guard let painting = NSImage(data: source) else {
    fputs("Unable to read \(path)\n", stderr)
    exit(1)
}

enum Format { case square, rounded, mac }

func writeIcon(_ n: Int, _ format: Format, _ url: URL) throws {
    let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: n, pixelsHigh: n,
        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
        bytesPerRow: 0, bitsPerPixel: 0)!
    let ctx = NSGraphicsContext(bitmapImageRep: bitmap)!
    NSGraphicsContext.saveGraphicsState()
    defer { NSGraphicsContext.restoreGraphicsState() }
    NSGraphicsContext.current = ctx
    ctx.cgContext.scaleBy(x: CGFloat(n) / 1024, y: CGFloat(n) / 1024)
    let inset: CGFloat = format == .mac ? 100 : 0
    let rect = NSRect(x: 0, y: 0, width: 1024, height: 1024).insetBy(dx: inset, dy: inset)
    let radius = rect.width * 0.222
    let shape = NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius)
    if format == .mac {
        let shadow = NSShadow()
        shadow.shadowBlurRadius = CGFloat(n) * 0.018
        shadow.shadowOffset = NSSize(width: 0, height: CGFloat(n) * -0.010)
        shadow.shadowColor = NSColor.black.withAlphaComponent(0.23)
        shadow.set()
        NSColor.black.setFill()
        shape.fill()
        NSShadow().set()
    }
    if format != .square { shape.addClip() }
    ctx.imageInterpolation = .high
    painting.draw(in: rect, from: .zero, operation: .sourceOver, fraction: 1)
    if format == .mac {
        NSColor.white.withAlphaComponent(0.20).setStroke()
        shape.lineWidth = 3
        shape.stroke()
    }
    try bitmap.representation(using: .png, properties: [:])!.write(to: url, options: .atomic)
}

let dir = URL(fileURLWithPath: "build/Drip.iconset")
try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
for size in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let suffix = scale == 2 ? "@2x" : ""
        let name = "icon_\(size)x\(size)\(suffix).png"
        try writeIcon(size * scale, .mac, dir.appendingPathComponent(name))
    }
}
