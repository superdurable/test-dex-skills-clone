//! Parses a pharmacy-entered local time such as "2026-12-01 09:00 Europe/Berlin".

use chrono::{LocalResult, NaiveDateTime, TimeZone};
use chrono_tz::Tz;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UnreadableReminderTime {
    pub text: String,
    pub reason: String,
}

impl std::fmt::Display for UnreadableReminderTime {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "unreadable reminder time \"{}\": {}", self.text, self.reason)
    }
}

impl std::error::Error for UnreadableReminderTime {}

/// Returns the instant, in Unix epoch milliseconds, of the local wall time in the given zone.
/// A time skipped by a daylight-saving change is unreadable; a repeated time takes the earlier instant.
pub fn parse_local_reminder_time(text: &str) -> Result<i64, UnreadableReminderTime> {
    let unreadable = |reason: &str| UnreadableReminderTime {
        text: text.to_string(),
        reason: reason.to_string(),
    };
    let (wall_clock_text, zone_name) = text
        .trim()
        .rsplit_once(' ')
        .ok_or_else(|| unreadable("expected YYYY-MM-DD HH:MM Area/City"))?;
    let zone: Tz = zone_name
        .parse()
        .map_err(|_| unreadable(&format!("unknown time zone {zone_name}")))?;
    let wall_clock = NaiveDateTime::parse_from_str(wall_clock_text, "%Y-%m-%d %H:%M")
        .map_err(|_| unreadable("expected YYYY-MM-DD HH:MM Area/City"))?;
    // chrono also accepts one-digit fields; require the exact two-digit form.
    if wall_clock.format("%Y-%m-%d %H:%M").to_string() != wall_clock_text {
        return Err(unreadable("expected YYYY-MM-DD HH:MM Area/City"));
    }
    match zone.from_local_datetime(&wall_clock) {
        LocalResult::Single(instant) => Ok(instant.timestamp_millis()),
        LocalResult::Ambiguous(earlier, _later) => Ok(earlier.timestamp_millis()),
        LocalResult::None => Err(unreadable("no such local time in that zone")),
    }
}

#[cfg(test)]
mod tests {
    use super::parse_local_reminder_time;

    #[test]
    fn parses_with_the_given_zone() {
        // 2026-12-01T08:00:00Z
        assert_eq!(parse_local_reminder_time("2026-12-01 09:00 Europe/Berlin"), Ok(1_796_112_000_000));
        // 2026-10-25T00:30:00Z: the earlier of the repeated 02:30.
        assert_eq!(parse_local_reminder_time("2026-10-25 02:30 Europe/Berlin"), Ok(1_792_888_200_000));
        assert!(parse_local_reminder_time("2026-03-29 02:30 Europe/Berlin").is_err());
        assert!(parse_local_reminder_time("2026-02-30 09:00 UTC").is_err());
        assert!(parse_local_reminder_time("2026-12-01 09:00 Mars/Base").is_err());
        assert!(parse_local_reminder_time("next tuesday").is_err());
        assert!(parse_local_reminder_time("2026-12-1 9:00 Europe/Berlin").is_err());
        assert!(parse_local_reminder_time("2026-12-01 09:00 europe/berlin").is_err());
    }
}
