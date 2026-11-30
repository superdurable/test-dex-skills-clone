//! Reads the pharmacy's text such as "2026-12-01 09:00 Europe/Berlin".
use std::str::FromStr;

use chrono::{LocalResult, NaiveDateTime, TimeZone};
use chrono_tz::Tz;

/// Returns the UTC instant as Unix seconds, or why the text is unreadable.
/// Total over every input: it never panics.
pub fn parse_first_reminder(text: &str) -> Result<i64, String> {
    let parts: Vec<&str> = text.split_whitespace().collect();
    let [date, time, zone] = parts[..] else {
        return Err(format!("expected \"YYYY-MM-DD HH:MM Zone\", got {} fields", parts.len()));
    };
    let local = NaiveDateTime::parse_from_str(&format!("{date} {time}"), "%Y-%m-%d %H:%M")
        .map_err(|error| format!("bad date or time: {error}"))?;
    let zone = Tz::from_str(zone).map_err(|_| format!("unknown time zone \"{zone}\""))?;
    match zone.from_local_datetime(&local) {
        LocalResult::Single(instant) => Ok(instant.timestamp()),
        // The clocks went back: the local time happens twice. Use the first.
        LocalResult::Ambiguous(first, _) => Ok(first.timestamp()),
        LocalResult::None => Err("that local time does not exist (clock change)".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_berlin_winter_time() {
        // 09:00 CET (UTC+1) = 08:00 UTC
        assert_eq!(parse_first_reminder("2026-12-01 09:00 Europe/Berlin"), Ok(1_796_112_000));
    }

    #[test]
    fn rejects_unreadable_text() {
        for bad in ["", "tomorrow", "2026-12-01 09:00", "2026-13-01 09:00 Europe/Berlin",
            "2026-12-01 25:00 Europe/Berlin", "2026-12-01 09:00 Mars/Base", "2026-03-29 02:30 Europe/Berlin"] {
            assert!(parse_first_reminder(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn ambiguous_time_uses_first() {
        // 2026-10-25 02:30 happens twice in Berlin; first is CEST (UTC+2) = 00:30 UTC.
        assert_eq!(parse_first_reminder("2026-10-25 02:30 Europe/Berlin"), Ok(1_792_888_200));
    }
}
