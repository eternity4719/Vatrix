use std::fmt;

/// Layout version this crate encodes and accepts.
pub const HEADER_VERSION: u8 = 1;

/// The plan parameters carried by the QR code in a scrambled video's intro.
///
/// The header is a string of decimal digits so the QR code can use numeric
/// mode (3⅓ bits per digit), which keeps the symbol at version 2–3 and its
/// modules large enough to survive platform transcodes. Version 1 layout,
/// every field zero-padded to a fixed width:
///
/// | offset | digits | field                                             |
/// |--------|--------|---------------------------------------------------|
/// | 0      | 2      | version, `01`                                     |
/// | 2      | 4      | source width, 1–9999                              |
/// | 6      | 4      | source height, 1–9999                             |
/// | 10     | 3      | tile, even, 2–998                                 |
/// | 13     | 2      | margin, even, 0–98                                |
/// | 15     | 1      | flags: bit 0 = invert, bit 1 = audio mirror       |
/// | 16     | 4      | audio block length in ms, 0 = audio untouched     |
/// | 20     | 20     | seed as a decimal `u64` (optional)                |
/// | end    | 2      | checksum: all preceding digits as an integer mod 97 |
///
/// Total length is 22 without a seed and 42 with one; the length alone says
/// which. The seed is the value produced by [`crate::seed_from_text`], never
/// the text the user typed. Padding is not transmitted: both ends derive it
/// from the source size and tile. Historical version-1 codes were 18/38 digits
/// without the audio field; readers accept those as audio_ms=0. Encoding always
/// uses the current 22/42-digit layout. Future layout changes must bump the version.
/// The audio mirror bit with a zero block length means mirror only, the track
/// shifted [`crate::MIRROR_STREAM_LATENCY`] samples early for real-time
/// restoring; with a block length it is the older mirror-after-reversal track.
/// Readers from before the bit existed reject it as a bad flags field.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IntroHeader {
    pub width: usize,
    pub height: usize,
    pub tile: usize,
    pub margin: usize,
    pub invert: bool,
    /// Block length of the audio time reversal, see [`crate::reverse_blocks`];
    /// 0 when the audio was left alone.
    pub audio_ms: u32,
    /// The audio was spectrum-mirrored, see [`crate::SpectrumMirror`]: on its
    /// own when `audio_ms` is 0, otherwise after the block reversal.
    pub audio_mirror: bool,
    pub seed: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HeaderError {
    /// Neither a current (22/42) nor historical (18/38) version-1 length.
    Length(usize),
    NotDigits,
    /// A version this crate does not understand.
    Version(u8),
    Checksum,
    /// A field outside its allowed range, named.
    Field(&'static str),
}

impl fmt::Display for HeaderError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Length(actual) => {
                write!(f, "header must be 18, 22, 38 or 42 digits, got {actual}")
            }
            Self::NotDigits => write!(f, "header must contain only decimal digits"),
            Self::Version(version) => write!(f, "unknown header version {version}"),
            Self::Checksum => write!(f, "header checksum mismatch"),
            Self::Field(name) => write!(f, "header field {name} is out of range"),
        }
    }
}

impl std::error::Error for HeaderError {}

const WITHOUT_SEED: usize = 22;
const WITH_SEED: usize = 42;

impl IntroHeader {
    /// The digit string for this header, or the field that cannot be represented.
    pub fn encode(&self) -> Result<String, HeaderError> {
        self.validate()?;
        let mut digits = format!(
            "{HEADER_VERSION:02}{:04}{:04}{:03}{:02}{}{:04}",
            self.width,
            self.height,
            self.tile,
            self.margin,
            u8::from(self.invert) | u8::from(self.audio_mirror) << 1,
            self.audio_ms
        );
        if let Some(seed) = self.seed {
            digits.push_str(&format!("{seed:020}"));
        }
        digits.push_str(&format!("{:02}", checksum(&digits)));
        Ok(digits)
    }

