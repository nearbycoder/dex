// swift-tools-version: 6.2
import PackageDescription

/// DexCore: everything in the iOS app that isn't a view. The wire protocol, the agent connection (WebSocket, RPC,
/// synced state), sign-in, the chat transcript reducer, the OpenUI engine, and an in-process mock agent for tests and
/// previews. It builds for macOS too, so `swift test` runs its tests without a simulator.
let package = Package(
    name: "DexKit",
    platforms: [.iOS(.v26), .macOS(.v26)],
    products: [
        .library(name: "DexCore", targets: ["DexCore"]),
        // Calls' voice (Reverb-TTS + Whisper on ExecuTorch): the app only.
        .library(name: "DexVoice", targets: ["DexVoice"])
    ],
    dependencies: [
        // Runs Reverb-TTS (XNNPACK + CoreML) and Whisper (CoreML) on-device via ExecuTorch.
        // Pinned to an exact SwiftPM release commit (swiftpm-1.7.0.20261211) with CoreML + XNNPACK delegates.
        .package(url: "https://github.com/pytorch/executorch", revision: "1cd39217b6f17e1c312439377353cebf35876e70")
    ],
    targets: [
        .target(
            name: "DexCore",
            // Sidekicks: the ready-made looks (assets/sidekicks at the repo root), as PNGs with presets.json.
            resources: [.copy("Resources/openui-engine.js"), .copy("Resources/openui-spec.json"), .copy("Resources/Sidekicks")]
        ),
        .target(
            name: "DexVoice",
            dependencies: [
                "DexCore",
                .product(name: "executorch", package: "executorch"),
                .product(name: "backend_coreml", package: "executorch"),
                .product(name: "backend_xnnpack", package: "executorch"),
                .product(name: "kernels_optimized", package: "executorch"),
                .product(name: "kernels_quantized", package: "executorch"),
                .product(name: "kernels_llm", package: "executorch")
            ]
        ),
        .testTarget(
            name: "DexCoreTests",
            dependencies: ["DexCore", "DexVoice"],
            resources: [.copy("Fixtures")]
        )
    ]
)
