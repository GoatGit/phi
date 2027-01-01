fn main() {
    let google_services = "gen/android/app/google-services.json";
    println!("cargo:rerun-if-changed={google_services}");
    if std::path::Path::new(google_services).is_file() {
        println!("cargo:rustc-env=PHI_FCM_CONFIGURED=1");
    }
    tauri_build::build()
}
