//! Pure parsing of the pharmacy-entered first reminder time.

use chrono::{DateTime, LocalResult, NaiveDate, NaiveTime, TimeZone, Utc};
use chrono_tz::Tz;
use std::str::FromStr;

/// A first reminder further away than this is treated as a typo, not a plan.
pub const MAX_FIRST_REMINDER_AHEAD_SECS: i64 = 366 * 24 * 3600;

/// Parses text such as `2026-12-01 09:00 Europe/Berlin` into an exact instant.
///
/// A local time that happens twice (clock moved back) resolves to its first
/// occurrence. A local time that never happens (clock moved forward) is
/// unreadable. Every failure returns a reason; this function never panics.
pub fn parse_first_reminder(raw: &str) -> Result<DateTime<Utc>, String> {
    let parts: Vec<&str> = raw.split_whitespace().collect();
    let [date, time, zone] = parts.as_slice() else {
        return Err("expected 'YYYY-MM-DD HH:MM Zone'".to_string());
    };
    let date = NaiveDate::parse_from_str(date, "%Y-%m-%d").map_err(|_| "bad date".to_string())?;
    let time = NaiveTime::parse_from_str(time, "%H:%M")
        .or_else(|_| NaiveTime::parse_from_str(time, "%H:%M:%S"))
        .map_err(|_| "bad time".to_string())?;
    let zone = Tz::from_str(zone).map_err(|_| "unknown time zone".to_string())?;
    match zone.from_local_datetime(&date.and_time(time)) {
        LocalResult::Single(local) => Ok(local.with_timezone(&Utc)),
        LocalResult::Ambiguous(first, _) => Ok(first.with_timezone(&Utc)),
        LocalResult::None => Err("local time does not exist in that zone".to_string()),
    }
}

/// How the first reminder is scheduled.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FirstReminder {
    /// Wait this many seconds after the Flow started (zero: already due).
    At { delay_secs: u64, at: DateTime<Utc> },
    /// The text could not be read: send right away.
    Unreadable { reason: String },
}

pub fn plan_first_reminder(raw: &str, flow_started_at: DateTime<Utc>) -> FirstReminder {
    match parse_first_reminder(raw) {
        Err(reason) => FirstReminder::Unreadable { reason },
        Ok(at) => {
            let ahead = (at - flow_started_at).num_seconds();
            if ahead > MAX_FIRST_REMINDER_AHEAD_SECS {
                FirstReminder::Unreadable { reason: "more than a year ahead".to_string() }
            } else {
                FirstReminder::At { delay_secs: ahead.max(0) as u64, at }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn now() -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 11, 24, 0, 0, 0).unwrap()
    }

    #[test]
    fn reads_berlin_winter_time() {
        let at = parse_first_reminder("2026-12-01 09:00 Europe/Berlin").unwrap();
        assert_eq!(at, Utc.with_ymd_and_hms(2026, 12, 1, 8, 0, 0).unwrap());
    }

    #[test]
    fn rejects_garbage_without_panicking() {
        for raw in ["", "soon", "2026-13-40 09:00 Europe/Berlin", "2026-12-01 25:00 UTC",
                    "2026-12-01 09:00 Mars/Base", "2026-12-01 09:00", "2026-03-29 02:30 Europe/Berlin"] {
            assert!(parse_first_reminder(raw).is_err(), "{raw}");
        }
    }

    #[test]
    fn ambiguous_time_takes_first_occurrence() {
        let at = parse_first_reminder("2026-10-25 02:30 Europe/Berlin").unwrap();
        assert_eq!(at, Utc.with_ymd_and_hms(2026, 10, 25, 0, 30, 0).unwrap());
    }

    #[test]
    fn past_is_due_now_and_far_future_is_unreadable() {
        assert_eq!(plan_first_reminder("2026-01-01 09:00 UTC", now()),
            FirstReminder::At { delay_secs: 0, at: Utc.with_ymd_and_hms(2026, 1, 1, 9, 0, 0).unwrap() });
        assert!(matches!(plan_first_reminder("2030-01-01 09:00 UTC", now()), FirstReminder::Unreadable { .. }));
        assert!(matches!(plan_first_reminder("+99999-12-01 09:00 UTC", now()), FirstReminder::Unreadable { .. }));
        assert!(matches!(plan_first_reminder("nope", now()), FirstReminder::Unreadable { .. }));
    }
}
