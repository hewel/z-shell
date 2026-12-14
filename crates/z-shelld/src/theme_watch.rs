//! Keep watches on directories rather than files so atomic editor saves survive.
use rustix::fs::inotify::{self, CreateFlags, ReadFlags, WatchFlags};
use rustix::io::Errno;
use std::collections::BTreeSet;
use std::convert::Infallible;
use std::io;
use std::mem::MaybeUninit;
use std::os::fd::OwnedFd;
use std::path::PathBuf;
use tokio::io::unix::AsyncFd;
use tokio::time::{Duration, Instant};
use z_shell_config::{ThemeDirSource, ThemeSearchDir};
use z_shell_theme::ThemeEngine;

const WATCH_DEBOUNCE: Duration = Duration::from_millis(60);
const WATCH_MAX_WAIT: Duration = Duration::from_millis(250);

pub(super) async fn run(
    engine: ThemeEngine,
    roots: &[ThemeSearchDir],
    wallpaper: Option<PathBuf>,
) -> Infallible {
    if let Err(error) = engine.initialize(wallpaper).await {
        tracing::warn!(%error, "initial theme generation failed");
    }
    if let Err(error) = watch(&engine, roots).await {
        tracing::warn!(%error, "theme hot reload unavailable");
    }
    std::future::pending().await
}

fn sync(
    fd: &OwnedFd,
    roots: &[ThemeSearchDir],
    active: &BTreeSet<PathBuf>,
    previous: &mut BTreeSet<i32>,
) {
    let flags = WatchFlags::CREATE
        | WatchFlags::DELETE
        | WatchFlags::CLOSE_WRITE
        | WatchFlags::MOVED_FROM
        | WatchFlags::MOVED_TO
        | WatchFlags::DELETE_SELF
        | WatchFlags::MOVE_SELF
        | WatchFlags::ATTRIB
        | WatchFlags::ONLYDIR;
    let mut next = BTreeSet::new();
    let search = roots.iter().filter_map(|root| match root.source {
        ThemeDirSource::User => root.path.ancestors().find(|dir| dir.is_dir()),
        ThemeDirSource::System => root.path.is_dir().then_some(root.path.as_path()),
    });
    for path in search.chain(active.iter().map(PathBuf::as_path)) {
        match inotify::add_watch(fd, path, flags) {
            Ok(wd) => {
                next.insert(wd);
            }
            Err(Errno::NOENT) => (),
            Err(error) => {
                tracing::warn!(%error, path = %path.display(), "cannot watch theme directory")
            }
        }
    }
    for wd in previous.difference(&next) {
        let _ = inotify::remove_watch(fd, *wd);
    }
    *previous = next;
}

async fn watch(engine: &ThemeEngine, roots: &[ThemeSearchDir]) -> io::Result<()> {
    if roots.is_empty() {
        return Ok(());
    }
    let fd = inotify::init(CreateFlags::CLOEXEC | CreateFlags::NONBLOCK)?;
    // SAFETY: AsyncFd owns this stable descriptor until deregistration.
    let fd = unsafe { AsyncFd::register(fd) }?;
    let mut targets = engine.active_theme_watch_targets();
    let mut watches = BTreeSet::new();
    sync(
        fd.get_ref(),
        roots,
        &targets.borrow_and_update(),
        &mut watches,
    );
    let mut first = None;
    let mut deadline = None;
    let mut buf = [MaybeUninit::uninit(); 8192];
    loop {
        let timer = async {
            match deadline {
                Some(at) => tokio::time::sleep_until(at).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            biased;
            () = timer => {
                deadline = None;
                first = None;
                sync(fd.get_ref(), roots, &targets.borrow(), &mut watches);
                if let Err(error) = engine.rescan_and_reload().await {
                    tracing::warn!(%error, "theme reload failed");
                }
                continue;
            }
            change = targets.changed() => {
                if change.is_err() { return Ok(()); }
                sync(fd.get_ref(), roots, &targets.borrow_and_update(), &mut watches);
                continue;
            }
            ready = fd.readable() => {
                let mut ready = ready?;
                let mut reader = inotify::Reader::new(fd.get_ref(), &mut buf);
                let mut changed = false;
                loop {
                    match reader.next() {
                        Ok(event) => changed |= !event.events().contains(ReadFlags::IGNORED),
                        Err(Errno::INTR) => continue,
                        Err(Errno::AGAIN) => { ready.clear_ready(); break; }
                        Err(error) => return Err(error.into()),
                    }
                }
                if !changed { continue; }
            }
        }
        let now = Instant::now();
        let start = *first.get_or_insert(now);
        deadline = Some((now + WATCH_DEBOUNCE).min(start + WATCH_MAX_WAIT));
    }
}
