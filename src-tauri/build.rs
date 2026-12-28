use std::path::Path;

fn main() {
    println!("cargo:rerun-if-changed=../dist-web/index.html");
    println!("cargo:rerun-if-changed=tauri.conf.json");
    println!("cargo:rerun-if-changed=resources/python-runtime/python.exe");
    println!("cargo:rerun-if-changed=resources/server/app.py");
    println!("cargo:rerun-if-changed=resources/scu-mcp.exe");
    println!("cargo:rerun-if-env-changed=SCU_ALLOW_EMPTY_BUNDLE");
    println!("cargo:rerun-if-env-changed=TAURI_CONFIG");

    if std::env::var_os("TAURI_CONFIG").is_none() {
        let missing_dist = !Path::new("../dist-web/index.html").is_file();
        let missing_resources = !Path::new("resources/python-runtime/python.exe").is_file()
            || !Path::new("resources/server/app.py").is_file()
            || !Path::new("resources/scu-mcp.exe").is_file();

        if missing_dist || missing_resources {
            let profile = std::env::var("PROFILE").unwrap_or_default();
            let allow_empty = std::env::var("SCU_ALLOW_EMPTY_BUNDLE")
                .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
                .unwrap_or(false);
            if profile == "release" && !allow_empty {
                panic!(
                    "Release 构建缺少必要产物 (missing_dist={missing_dist}, missing_resources={missing_resources})。\
请先运行 npm run build:web、node scripts/sync-server-resources.mjs 及 scripts/package-python.ps1，\
或显式设置 SCU_ALLOW_EMPTY_BUNDLE=1 跳过。"
                );
            }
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
