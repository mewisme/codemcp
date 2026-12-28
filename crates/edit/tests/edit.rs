//! Anchored edits: validation, line endings, Unicode offsets, overlaps and refusal with fresh anchors.
use codemcp_edit::{Edit, EditError, anchored_view, apply, line_hash, revision, unified_diff};

fn a(n: usize, text: &str) -> String {
    format!("{n}#{}", line_hash(text))
}
fn replace(n: usize, line: &str, new: &[&str]) -> Edit {
    Edit::Replace {
        start: a(n, line),
        end: None,
        lines: new.iter().map(|s| (*s).to_owned()).collect(),
    }
}

#[test]
fn replaces_a_range_inserts_and_deletes_in_one_pass() {
    let text = "one\ntwo\nthree\nfour\n";
    let edits = [
        Edit::Replace {
            start: a(2, "two"),
            end: Some(a(3, "three")),
            lines: vec!["TWO-THREE".into()],
        },
        Edit::InsertBefore {
            at: a(1, "one"),
            lines: vec!["zero".into()],
        },
        Edit::InsertAfter {
            at: a(4, "four"),
            lines: vec!["five".into(), "six".into()],
        },
    ];
    let r = apply(text, &edits).unwrap();
    assert_eq!(r.new_text, "zero\none\nTWO-THREE\nfour\nfive\nsix\n");
    assert_eq!((r.lines_added, r.lines_removed), (4, 2));
    let del = apply(text, &[replace(2, "two", &[])]).unwrap();
    assert_eq!(del.new_text, "one\nthree\nfour\n");
    // the replacements applied by hand reproduce new_text (this is what the editor does)
    let mut out = text.to_owned();
    for rep in r.replacements.iter().rev() {
        out.replace_range(rep.start..rep.end, &rep.new_text); // ASCII: UTF-16 offsets equal byte offsets
    }
    assert_eq!(out, r.new_text);
}

/// The anchor a read gives for line `n` of `text`.
fn read_anchor(text: &str, n: usize) -> String {
    let view = anchored_view(text, n, n);
    view.split('|').next().unwrap().to_owned()
}

