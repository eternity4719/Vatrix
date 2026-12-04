use vatrix_core::{HEADER_VERSION, HeaderError, IntroHeader, StrongHeader};

fn sample() -> IntroHeader {
    IntroHeader {
        width: 2560,
        height: 1370,
        tile: 40,
        margin: 0,
        invert: true,
        audio_ms: 0,
        audio_mirror: false,
        seed: None,
    }
}

#[test]
fn known_answer_vectors_pin_the_layout() {
    // Any other implementation (e.g. the browser side) must reproduce these.
    assert_eq!(HEADER_VERSION, 1);
    assert_eq!(sample().encode().unwrap(), "0125601370040001000017");
    let with_seed = IntroHeader {
        seed: Some(0x610b_af8d_1d7f_b3cb), // seed_from_text("vatrix")
        ..sample()
    };
    assert_eq!(
        with_seed.encode().unwrap(),
        "012560137004000100000699287586704298490778"
    );
    let with_audio = IntroHeader {
        audio_ms: 250,
        ..sample()
    };
    assert_eq!(with_audio.encode().unwrap(), "0125601370040001025073");
    assert_eq!(
        IntroHeader {
            seed: with_seed.seed,
            ..with_audio
        }
        .encode()
        .unwrap(),
        "012560137004000102500699287586704298490792"
    );
    // Mirror only: flags 2 with no block length.
    let mirror_only = IntroHeader {
        invert: false,
        audio_mirror: true,
        ..sample()
    };
    assert_eq!(mirror_only.encode().unwrap(), "0125601370040002000026");
    assert_eq!(
        IntroHeader::parse("0125601370040002000026").unwrap(),
        mirror_only
    );
    let mirrored = IntroHeader {
        audio_mirror: true,
        ..with_audio
    };
    assert_eq!(mirrored.encode().unwrap(), "0125601370040003025091");
    assert_eq!(
        IntroHeader {
            seed: with_seed.seed,
            ..mirrored
        }
        .encode()
        .unwrap(),
        "012560137004000302500699287586704298490748"
    );
    let portrait = IntroHeader {
        width: 720,
        height: 1280,
        tile: 16,
        margin: 4,
        invert: false,
        audio_ms: 0,
        audio_mirror: false,
        seed: None,
    };
    assert_eq!(portrait.encode().unwrap(), "0107201280016040000016");
    assert_eq!(
        IntroHeader {
            audio_ms: 250,
            audio_mirror: true,
            ..portrait
        }
        .encode()
        .unwrap(),
        "0107201280016042025090"
    );
}

#[test]
fn parse_inverts_encode() {
    for header in [
        sample(),
        IntroHeader {
            seed: Some(u64::MAX),
            ..sample()
        },
        IntroHeader {
            seed: Some(0),
            invert: false,
            ..sample()
        },
        IntroHeader {
            width: 1,
            height: 9999,
            tile: 998,
            margin: 98,
            invert: true,
            audio_ms: 9999,
            audio_mirror: true,
            seed: Some(1),
        },
        IntroHeader {
            audio_ms: 250,
            ..sample()
        },
        IntroHeader {
            audio_ms: 50,
            audio_mirror: true,
            invert: false,
            ..sample()
        },
    ] {
        let digits = header.encode().unwrap();
        assert!(digits.len() == 22 || digits.len() == 42);
        assert_eq!(IntroHeader::parse(&digits).unwrap(), header);
    }
}

#[test]
fn rejects_malformed_strings() {
    assert_eq!(
        IntroHeader::parse("012560137004000100001").unwrap_err(),
        HeaderError::Length(21)
    );
    assert_eq!(
        IntroHeader::parse("012560137004000100001x").unwrap_err(),
        HeaderError::NotDigits
    );
    assert_eq!(
        IntroHeader::parse("0125601370040001000018").unwrap_err(),
        HeaderError::Checksum
    );
    // Version 02 with a valid checksum for its payload must still be refused.
    assert_eq!(
        IntroHeader::parse("0225601370040001000009").unwrap_err(),
        HeaderError::Version(2)
    );
    // Flags 4 (reserved bit) — checksum recomputed for the altered payload.
    assert_eq!(
        IntroHeader::parse("0125601370040004025003").unwrap_err(),
        HeaderError::Field("flags")
    );
    // Seed larger than u64::MAX.
    assert_eq!(
        IntroHeader::parse("012560137004000100001844674407370955161641").unwrap_err(),
        HeaderError::Field("seed")
    );
}

