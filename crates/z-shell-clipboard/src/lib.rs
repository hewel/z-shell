//! Encrypted native Wayland clipboard history, semantic classification, media tokens, and bus integration.

mod classify;
mod color;
mod crypto;
mod history;
mod media;
mod open;
mod payload;
mod privacy;
mod service;
mod transport;

pub use classify::{
    CharacterInfo, ClipboardTag, CodeInfo, ContentType, DerivedMetadata, FileOperation, FilesInfo,
    ImageInfo, LinkInfo, ParsedFileList, TextInfo, classify_payload, decode_local_file_uri,
    parse_file_list, parse_http_link,
};
pub use color::{ColorInfo, parse_color};
pub use crypto::{
    KeyError, KeyProvider, MAX_SNAPSHOT_METADATA_BYTES, MockKeyProvider, SecretServiceKeyProvider,
};
pub use history::{
    Blob, Entry, History, HistoryError, MAX_HISTORY_BYTES, MAX_HISTORY_ENTRIES,
    MAX_SOURCE_APP_ID_BYTES, MAX_TITLE_BYTES, PersistenceMode, UpdateTextError, now_unix_ms,
};
pub use media::{
    ImageDerivative, ImageDerivatives, MAX_MEDIA_IMAGE_BYTES, build_image_derivatives,
};
pub use payload::{
    ImageDimensions, MAX_IMAGE_BYTES, MAX_TEXT_BYTES, PASSWORD_MANAGER_HINT, Payload, PayloadError,
    PayloadKind, candidate_mimes, choose_mime, offer_is_sensitive,
};
pub use privacy::{EXCLUDED_APP_GRACE, PrivacyGate, SelectionDecision, SelectionStart};
pub use service::{
    ClipboardEntryDetail, ClipboardEntrySummary, ClipboardService, ClipboardSnapshot,
    FileEntryStat, FilesDetailInfo, LockedState, MAX_BLOB_RESPONSE_BYTES, TransportStatus,
};
pub use transport::{CapturedSelection, Event as TransportEvent, Transport, TransportError};