    pub fn parse(text: &str) -> Result<Self, HeaderError> {
        if !text.bytes().all(|b| b.is_ascii_digit()) {
            return Err(HeaderError::NotDigits);
        }
        let legacy = text.len() == 18 || text.len() == 38;
        if !legacy && text.len() != WITHOUT_SEED && text.len() != WITH_SEED {
            return Err(HeaderError::Length(text.len()));
        }
        let (payload, check) = text.split_at(text.len() - 2);
        let version = field::<u8>(&text[0..2], "version")?;
        if version != HEADER_VERSION {
            return Err(HeaderError::Version(version));
        }
        if check != format!("{:02}", checksum(payload)) {
            return Err(HeaderError::Checksum);
        }
        let flags = field::<u8>(&text[15..16], "flags")?;
        // Historical layouts predate the audio mirror bit.
        if flags > 3 || (legacy && flags > 1) {
            return Err(HeaderError::Field("flags"));
        }
        let seed = if text.len() == 38 || text.len() == WITH_SEED {
            let offset = if legacy { 16 } else { 20 };
            Some(field::<u64>(&text[offset..offset + 20], "seed")?)
        } else {
            None
        };
        let header = Self {
            width: field(&text[2..6], "width")?,
            height: field(&text[6..10], "height")?,
            tile: field(&text[10..13], "tile")?,
            margin: field(&text[13..15], "margin")?,
            invert: flags & 1 == 1,
            audio_ms: if legacy {
                0
            } else {
                field(&text[16..20], "audio")?
            },
            audio_mirror: flags & 2 == 2,
            seed,
        };
        header.validate()?;
        Ok(header)
    }

    fn validate(&self) -> Result<(), HeaderError> {
        if !(1..=9999).contains(&self.width) {
            return Err(HeaderError::Field("width"));
        }
        if !(1..=9999).contains(&self.height) {
            return Err(HeaderError::Field("height"));
        }
        if !(2..=998).contains(&self.tile) || self.tile % 2 != 0 {
            return Err(HeaderError::Field("tile"));
        }
        if self.margin > 98 || self.margin % 2 != 0 {
            return Err(HeaderError::Field("margin"));
        }
        if self.audio_ms > 9999 {
            return Err(HeaderError::Field("audio"));
        }
        Ok(())
    }
}

fn field<T: std::str::FromStr>(digits: &str, name: &'static str) -> Result<T, HeaderError> {
    digits.parse().map_err(|_| HeaderError::Field(name))
}

/// The digit string read as one integer, modulo 97, computed digit by digit
/// so no big-integer support is needed on either end.
fn checksum(digits: &str) -> u8 {
    digits
        .bytes()
        .fold(0u32, |r, b| (r * 10 + u32::from(b - b'0')) % 97) as u8
}

/// Layout version of a high-strength intro.
pub const STRONG_HEADER_VERSION: u8 = 2;
/// Salt bytes in a high-strength header.
pub const STRONG_SALT_BYTES: usize = 16;
const STRONG_WITHOUT_SEED: usize = 64;
const STRONG_SEED_DIGITS: std::ops::RangeInclusive<usize> = 1..=40;

