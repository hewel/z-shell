use z_shell_session::screensaver::{ScreenSaverError, ScreenSaverRegistry};

#[tokio::test]
async fn screensaver_cookies_are_connection_scoped_broadcast_and_cleaned_on_disconnect() {
    let registry = ScreenSaverRegistry::new();
    let mut rx = registry.subscribe();
    registry.open();
    let first = registry
        .inhibit(":1.10", "video-player", "playing a movie")
        .expect("first cookie");
    rx.changed().await.expect("first inhibit notification");
    assert_eq!(rx.borrow_and_update().len(), 1);

    let second = registry
        .inhibit(":1.11", "presentation", "presenting")
        .expect("second cookie");
    rx.changed().await.expect("second inhibit notification");
    assert_ne!(first, second);
    assert_eq!(rx.borrow_and_update().len(), 2);

    assert_eq!(
        registry.uninhibit(":1.10", second),
        Err(ScreenSaverError::AccessDenied)
    );
    assert_eq!(registry.active_count(), 2);

    registry.disconnect(":1.10");
    rx.changed().await.expect("disconnect notification");
    let remaining = rx.borrow_and_update().clone();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].reason, "presentation: presenting");

    registry.uninhibit(":1.11", second).expect("owner release");
    rx.changed().await.expect("uninhibit notification");
    assert!(rx.borrow_and_update().is_empty());
}

#[test]
fn screensaver_shutdown_clears_cookies_and_stops_accepting_new_ones() {
    let registry = ScreenSaverRegistry::new();
    registry.open();
    registry
        .inhibit(":1.10", "video-player", "playing")
        .expect("cookie");
    registry.shutdown();
    assert_eq!(registry.active_count(), 0);
    assert_eq!(
        registry.inhibit(":1.12", "other", "late"),
        Err(ScreenSaverError::Unavailable)
    );
    assert_eq!(
        registry.uninhibit(":1.12", 999),
        Err(ScreenSaverError::UnknownCookie)
    );
}
