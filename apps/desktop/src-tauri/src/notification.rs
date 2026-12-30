//! The desktop Tauri notification plugin drops activation callbacks. Keep these
//! in the host so a suspended WebView can be revealed before it handles navigation.
use tauri::{AppHandle, Emitter, Manager};

pub fn set_unread_count(app: &AppHandle, count: u32) {
    if let Some(window) = app.get_webview_window("main") {
        #[cfg(not(windows))]
        let _ = window.set_badge_count((count > 0).then_some(i64::from(count)));
        #[cfg(windows)]
        let _ = window.set_overlay_icon(taskbar_badge(count));
    }
    crate::tray_and_hotkeys::set_tray_unread_count(app, count);
}

// Windows accepts an overlay image only. Draw a small device-independent counter
// without relying on installed fonts, OS text metrics or any renderer-supplied pixels.
#[cfg(any(windows, test))]
fn taskbar_badge(count: u32) -> Option<tauri::image::Image<'static>> {
    if count == 0 {
        return None;
    }
    // Three-bit rows for digits 0..9 and the overflow '+'.
    const GLYPHS: [[u8; 5]; 11] = [
        [7, 5, 5, 5, 7],
        [2, 6, 2, 2, 7],
        [7, 1, 7, 4, 7],
        [7, 1, 7, 1, 7],
        [5, 5, 7, 1, 1],
        [7, 4, 7, 1, 7],
        [7, 4, 7, 5, 7],
        [7, 1, 1, 1, 1],
        [7, 5, 7, 5, 7],
        [7, 5, 7, 1, 7],
        [0, 2, 7, 2, 0],
    ];
    let digits = match count {
        1..=9 => vec![count as usize],
        10..=99 => vec![count as usize / 10, count as usize % 10],
        _ => vec![9, 9, 10],
    };
    let width = if digits.len() == 3 { 2 } else { 4 };
    let left = (32 - (digits.len() * 4 - 1) * width) / 2;
    let mut rgba = vec![0; 32 * 32 * 4];
    for (i, pixel) in rgba.chunks_exact_mut(4).enumerate() {
        let (x, y) = (i % 32, i / 32);
        let radius = (x as f32 - 15.5).hypot(y as f32 - 15.5);
        pixel.copy_from_slice(&[193, 51, 58, ((16.5 - radius) * 255.0) as u8]);
        if x >= left && (6..26).contains(&y) {
            let col = (x - left) / width;
            if let Some(&digit) = digits.get(col / 4) {
                if GLYPHS[digit][(y - 6) / 4] & (4 >> (col % 4)) != 0 {
                    pixel.fill(255);
                }
            }
        }
    }
    Some(tauri::image::Image::new_owned(rgba, 32, 32))
}

#[test]
fn taskbar_counter_clears_and_caps_at_99_plus() {
    assert!(taskbar_badge(0).is_none());
    let pixels = |count| taskbar_badge(count).unwrap().rgba().to_vec();
    assert_ne!(pixels(1), pixels(2));
    assert_ne!(pixels(10), pixels(11));
    assert_ne!(pixels(99), pixels(100));
    assert_eq!(pixels(100), pixels(u32::MAX));
}

fn activated(app: &AppHandle, target: String) {
    super::leaf_desktop_focus_main_window(app.clone());
    if target == "test" {
        return;
    }
    let _ = app.emit_to(
        "main",
        crate::sidecar::HOST_BRIDGE_EVENT_CHANNEL,
        serde_json::json!({ "type": "notification_click", "target": target }),
    );
}

#[cfg(target_os = "linux")]
pub use linux::send;

