use std::env;
use std::fs;
use std::path::{Path, PathBuf};

/// 根据文件扩展名返回对应的 HTTP Content-Type
fn mime_for_path(rel_path: &str) -> &'static str {
    let lower = rel_path.to_ascii_lowercase();
    if lower.ends_with(".html") {
        "text/html; charset=utf-8"
    } else if lower.ends_with(".js") || lower.ends_with(".mjs") {
        "application/javascript; charset=utf-8"
    } else if lower.ends_with(".css") {
        "text/css; charset=utf-8"
    } else if lower.ends_with(".json") {
        "application/json; charset=utf-8"
    } else if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".svg") {
        "image/svg+xml"
    } else if lower.ends_with(".ico") {
        "image/x-icon"
    } else if lower.ends_with(".woff2") {
        "font/woff2"
    } else if lower.ends_with(".woff") {
        "font/woff"
    } else {
        "application/octet-stream"
    }
}

/// 递归收集 dist 目录下的所有文件
fn collect_files(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) {
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(err) => panic!("无法读取静态资源目录 {}: {err}", dir.display()),
    };
    let mut paths: Vec<PathBuf> = entries.filter_map(|e| e.ok().map(|x| x.path())).collect();
    paths.sort();
    for path in paths {
        if path.is_dir() {
            collect_files(root, &path, out);
        } else if path.is_file() {
            let rel = path
                .strip_prefix(root)
                .expect("strip_prefix failed")
                .to_string_lossy()
                .replace('\\', "/");
            let url_path = format!("/{rel}");
            out.push((url_path, path));
        }
    }
}

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let dist_dir = manifest_dir.join("../dist");
    let index_html = dist_dir.join("index.html");

    if !index_html.is_file() {
        panic!("请先在项目根目录执行 npm run build 生成 dist/");
    }

    println!("cargo:rerun-if-changed={}", dist_dir.display());
    println!("cargo:rerun-if-changed={}", index_html.display());

    let dist_canon = fs::canonicalize(&dist_dir).unwrap_or_else(|_| dist_dir.clone());
    let mut assets = Vec::new();
    collect_files(&dist_canon, &dist_canon, &mut assets);

    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());
    let dest_rs = out_dir.join("embedded_assets.rs");

    let mut code = String::new();
    code.push_str("/// 查询编译期内嵌的前端静态资源\n");
    code.push_str("pub fn get_asset(path: &str) -> Option<(&'static str, &'static [u8])> {\n");
    code.push_str("    match path {\n");

    for (url_path, abs_path) in &assets {
        println!("cargo:rerun-if-changed={}", abs_path.display());
        let mime = mime_for_path(url_path);
        let path_str = abs_path.to_string_lossy();
        // 使用 Rust 原始字符串包裹绝对路径，避免 Windows 反斜杠转义问题
        let mut hashes = "#".to_string();
        while path_str.contains(&format!("\"{hashes}")) || path_str.contains(&format!("{hashes}\"")) {
            hashes.push('#');
        }
        code.push_str(&format!(
            "        {url:?} => Some(({mime:?}, include_bytes!(r{hashes}\"{path_str}\"{hashes}))),\n",
            url = url_path,
            mime = mime,
            hashes = hashes,
            path_str = path_str,
        ));
    }

    code.push_str("        _ => None,\n");
    code.push_str("    }\n");
    code.push_str("}\n");

    fs::write(&dest_rs, code).expect("写入 embedded_assets.rs 失败");

    #[cfg(windows)]
    {
        let icon_path = manifest_dir.join("../tauri-icons/icon.ico");
        println!("cargo:rerun-if-changed={}", icon_path.display());
        let mut res = tauri_winres::WindowsResource::new();
        if icon_path.is_file() {
            res.set_icon(&icon_path.to_string_lossy());
        }
        res.set("ProductName", "ScrapBox");
        res.set("FileDescription", "ScrapBox v3 - Rust Companion");
        res.set("OriginalFilename", "ScrapBox.exe");
        res.compile().expect("编译 Windows 资源图标失败");
    }
}
