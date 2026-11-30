//! Parsing of the pharmacy-entered first reminder time.
use chrono::{Offset, Duration, LocalResult, NaiveDateTime, TimeZone};
use chrono_tz::Tz;

/// Interval between reminders.
pub const REMINDER_INTERVAL_SECS: i64 = 3 * 24 * 3600;

/// Parses "YYYY-MM-DD HH:MM[:SS] Area/City" into unix seconds.
///
/// An ambiguous local time (clock set back) uses the earlier instant. A local time
/// that does not exist (clock set forward) moves forward by the length of the gap.
pub fn parse_first_reminder(text: &str) -> Result<i64, String> {
    let parts: Vec<&str> = text.split_whitespace().collect();
    if parts.len() != 3 {
        return Err("expected 'YYYY-MM-DD HH:MM Zone'".to_string());
    }
    let local_text = format!("{} {}", parts[0], parts[1]);
    let local = NaiveDateTime::parse_from_str(&local_text, "%Y-%m-%d %H:%M")
        .or_else(|_| NaiveDateTime::parse_from_str(&local_text, "%Y-%m-%d %H:%M:%S"))
        .map_err(|e| format!("bad date/time '{local_text}': {e}"))?;
    let zone: Tz = parts[2]
        .parse()
        .map_err(|_| format!("unknown time zone '{}'", parts[2]))?;
    match zone.from_local_datetime(&local) {
        LocalResult::Single(t) => Ok(t.timestamp()),
        LocalResult::Ambiguous(earlier, _) => Ok(earlier.timestamp()),
        LocalResult::None => {
            // Use the offset in force before the gap (the day before), which moves the
            // time forward by the length of the gap.
            if let LocalResult::Single(before) | LocalResult::Ambiguous(before, _) =
                zone.from_local_datetime(&(local - Duration::days(1)))
            {
                let offset = before.offset().fix().local_minus_utc() as i64;
                return Ok(local.and_utc().timestamp() - offset);
            }
            Err("local time does not exist in that zone".to_string())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_berlin() {
        // 09:00 CET (+1) on 2026-12-01 is 08:00 UTC.
        assert_eq!(parse_first_reminder("2026-12-01 09:00 Europe/Berlin"), Ok(1796112000));
    }

    #[test]
    fn rejects_garbage() {
        assert!(parse_first_reminder("tomorrow").is_err());
        assert!(parse_first_reminder("2026-13-01 09:00 Europe/Berlin").is_err());
        assert!(parse_first_reminder("2026-12-01 09:00 Mars/Base").is_err());
        assert!(parse_first_reminder("2026-02-30 09:00 UTC").is_err());
    }

    #[test]
    fn gap_and_fold() {
        // 2026-03-29 02:30 does not exist in Berlin; resolves to 03:30 CEST = 01:30 UTC.
        assert_eq!(parse_first_reminder("2026-03-29 02:30 Europe/Berlin"), Ok(1774747800));
        // 2026-10-25 02:30 happens twice; earlier is CEST (00:30 UTC).
        assert_eq!(parse_first_reminder("2026-10-25 02:30 Europe/Berlin"), Ok(1792888200));
    }
}