#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use futures_lite::StreamExt;
    use std::collections::{HashMap, VecDeque};
    use tokio::sync::{Mutex, OnceCell};
    use zbus::{zvariant::Value, Connection, Message, Proxy};

    const SERVICE: &str = "org.freedesktop.Notifications";
    const PATH: &str = "/org/freedesktop/Notifications";
    static PROXY: OnceCell<Proxy<'static>> = OnceCell::const_new();
    static PENDING: Mutex<VecDeque<(u32, String)>> = Mutex::const_new(VecDeque::new());

    fn take_click(pending: &mut VecDeque<(u32, String)>, signal: &Message) -> Option<String> {
        let (id, clicked) = match signal.header().member()?.as_str() {
            "ActionInvoked" => {
                let (id, action) = signal.body().deserialize::<(u32, String)>().ok()?;
                (id, action == "default")
            }
            "NotificationClosed" => (signal.body().deserialize::<(u32, u32)>().ok()?.0, false),
            _ => return None,
        };
        let index = pending.iter().position(|(key, _)| *key == id)?;
        let (_, target) = pending.remove(index)?;
        clicked.then_some(target)
    }

    async fn connect(click: impl Fn(String) + Send + 'static) -> zbus::Result<Proxy<'static>> {
        let proxy = Proxy::new_owned(Connection::session().await?, SERVICE, PATH, SERVICE).await?;
        let mut signals = proxy.receive_all_signals().await?;
        tauri::async_runtime::spawn(async move {
            while let Some(signal) = signals.next().await {
                let clicked = take_click(&mut *PENDING.lock().await, &signal);
                if let Some(target) = clicked {
                    click(target);
                }
            }
        });
        Ok(proxy)
    }

    pub async fn send(
        app: AppHandle,
        title: String,
        body: String,
        target: String,
    ) -> Result<(), String> {
        let proxy = PROXY
            .get_or_try_init(|| connect(move |target| activated(&app, target)))
            .await
            .map_err(|e| e.to_string())?;
        notify(proxy, title, body, target)
            .await
            .map_err(|e| e.to_string())
    }

    async fn notify(
        proxy: &Proxy<'_>,
        title: String,
        body: String,
        target: String,
    ) -> zbus::Result<()> {
        // Escape user content for servers supporting freedesktop body markup.
        let body = body
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;");
        let args = (
            "Leaf Agent",
            0u32,
            "",
            title,
            body,
            vec!["default", "打开"],
            HashMap::<&str, Value>::new(),
            -1i32,
        );
        // Serialize registration with signals, including clicks queued before Notify returns.
        let mut pending = PENDING.lock().await;
        let id: u32 = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            proxy.call("Notify", &args),
        )
        .await
        .map_err(|_| zbus::Error::Failure("notification service timeout".into()))??;
        pending.retain(|(old, _)| *old != id);
        // Bound memory even on servers that never emit NotificationClosed.
        if pending.len() == 128 {
            pending.pop_front();
        }
        pending.push_back((id, target));
        Ok(())
    }

    #[test]
    fn only_matching_default_action_activates_once() {
        let mut pending = VecDeque::from([(1, "I105".to_string()), (2, "main".into())]);
        let click = |id: u32| {
            Message::signal(PATH, SERVICE, "ActionInvoked")
                .unwrap()
                .build(&(id, "default"))
                .unwrap()
        };
        let closed = Message::signal(PATH, SERVICE, "NotificationClosed")
            .unwrap()
            .build(&(2u32, 1u32))
            .unwrap();
        assert_eq!(take_click(&mut pending, &click(3)), None);
        assert_eq!(take_click(&mut pending, &closed), None);
        assert_eq!(take_click(&mut pending, &click(2)), None);
        assert_eq!(take_click(&mut pending, &click(1)), Some("I105".into()));
        assert_eq!(take_click(&mut pending, &click(1)), None);
    }
}

#[cfg(windows)]
pub async fn send(
    app: AppHandle,
    title: String,
    body: String,
    target: String,
) -> Result<(), String> {
    use tauri_winrt_notification::Toast;
    Toast::new(&app.config().identifier)
        .title(&title)
        .text1(&body)
        .on_activated(move |_| {
            activated(&app, target.clone());
            Ok(())
        })
        .show()
        .map_err(|err| err.to_string())
}

