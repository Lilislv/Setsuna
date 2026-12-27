use std::env;
use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-env-changed=HARI_FRIDA_DEVKIT_DIR");

    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let devkit_dir = env::var("HARI_FRIDA_DEVKIT_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| manifest_dir.join(".devkit").join("16.7.19"));

    let lib_name = if cfg!(target_os = "windows") {
        "frida-core.lib"
    } else {
        "libfrida-core.a"
    };

    if !devkit_dir.join(lib_name).is_file() {
        panic!(
            "Missing {} in {}. Run `node scripts/build-hari-engine.mjs` to download Frida 16.7.19 devkit.",
            lib_name,
            devkit_dir.display()
        );
    }

    println!("cargo:rustc-link-search=native={}", devkit_dir.display());
    println!("cargo:rustc-link-lib=static=frida-core");

    if cfg!(target_os = "windows") {
        for lib in [
            "advapi32",
            "crypt32",
            "dnsapi",
            "gdi32",
            "iphlpapi",
            "kernel32",
            "ole32",
            "psapi",
            "secur32",
            "setupapi",
            "shell32",
            "shlwapi",
            "user32",
            "winmm",
            "ws2_32",
        ] {
            println!("cargo:rustc-link-lib=dylib={lib}");
        }
    } else if cfg!(target_os = "linux") {
        for lib in ["dl", "m", "pthread", "resolv"] {
            println!("cargo:rustc-link-lib=dylib={lib}");
        }
    } else if cfg!(target_os = "macos") {
        println!("cargo:rustc-link-lib=dylib=resolv");
        println!("cargo:rustc-link-lib=dylib=bsm");
        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=AppKit");
    }
}
