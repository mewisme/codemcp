//! Build script: links the NAPI runtime shims.
fn main() {
    napi_build::setup();
    // Cargo links the library inside its build directory, and the macOS linker records that absolute path as the library's
    // install name. A Node addon is loaded by path, so a fixed name keeps the build machine's directories out of the binary.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!(
            "cargo:rustc-cdylib-link-arg=-Wl,-install_name,@rpath/codemcp_native_workspace.node"
        );
    }
}