#[cfg(target_os = "macos")]
pub use macos::{install, send};

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use block2::{DynBlock, RcBlock};
    use objc2::{
        define_class, msg_send,
        rc::Retained,
        runtime::{Bool, ProtocolObject},
        AnyThread, DefinedClass,
    };
    use objc2_foundation::{NSBundle, NSError, NSObject, NSObjectProtocol, NSString};
    use objc2_user_notifications::{
        UNAuthorizationOptions, UNMutableNotificationContent, UNNotification,
        UNNotificationDefaultActionIdentifier, UNNotificationPresentationOptions as Presentation,
        UNNotificationRequest, UNNotificationResponse, UNUserNotificationCenter as Center,
        UNUserNotificationCenterDelegate,
    };
    use std::cell::OnceCell;
    use std::sync::atomic::{AtomicU64, Ordering};
    use tokio::sync::mpsc;

    static AUTHORIZATION: tokio::sync::OnceCell<Result<(), String>> =
        tokio::sync::OnceCell::const_new();
    static NOTIFICATION_SEQ: AtomicU64 = AtomicU64::new(1);

    fn target_from_identifier(identifier: &str) -> String {
        identifier
            .split_once("::leaf-")
            .map(|(target, _)| target)
            .unwrap_or(identifier)
            .to_string()
    }

    define_class!(
        // NSObject has no subclass requirements. The immutable handle is thread-safe.
        #[unsafe(super = NSObject)]
        #[ivars = AppHandle]
        struct LeafNotificationDelegate;

        unsafe impl NSObjectProtocol for LeafNotificationDelegate {}
        unsafe impl UNUserNotificationCenterDelegate for LeafNotificationDelegate {
            #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
            fn present(
                &self,
                _: &Center,
                _: &UNNotification,
                done: &DynBlock<dyn Fn(Presentation)>,
            ) {
                done.call((Presentation::Banner | Presentation::List,));
            }

            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn respond(
                &self,
                _: &Center,
                response: &UNNotificationResponse,
                done: &DynBlock<dyn Fn()>,
            ) {
                // The default action constant is exported by UserNotifications.
                if *response.actionIdentifier() == *unsafe { UNNotificationDefaultActionIdentifier }
                {
                    let id = response.notification().request().identifier().to_string();
                    activated(self.ivars(), target_from_identifier(&id));
                }
                done.call(());
            }
        }
    );

    pub fn install(app: &AppHandle) {
        // The delegate property is weak. Retain it on the setup thread for the app lifetime.
        thread_local! { static DELEGATE: OnceCell<Retained<LeafNotificationDelegate>> = const { OnceCell::new() }; }
        if NSBundle::mainBundle().bundleIdentifier().is_none() {
            return; // A bare cargo binary has no notification center.
        }
        DELEGATE.with(|slot| {
            let delegate = slot.get_or_init(|| {
                let this = LeafNotificationDelegate::alloc().set_ivars(app.clone());
                unsafe { msg_send![super(this), init] }
            });
            Center::currentNotificationCenter()
                .setDelegate(Some(ProtocolObject::from_ref(&**delegate)));
        });
    }

    pub async fn send(
        _: AppHandle,
        title: String,
        body: String,
        target: String,
    ) -> Result<(), String> {
        if NSBundle::mainBundle().bundleIdentifier().is_none() {
            return Err("Leaf Agent must run as an app bundle".into());
        }
        let authorized = AUTHORIZATION
            .get_or_init(|| async {
                let (tx, mut rx) = mpsc::channel(1);
                {
                    let auth = RcBlock::new(move |granted: Bool, _: *mut NSError| {
                        let _ = tx.try_send(if granted.as_bool() {
                            Ok(())
                        } else {
                            Err("notification permission denied".into())
                        });
                    });
                    Center::currentNotificationCenter()
                        .requestAuthorizationWithOptions_completionHandler(
                            UNAuthorizationOptions::Alert
                                | UNAuthorizationOptions::Badge
                                | UNAuthorizationOptions::Sound,
                            &auth,
                        );
                }
                rx.recv()
                    .await
                    .unwrap_or_else(|| Err("notification center unavailable".into()))
            })
            .await
            .clone();
        authorized?;

        let (tx, mut rx) = mpsc::channel(1);
        {
            let content = UNMutableNotificationContent::new();
            content.setTitle(&NSString::from_str(&title));
            content.setBody(&NSString::from_str(&body));
            let identifier = NSString::from_str(&format!(
                "{target}::leaf-{}",
                NOTIFICATION_SEQ.fetch_add(1, Ordering::Relaxed)
            ));
            let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
                &identifier,
                &content,
                None,
            );
            let sent = RcBlock::new(move |error: *mut NSError| {
                let _ = tx.try_send(if error.is_null() {
                    Ok(())
                } else {
                    Err("notification failed".into())
                });
            });
            Center::currentNotificationCenter()
                .addNotificationRequest_withCompletionHandler(&request, Some(&sent));
        }
        rx.recv().await.ok_or("notification center unavailable")?
    }
}
