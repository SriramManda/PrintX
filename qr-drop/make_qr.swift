import Foundation
import CoreImage
import ImageIO
import UniformTypeIdentifiers

guard CommandLine.arguments.count >= 3 else {
    fputs("Usage: make_qr <text> <output.png>\n", stderr)
    exit(1)
}

let text = CommandLine.arguments[1]
let outPath = CommandLine.arguments[2]

guard let data = text.data(using: .utf8),
      let filter = CIFilter(name: "CIQRCodeGenerator") else {
    fputs("Failed to init QR filter\n", stderr)
    exit(1)
}

filter.setValue(data, forKey: "inputMessage")
filter.setValue("M", forKey: "inputCorrectionLevel")

guard let rawCI = filter.outputImage else {
    fputs("Failed to generate QR image\n", stderr)
    exit(1)
}

let scaled = rawCI.transformed(by: CGAffineTransform(scaleX: 12.0, y: 12.0))
let ctx = CIContext(options: [.useSoftwareRenderer: true])

guard let cgImg = ctx.createCGImage(scaled, from: scaled.extent) else {
    fputs("Failed to rasterize QR CGImage\n", stderr)
    exit(1)
}

let outURL = URL(fileURLWithPath: outPath) as CFURL
guard let dest = CGImageDestinationCreateWithURL(outURL, UTType.png.identifier as CFString, 1, nil) else {
    fputs("Failed to create PNG destination\n", stderr)
    exit(1)
}

CGImageDestinationAddImage(dest, cgImg, nil)
if !CGImageDestinationFinalize(dest) {
    fputs("Failed to finalize PNG\n", stderr)
    exit(1)
}
