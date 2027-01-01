fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }
    println!("cargo:rerun-if-changed=src/surface.m");
    let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    let object = out.join("surface.o");
    assert!(std::process::Command::new("xcrun")
        .args(["clang", "-fobjc-arc", "-O2", "-c", "src/surface.m", "-o"])
        .arg(&object)
        .status()
        .unwrap()
        .success());
    println!("cargo:rustc-link-arg-bin=hushc-vulkan={}", object.display());
    for framework in ["IOSurface", "Foundation"] {
        println!("cargo:rustc-link-arg-bin=hushc-vulkan=-Wl,-framework,{framework}");
    }
}
