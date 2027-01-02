fn main() {
    if std::env::var_os("CARGO_FEATURE_WEBVIEW").is_some() {
        tauri_build::build();
    }
}
