use std::fs;
use std::path::{Path, PathBuf};

// Fingerprint of everything under public/. It becomes PIGEON_BUILD_ID, which
// names the service worker's cache and the ETag of the app's own files, so a
// deploy that changes any of them is picked up by already-open browsers
// without anyone clearing site data.
fn collect(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect(&path, out);
        } else {
            out.push(path);
        }
    }
}

fn main() {
    println!("cargo:rerun-if-changed=public/");

    let mut files = Vec::new();
    collect(Path::new("public"), &mut files);
    files.sort();

    // FNV-1a 64: stable across toolchains, unlike std's DefaultHasher, so the
    // id only changes when the files do.
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let mut feed = |bytes: &[u8]| {
        for b in bytes {
            hash ^= u64::from(*b);
            hash = hash.wrapping_mul(0x0100_0000_01b3);
        }
    };
    for path in &files {
        println!("cargo:rerun-if-changed={}", path.display());
        feed(path.to_string_lossy().as_bytes());
        feed(&[0]);
        if let Ok(bytes) = fs::read(path) {
            feed(&bytes);
        }
        feed(&[0]);
    }
    println!("cargo:rustc-env=PIGEON_BUILD_ID={:016x}", hash);
}
