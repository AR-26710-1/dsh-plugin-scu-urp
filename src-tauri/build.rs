use std::path::Path;

fn main() {
    println!("cargo:rerun-if-changed=../dist-web");

    if std::env::var_os("TAURI_CONFIG").is_none() {
        let missing_dist = !Path::new("../dist-web").exists();
        let missing_resources = !Path::new("resources/python-runtime").exists()
            || !Path::new("resources/server").exists()
            || !Path::new("resources/scu-mcp.exe").exists();

        if missing_dist || missing_resources {
            let mut parts: Vec<String> = Vec::new();
            if missing_dist {
                let out_dir = std::env::var("OUT_DIR").expect("OUT_DIR not set");
                let fallback_dir = Path::new(&out_dir).join("dist-web-fallback");
                std::fs::create_dir_all(&fallback_dir).expect("failed to create fallback dist dir");
                let index_html = fallback_dir.join("index.html");
                if !index_html.exists() {
                    std::fs::write(&index_html, "<!doctype html><html><body></body></html>")
                        .expect("failed to write fallback index.html");
                }
                let escaped = json_escape(&fallback_dir.to_string_lossy());
                parts.push(format!(r#""build":{{"frontendDist":"{escaped}"}}"#));
            }
            if missing_resources {
                parts.push(r#""bundle":{"resources":[]}"#.to_string());
            }
            let override_json = format!("{{{}}}", parts.join(","));
            // Safety: build.rs is single-threaded here before tauri_build::build()
            std::env::set_var("TAURI_CONFIG", &override_json);
            println!("cargo:rustc-env=TAURI_CONFIG={override_json}");
        }
    }

    tauri_build::build()
}

fn json_escape(path: &str) -> String {
    path.replace('\\', "\\\\").replace('"', "\\\"")
}
