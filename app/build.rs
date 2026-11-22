fn main() {
    // The page is built into the app: rebuild when it changes.
    println!("cargo:rerun-if-changed=../web");
    tauri_build::build();
}
