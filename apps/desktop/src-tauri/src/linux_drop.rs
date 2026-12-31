//! WebKitGTK sometimes advertises only text/uri-list to the page. Keep
//! WebKit's normal HTML drag handling for links and in-app drags. For files
//! from another application, bind the GTK selection to its actual drop.
//! No renderer command accepts a path or grants filesystem access.
use gtk::prelude::*;
use std::cell::RefCell;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use tauri::{Manager, Url, WebviewWindow};
use webkit2gtk::WebViewExt;

fn local_path(raw: &str) -> Option<PathBuf> {
    let url = Url::parse(raw).ok()?;
    if url.scheme() != "file"
        || url.host().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    url.to_file_path().ok()
}

fn dropped_file(path: &Path, limit: u64) -> Option<(String, String, String)> {
    let name = path.file_name()?.to_str()?;
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.len() > limit {
        return None;
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .ok()?
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > limit {
        return None;
    }
    let (kind, _) = gtk::gio::content_type_guess(Some(path), Some(bytes.as_slice()));
    let mime = gtk::gio::content_type_get_mime_type(&kind).unwrap_or_default();
    Some((
        name.to_owned(),
        mime.to_string(),
        gtk::glib::base64_encode(&bytes).to_string(),
    ))
}

pub fn attach(window: &WebviewWindow) -> tauri::Result<()> {
    let handle = window.app_handle().clone();
    let label = window.label().to_owned();
    window.with_webview(move |platform| {
        let view = platform.inner();
        let pending = Rc::new(RefCell::new(None));
        let selection = pending.clone();
        view.connect_drag_data_received(move |_, context, _, _, data, _, _| {
            if context.drag_get_source_widget().is_some() || data.target().name() != "text/uri-list" {
                return;
            }
            let files = data.uris().iter().filter_map(|uri| local_path(uri)).collect::<Vec<_>>();
            selection.replace(Some((context.clone(), files)));
        });
        view.connect_drag_drop(move |view, context, x, y, time| {
            let Some((source, paths)) = pending.take() else { return false };
            if &source != context || paths.is_empty() || context.drag_get_source_widget().is_some() {
                return false;
            }
            let Some(url) = view.uri().and_then(|s| Url::parse(&s).ok()) else { return false };
            let gateway = handle.state::<super::AppState>().local_runtime.allowed_gateway_url();
            if super::browser::gateway_relative_path(&url, gateway.as_deref(), None).is_none() {
                return false;
            }
            let Some(target) = handle.get_webview_window(&label) else { return false };
            let page = serde_json::json!(url.as_str());
            let x = f64::from(x) / view.zoom_level();
            let y = f64::from(y) / view.zoom_level();
            context.drag_finish(true, false, time);
            tauri::async_runtime::spawn_blocking(move || {
                for path in paths {
                    let Some(file) = dropped_file(&path, 30 * 1024 * 1024) else { continue };
                    let Ok(payload) = serde_json::to_string(&file) else { continue };
                    let _ = target.eval(format!(r#"(() => {{
                        if (location.href !== {page}) return;
                        const target = document.elementFromPoint({x}, {y});
                        if (!target) return;
                        const [name, type, data] = {payload};
                        const bytes = atob(data), buffer = new Uint8Array(bytes.length);
                        for (let i = 0; i < bytes.length; i++) buffer[i] = bytes.charCodeAt(i);
                        const dataTransfer = new DataTransfer();
                        dataTransfer.items.add(new File([buffer], name, {{type}}));
                        target.dispatchEvent(new DragEvent("drop", {{dataTransfer, bubbles: true, cancelable: true}}));
                    }})()"#));
                }
            });
            true
        });
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_local_regular_files_become_uploads() {
        for uri in [
            "https://example.org/example.txt",
            "file://other/share/example.txt",
            "relative",
            "file:///example.txt?query",
        ] {
            assert!(local_path(uri).is_none());
        }
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("a b.txt");
        std::fs::write(&file, b"hello").unwrap();
        let uri = Url::from_file_path(&file).unwrap();
        assert_eq!(local_path(uri.as_str()), Some(file.clone()));
        assert!(dropped_file(root.path(), 10).is_none());
        assert!(dropped_file(&file, 4).is_none());
        let link = root.path().join("link");
        std::os::unix::fs::symlink(&file, &link).unwrap();
        assert!(dropped_file(&link, 5).is_none());
        let (name, _, bytes) = dropped_file(&file, 5).unwrap();
        assert_eq!(name, "a b.txt");
        assert_eq!(bytes, "aGVsbG8=");
    }
}