#[test]
fn an_anchor_tells_equal_lines_apart() {
    let text = "a\n}\n}\n";
    assert_eq!(read_anchor(text, 2), a(2, "}"));
    let second = Edit::Replace {
        start: read_anchor(text, 3),
        end: None,
        lines: vec!["Z".into()],
    };
    assert_eq!(
        apply(text, std::slice::from_ref(&second)).unwrap().new_text,
        "a\n}\nZ\n"
    );
    // A line inserted above moves the first copy to where the second one was.
    let moved = "new\na\n}\n}\n";
    match apply(moved, &[second]).unwrap_err() {
        EditError::Mismatch {
            mismatches,
            context,
        } => {
            assert_eq!(mismatches[0].current, read_anchor(moved, 3));
            assert!(
                context.contains(&format!("{}|}}", read_anchor(moved, 4))),
                "{context}"
            );
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn a_stale_anchor_refuses_everything_and_returns_current_anchors() {
    let text = "alpha\nbeta\ngamma\n";
    let err = apply(
        text,
        &[replace(1, "alpha", &["A"]), replace(2, "OLD beta", &["B"])],
    )
    .unwrap_err();
    match err {
        EditError::Mismatch {
            mismatches,
            context,
        } => {
            assert_eq!(mismatches.len(), 1);
            assert_eq!(mismatches[0].current, a(2, "beta"));
            assert!(
                context.contains(&format!("{}|beta", a(2, "beta"))),
                "{context}"
            );
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn malformed_and_out_of_range_anchors_and_bad_requests_are_refused() {
    let text = "x\ny\n";
    for bad in [
        "", "1", "1#zz", "0#0000", "x#0000", "1#ABCD", "1#abc", "1#abcde",
    ] {
        let e = Edit::Replace {
            start: bad.into(),
            end: None,
            lines: vec![],
        };
        assert!(
            matches!(apply(text, &[e]), Err(EditError::BadAnchor { .. })),
            "{bad}"
        );
    }
    assert!(matches!(
        apply(text, &[replace(9, "y", &[])]),
        Err(EditError::OutOfRange { lines: 2, .. })
    ));
    assert!(matches!(apply(text, &[]), Err(EditError::Invalid(_))));
    let inverted = Edit::Replace {
        start: a(2, "y"),
        end: Some(a(1, "x")),
        lines: vec![],
    };
    assert!(matches!(
        apply(text, &[inverted]),
        Err(EditError::Invalid(_))
    ));
}

#[test]
fn overlapping_edits_are_refused_but_touching_ones_are_fine() {
    let text = "1\n2\n3\n4\n";
    let overlap = [
        Edit::Replace {
            start: a(1, "1"),
            end: Some(a(3, "3")),
            lines: vec!["x".into()],
        },
        replace(2, "2", &["y"]),
    ];
    assert_eq!(
        apply(text, &overlap).unwrap_err(),
        EditError::Overlap {
            first: 1,
            second: 2
        }
    );
    let inside = [
        Edit::Replace {
            start: a(1, "1"),
            end: Some(a(3, "3")),
            lines: vec!["x".into()],
        },
        Edit::InsertAfter {
            at: a(2, "2"),
            lines: vec!["y".into()],
        },
    ];
    assert!(matches!(
        apply(text, &inside),
        Err(EditError::Overlap { .. })
    ));
    let touching = [
        replace(1, "1", &["a"]),
        Edit::InsertAfter {
            at: a(1, "1"),
            lines: vec!["between".into()],
        },
        replace(2, "2", &["b"]),
        Edit::InsertBefore {
            at: a(3, "3"),
            lines: vec!["before3".into()],
        },
    ];
    assert_eq!(
        apply(text, &touching).unwrap().new_text,
        "a\nbetween\nb\nbefore3\n3\n4\n"
    );
}

#[test]
fn crlf_files_keep_crlf_and_a_missing_final_newline_stays_missing() {
    let crlf = "a\r\nb\r\nc\r\n";
    assert_eq!(
        apply(crlf, &[replace(2, "b", &["B1", "B2"])])
            .unwrap()
            .new_text,
        "a\r\nB1\r\nB2\r\nc\r\n"
    );
    let bare = "a\nb\nc";
    assert_eq!(
        apply(bare, &[replace(3, "c", &["C"])]).unwrap().new_text,
        "a\nb\nC"
    );
    assert_eq!(
        apply(
            bare,
            &[Edit::InsertAfter {
                at: a(3, "c"),
                lines: vec!["d".into()]
            }]
        )
        .unwrap()
        .new_text,
        "a\nb\nc\nd"
    );
    assert_eq!(
        apply(bare, &[replace(3, "c", &[])]).unwrap().new_text,
        "a\nb\n"
    );
}

#[test]
fn offsets_are_utf16_and_survive_astral_characters() {
    let text = "𝄞 clef\nsecond\n";
    let r = apply(text, &[replace(2, "second", &["2nd"])]).unwrap();
    // line 1 is "𝄞 clef\n": 2 + 1 + 4 + 1 = 8 UTF-16 units; "second\n" adds 7
    assert_eq!((r.replacements[0].start, r.replacements[0].end), (8, 15));
    assert_eq!(r.new_text, "𝄞 clef\n2nd\n");
}

#[test]
fn views_revisions_and_diffs_are_stable() {
    let text = "a\nb\n";
    assert_eq!(
        anchored_view(text, 1, 2),
        format!("{}|a\n{}|b\n", a(1, "a"), a(2, "b"))
    );
    assert_eq!(anchored_view(text, 2, 99), format!("{}|b\n", a(2, "b")));
    assert_ne!(
        line_hash("a"),
        line_hash("a "),
        "trailing whitespace is part of the line"
    );
    assert_eq!(
        revision("x"),
        "sha256:2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881"
    );
    let d = unified_diff("f.txt", "a\nb\n", "a\nB\n");
    assert!(
        d.starts_with("--- a/f.txt\n+++ b/f.txt\n") && d.contains("-b\n") && d.contains("+B\n"),
        "{d}"
    );
    assert_eq!(unified_diff("f.txt", "same", "same"), "");
}

#[test]
fn an_empty_text_has_no_lines_to_anchor() {
    assert!(matches!(
        apply("", &[replace(1, "", &["x"])]),
        Err(EditError::OutOfRange { lines: 0, .. })
    ));
}
