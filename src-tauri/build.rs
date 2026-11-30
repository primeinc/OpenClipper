use sha2::{Digest, Sha256};
use std::{fs, path::Path};

fn verify_youtube_solver() {
    const ASSETS: [(&str, &str); 2] = [
        ("yt.solver.core.min.js", "18da6ce0758b416e7ae645084f4f8801f9f9d59d6c477c05eaa0ff94ebd8cc00"),
        ("yt.solver.lib.min.js", "c55987fe697e5b9ee18830163f7af85327e9bb5c3e674b969d38c8d205eaa577"),
    ];
    for (name, expected) in ASSETS {
        let path = Path::new("vendor/yt-dlp-ejs").join(name);
        println!("cargo:rerun-if-changed={}", path.display());
        let bytes = fs::read(&path).unwrap_or_else(|error| {
            panic!("Cannot read YouTube solver {}: {error}", path.display())
        });
        assert_eq!(format!("{:x}", Sha256::digest(bytes)), expected, "{name}: solver SHA-256 mismatch");
    }
}

fn verify_clipper_vision_models() {
    let root = Path::new("resources/models/clipper-vision");
    let manifest_path = root.join("manifest.json");
    println!("cargo:rerun-if-changed={}", manifest_path.display());
    let manifest_bytes = fs::read(&manifest_path)
        .unwrap_or_else(|error| panic!("Cannot read {}: {error}", manifest_path.display()));
    let manifest: serde_json::Value = serde_json::from_slice(&manifest_bytes)
        .unwrap_or_else(|error| panic!("Invalid {}: {error}", manifest_path.display()));
    let models = manifest["models"]
        .as_object()
        .expect("clipper vision manifest must contain a models object");
    for (name, model) in models {
        let file_name = model["onnxFile"]
            .as_str()
            .unwrap_or_else(|| panic!("{name}: missing onnxFile"));
        let expected = model["onnxSha256"]
            .as_str()
            .unwrap_or_else(|| panic!("{name}: missing onnxSha256"));
        let path = root.join(file_name);
        println!("cargo:rerun-if-changed={}", path.display());
        let bytes = fs::read(&path).unwrap_or_else(|error| {
            panic!("Cannot read bundled model {}: {error}", path.display())
        });
        let actual = format!("{:x}", Sha256::digest(bytes));
        assert_eq!(actual, expected, "{name}: bundled ONNX SHA-256 mismatch");
        if let (Some(label_file), Some(label_hash)) =
            (model["labelFile"].as_str(), model["labelSha256"].as_str())
        {
            let label_path = root.join(label_file);
            println!("cargo:rerun-if-changed={}", label_path.display());
            let label_bytes = fs::read(&label_path).unwrap_or_else(|error| {
                panic!(
                    "Cannot read bundled label file {}: {error}",
                    label_path.display()
                )
            });
            assert_eq!(
                format!("{:x}", Sha256::digest(label_bytes)),
                label_hash,
                "{name}: bundled label SHA-256 mismatch"
            );
        }
    }
}