#[test]
fn legacy_headers_without_audio_remain_readable() {
    assert_eq!(IntroHeader::parse("012560137004000145").unwrap(), sample());
    let with_seed = IntroHeader {
        seed: Some(0x610b_af8d_1d7f_b3cb),
        ..sample()
    };
    assert_eq!(
        IntroHeader::parse("01256013700400010699287586704298490785").unwrap(),
        with_seed
    );
    let portrait = IntroHeader {
        width: 720,
        height: 1280,
        tile: 16,
        margin: 4,
        invert: false,
        audio_ms: 0,
        audio_mirror: false,
        seed: None,
    };
    assert_eq!(IntroHeader::parse("010720128001604088").unwrap(), portrait);
    assert_eq!(
        IntroHeader::parse("012560137004000145")
            .unwrap()
            .encode()
            .unwrap(),
        "0125601370040001000017"
    );
}

#[test]
fn legacy_headers_still_require_checksum_version_flags_and_seed_bounds() {
    for (text, expected) in [
        ("012560137004000146", HeaderError::Checksum),
        ("022560137004000148", HeaderError::Version(2)),
        ("012560137004000246", HeaderError::Field("flags")),
        (
            "01256013700400011844674407370955161648",
            HeaderError::Field("seed"),
        ),
    ] {
        assert_eq!(IntroHeader::parse(text).unwrap_err(), expected);
    }
}

#[test]
fn rejects_out_of_range_fields_before_encoding() {
    for (header, name) in [
        (
            IntroHeader {
                width: 0,
                ..sample()
            },
            "width",
        ),
        (
            IntroHeader {
                height: 10000,
                ..sample()
            },
            "height",
        ),
        (
            IntroHeader {
                tile: 41,
                ..sample()
            },
            "tile",
        ),
        (
            IntroHeader {
                tile: 0,
                ..sample()
            },
            "tile",
        ),
        (
            IntroHeader {
                margin: 3,
                ..sample()
            },
            "margin",
        ),
        (
            IntroHeader {
                margin: 100,
                ..sample()
            },
            "margin",
        ),
    ] {
        assert_eq!(header.encode().unwrap_err(), HeaderError::Field(name));
    }
}

fn strong_sample() -> StrongHeader {
    StrongHeader {
        audio_in_stream: true,
        audio_mirror: false,
        fps: 30,
        codec: [0x64, 0x00, 0x28],
        salt: std::array::from_fn(|i| (i * 17 + 1) as u8),
        seed: Some("21357446952956128449095573859592399059".into()),
    }
}

/// The same string viewer/vatrix.test.mjs expects from encodeStrongHeader.
const STRONG_SAMPLE: &str =
    "021301000000400010180350520690861031201371541711882052222390002135744695295612844909557385959239905953";

#[test]
fn strong_header_round_trips_with_and_without_a_seed() {
    let header = strong_sample();
    let digits = header.encode().unwrap();
    assert_eq!(digits.len(), 64 + 38);
    assert_eq!(digits, STRONG_SAMPLE);
    assert_eq!(StrongHeader::parse(&digits).unwrap(), header);
    assert_eq!(header.codec_string(), "avc1.640028");

    let without = StrongHeader { seed: None, ..strong_sample() };
    let digits = without.encode().unwrap();
    assert_eq!(digits.len(), 64);
    assert_eq!(StrongHeader::parse(&digits).unwrap(), without);
    // A seed's leading zeros are part of its text, and of the key.
    let zeros = StrongHeader { seed: Some("007".into()), ..strong_sample() };
    assert_eq!(StrongHeader::parse(&zeros.encode().unwrap()).unwrap().seed.as_deref(), Some("007"));
}

#[test]
fn strong_header_rejects_damage_and_impossible_fields() {
    let mut digits = strong_sample().encode().unwrap().into_bytes();
    digits[20] = if digits[20] == b'9' { b'8' } else { digits[20] + 1 };
    assert_eq!(StrongHeader::parse(std::str::from_utf8(&digits).unwrap()).unwrap_err(), HeaderError::Checksum);
    assert_eq!(StrongHeader { audio_mirror: true, ..strong_sample() }.encode().unwrap_err(), HeaderError::Field("flags"));
    assert_eq!(StrongHeader { seed: Some("12a".into()), ..strong_sample() }.encode().unwrap_err(), HeaderError::Field("seed"));
    assert_eq!(StrongHeader { fps: 0, ..strong_sample() }.encode().unwrap_err(), HeaderError::Field("fps"));
    // A version-1 header is not a strong one, and the other way round.
    assert!(matches!(StrongHeader::parse(&sample().encode().unwrap()), Err(HeaderError::Length(_))));
    assert!(IntroHeader::parse(&strong_sample().encode().unwrap()).is_err());
}
