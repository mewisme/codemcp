fn main() {
    tauri_build::build();
    // Tauri's Windows resource manifest is linked into the primary executable,
    // but Cargo examples do not inherit that executable resource. An example
    // loading WRY needs Common Controls v6 for TaskDialogIndirect; without an
    // activation manifest, the Windows loader exits before main (0xC0000139).
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        // mt.exe cannot consume WSL UNC paths reliably. Place the exact source
        // manifest in Cargo's Windows-local OUT_DIR before linking examples.
        let source = std::path::Path::new(&std::env::var("CARGO_MANIFEST_DIR").unwrap())
            .join("tests/native-overlay-smoke.exe.manifest");
        let manifest = std::path::PathBuf::from(std::env::var("OUT_DIR").unwrap())
            .join("native-overlay-smoke.exe.manifest");
        std::fs::write(
            &manifest,
            include_str!("tests/native-overlay-smoke.exe.manifest"),
        )
        .expect("write Windows overlay smoke manifest");
        println!("cargo:rustc-link-arg-examples=/MANIFEST:EMBED");
        println!(
            "cargo:rustc-link-arg-examples=/MANIFESTINPUT:{}",
            manifest.display()
        );
        println!("cargo:rerun-if-changed={}", source.display());
    }
}