/// Stage the verified native runtime resources before tauri_build resolves its
/// resource glob. Tauri then copies this same set beside the executable and
/// the installer uses it as its bundle source.
fn stage_windows_runtime_dlls() {
    use std::{collections::BTreeMap, path::PathBuf};

    println!("cargo:rerun-if-env-changed=SHERPA_ONNX_LIB_DIR");
    let lib_dir = PathBuf::from(std::env::var_os("SHERPA_ONNX_LIB_DIR")
        .expect("SHERPA_ONNX_LIB_DIR is required for the Windows build; run npm run sherpa:directml"));
    assert!(lib_dir.join("sherpa-onnx-c-api.lib").is_file(),
        "DirectML import library missing in {}; run npm run sherpa:directml", lib_dir.display());

    let mut sources = BTreeMap::<String, PathBuf>::new();
    println!("cargo:rerun-if-changed={}", lib_dir.display());
    for entry in fs::read_dir(&lib_dir).unwrap_or_else(|error|
        panic!("Cannot read DirectML library directory {}: {error}", lib_dir.display())) {
        let entry = entry.expect("Cannot enumerate DirectML library directory");
        let source = entry.path();
        let name = entry.file_name().into_string().expect("Invalid runtime DLL filename");
        if !source.is_file()
            || !name.to_ascii_lowercase().ends_with(".dll")
            || name.eq_ignore_ascii_case("DirectML.Debug.dll")
            || name.eq_ignore_ascii_case("tauri_app_lib.dll") {
            continue;
        }
        sources.insert(name, source);
    }

    // Keep the two ONNX Runtime versions separate. The newer DirectML
    // redistributable and its provider dependencies come from the pinned
    // vocals-isolation package, rather than stale DLLs beside a previous build.
    let ort = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../third_party/onnxruntime-directml/1.23.0/runtimes/win-x64/native");
    println!("cargo:rerun-if-changed={}", ort.display());
    sources.insert("onnxruntime_ort.dll".into(), ort.join("onnxruntime.dll"));
    sources.insert("DirectML.dll".into(), ort.join("DirectML.dll"));
    let provider = ort.join("onnxruntime_providers_shared.dll");
    if provider.is_file() {
        sources.insert("onnxruntime_providers_shared.dll".into(), provider);
    }
    for name in ["sherpa-onnx-c-api.dll", "onnxruntime.dll", "onnxruntime_ort.dll", "DirectML.dll"] {
        assert!(sources.get(name).is_some_and(|path| path.is_file()),
            "Missing required Windows runtime DLL: {name}");
    }

    let resource_dir = Path::new("resources/win-runtime");
    fs::create_dir_all(resource_dir).expect("Cannot create Windows runtime resource directory");
    // Remove only obsolete DLLs from the generated staging directory, never
    // from a user project or the compiled dependency directories.
    for entry in fs::read_dir(resource_dir).expect("Cannot enumerate staged Windows DLLs") {
        let entry = entry.expect("Cannot enumerate staged Windows DLLs");
        let name = entry.file_name().into_string().expect("Invalid staged DLL filename");
        if name.to_ascii_lowercase().ends_with(".dll") && !sources.contains_key(&name) {
            fs::remove_file(entry.path()).expect("Cannot remove obsolete staged Windows DLL");
        }
    }
    for (name, source) in sources {
        println!("cargo:rerun-if-changed={}", source.display());
        let destination = resource_dir.join(name);
        // Preserve timestamps for identical artifacts so warm Cargo builds do
        // not perpetually rebuild due to their own generated resource files.
        let bytes = fs::read(&source).unwrap_or_else(|error|
            panic!("Cannot read {}: {error}", source.display()));
        if fs::read(&destination).ok().as_deref() != Some(bytes.as_slice()) {
            fs::write(&destination, &bytes).unwrap_or_else(|error|
                panic!("Cannot stage {}: {error}", destination.display()));
        }
    }
}

fn main() {
    verify_clipper_vision_models();
    verify_youtube_solver();
    if cfg!(target_os = "windows") {
        println!("cargo:rustc-link-arg=/WX");
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTDEPENDENCY:type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'");
        println!("cargo:rustc-link-arg-bins=/MANIFEST:NO");
        stage_windows_runtime_dlls();
        println!("cargo:rerun-if-env-changed=FFMPEG_DIR");
        let ffmpeg = std::env::var_os("FFMPEG_DIR").expect("FFMPEG_DIR must identify the static-md FFmpeg installation");
        println!("cargo:rustc-link-search=native={}", Path::new(&ffmpeg).join("lib").display());
        println!("cargo:rustc-link-lib=static=avcodec");
        println!("cargo:rustc-link-lib=static=avdevice");
        println!("cargo:rustc-link-lib=static=avfilter");
        println!("cargo:rustc-link-lib=static=avformat");
        println!("cargo:rustc-link-lib=static=avutil");
        println!("cargo:rustc-link-lib=static=swresample");
        println!("cargo:rustc-link-lib=static=swscale");

        println!("cargo:rustc-link-lib=ole32");
        println!("cargo:rustc-link-lib=oleaut32");
        println!("cargo:rustc-link-lib=strmiids");
        println!("cargo:rustc-link-lib=secur32");
        println!("cargo:rustc-link-lib=ws2_32");
        println!("cargo:rustc-link-lib=bcrypt");
        println!("cargo:rustc-link-lib=user32");
        println!("cargo:rustc-link-lib=mfplat");
        println!("cargo:rustc-link-lib=mfuuid");
        println!("cargo:rustc-link-lib=gdi32");
        println!("cargo:rustc-link-lib=advapi32");
    }
    tauri_build::build()
}
