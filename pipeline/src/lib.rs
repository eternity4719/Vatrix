//! Everything between a video file and the core crate's frame transforms:
//! ffmpeg processes for probing, decoding and encoding, the QR intro, and the
//! small previews. Shared by the desktop app and the command line, with no UI
//! dependency, so the command line builds on any platform ffmpeg runs on.

pub mod ffmpeg;
pub mod intro;
pub mod preview;
pub mod settings;
pub mod strong;
