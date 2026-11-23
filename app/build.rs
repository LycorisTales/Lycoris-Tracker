use std::{fs, io, path::Path};

fn main() {
    // The page is built into the app: rebuild when it changes.
    println!("cargo:rerun-if-changed=../web");
    // The app carries a copy of the page with its JSON compacted; the files
    // in web/ stay laid out for reading.
    let out = Path::new("gen/web");
    if out.exists() {
        fs::remove_dir_all(out).expect("clear gen/web");
    }
    copy(Path::new("../web"), out).expect("copy the page into gen/web");
    tauri_build::build();
}

fn copy(from: &Path, to: &Path) -> io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let (source, target) = (entry.path(), to.join(entry.file_name()));
        if entry.file_type()?.is_dir() {
            copy(&source, &target)?;
        } else if source
            .extension()
            .is_some_and(|extension| extension == "json")
        {
            let value: serde_json::Value = serde_json::from_slice(&fs::read(&source)?)
                .map_err(|error| io::Error::other(format!("{}: {error}", source.display())))?;
            fs::write(
                &target,
                serde_json::to_vec(&value).map_err(io::Error::other)?,
            )?;
        } else {
            fs::copy(&source, &target)?;
        }
    }
    Ok(())
}
