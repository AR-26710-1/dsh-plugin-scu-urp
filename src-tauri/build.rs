use std::path::Path;

fn main() {
    println!("cargo:rerun-if-changed=../dist-web");

    if !Path::new("../dist-web").exists() && std::env::var_os("TAURI_CONFIG").is_none() {
        let out_dir = std::env::var("OUT_DIR").expect("OUT_DIR not set");
        let fallback_dir = Path::new(&out_dir).join("dist-web-fallback");
        std::fs::create_dir_all(&fallback_dir).expect("failed to create fallback dist dir");
        let index_html = fallback_dir.join("index.html");
        if !index_html.exists() {
            std::fs::write(&index_html, "<!doctype html><html><body></body></html>")
                .expect("failed to write fallback index.html");
        }
        let override_json = serde_json_escape(&fallback_dir.to_string_lossy());
        // Safety: build.rs is single-threaded here before tauri_build::build()
        std::env::set_var("TAURI_CONFIG", &override_json);
        println!("cargo:rustc-env=TAURI_CONFIG={override_json}");
    }

    tauri_build::build()
}

fn serde_json_escape(path: &str) -> String {
    let escaped = path.replace('\\', "\\\\").replace('"', "\\\"");
    format!(r#"{{"build":{{"frontendDist":"{escaped}"}}}}"#)
}