/// The intro header of a high-strength upload: what a player needs besides
/// the seed to decrypt the picture (and the sound, when it travels with it).
/// Version 2 layout, every field zero-padded to a fixed width:
///
/// | offset | digits | field                                                       |
/// |--------|--------|-------------------------------------------------------------|
/// | 0      | 2      | version, `02`                                               |
/// | 2      | 1      | flags: bit 0 = sound in the encrypted stream, bit 1 = the   |
/// |        |        | upload's own track spectrum-mirrored (never both)           |
/// | 3      | 2      | frame rate of carrier and hidden video, 1–99                |
/// | 5      | 9      | H.264 profile, constraint flags and level, 3 digits each    |
/// | 14     | 48     | salt, 16 bytes of 3 digits each                             |
/// | 62     | 1–40   | seed, the decimal text exactly as chosen (optional)         |
/// | end    | 2      | checksum: all preceding digits as an integer mod 97         |
///
/// 64 digits without a seed. The seed only travels here when it is all
/// digits; the key is derived from its text, so `007` and `7` differ. The
/// carrier starts after the one-second intro.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StrongHeader {
    pub audio_in_stream: bool,
    pub audio_mirror: bool,
    pub fps: u8,
    /// `avc1.PPCCLL` as three bytes.
    pub codec: [u8; 3],
    pub salt: [u8; STRONG_SALT_BYTES],
    pub seed: Option<String>,
}

impl StrongHeader {
    pub fn encode(&self) -> Result<String, HeaderError> {
        self.validate()?;
        let flags = u8::from(self.audio_in_stream) | u8::from(self.audio_mirror) << 1;
        let mut digits = format!("{STRONG_HEADER_VERSION:02}{flags}{:02}", self.fps);
        for byte in self.codec.iter().chain(&self.salt) {
            digits.push_str(&format!("{byte:03}"));
        }
        if let Some(seed) = &self.seed {
            digits.push_str(seed);
        }
        digits.push_str(&format!("{:02}", checksum(&digits)));
        Ok(digits)
    }

    pub fn parse(text: &str) -> Result<Self, HeaderError> {
        if !text.bytes().all(|b| b.is_ascii_digit()) {
            return Err(HeaderError::NotDigits);
        }
        if text.len() < STRONG_WITHOUT_SEED || text.len() > STRONG_WITHOUT_SEED + STRONG_SEED_DIGITS.end() {
            return Err(HeaderError::Length(text.len()));
        }
        let version = field::<u8>(&text[0..2], "version")?;
        if version != STRONG_HEADER_VERSION {
            return Err(HeaderError::Version(version));
        }
        let (payload, check) = text.split_at(text.len() - 2);
        if check != format!("{:02}", checksum(payload)) {
            return Err(HeaderError::Checksum);
        }
        let flags = field::<u8>(&text[2..3], "flags")?;
        let byte = |at: usize, name: &'static str| -> Result<u8, HeaderError> { field::<u8>(&text[at..at + 3], name) };
        let mut codec = [0u8; 3];
        for (i, slot) in codec.iter_mut().enumerate() {
            *slot = byte(5 + 3 * i, "codec")?;
        }
        let mut salt = [0u8; STRONG_SALT_BYTES];
        for (i, slot) in salt.iter_mut().enumerate() {
            *slot = byte(14 + 3 * i, "salt")?;
        }
        let seed = (text.len() > STRONG_WITHOUT_SEED).then(|| payload[62..].to_string());
        let header = Self {
            audio_in_stream: flags & 1 == 1,
            audio_mirror: flags & 2 == 2,
            fps: field(&text[3..5], "fps")?,
            codec,
            salt,
            seed,
        };
        if flags > 3 {
            return Err(HeaderError::Field("flags"));
        }
        header.validate()?;
        Ok(header)
    }

    /// `avc1.PPCCLL`.
    pub fn codec_string(&self) -> String {
        format!("avc1.{:02x}{:02x}{:02x}", self.codec[0], self.codec[1], self.codec[2])
    }

    fn validate(&self) -> Result<(), HeaderError> {
        if self.audio_in_stream && self.audio_mirror {
            return Err(HeaderError::Field("flags"));
        }
        if !(1..=99).contains(&self.fps) {
            return Err(HeaderError::Field("fps"));
        }
        if let Some(seed) = &self.seed {
            if !STRONG_SEED_DIGITS.contains(&seed.len()) || !seed.bytes().all(|b| b.is_ascii_digit()) {
                return Err(HeaderError::Field("seed"));
            }
        }
        Ok(())
    }
}
