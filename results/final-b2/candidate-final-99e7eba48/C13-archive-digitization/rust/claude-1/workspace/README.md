# Collection digitization (Dex, Rust, dex-sdk 1.45.8)

One `DigitizationFlow` per collection (Flow ID `digitization-<collection>`, never reusable).
`OpenDigitization` fans out two parallel Step chains that never wait for each other:
`RecognizeBoxText` (OCR) and `CorrectBoxColors`. Each Execute handles one box, commits the
done-count with the decision (a finished box is never repeated after a restart) and loops to
itself. A durable 1-minute Timer precedes every box but the first. Each Execute first checks the
stop flag set by the `StopDigitization` RPC, so a box in progress finishes and no new one starts.
Per kind, `*-progress` Attributes hold boxes done, state (Running/Completed/StoppedEarly/Failed)
and `stopped_early`; they stay readable after the Flow closes.

Run: `dexcli dev`, then
`cargo run -- worker` (keep running), and in another shell
`cargo run -- start <collection> <customer> <boxes>`, `cargo run -- stop <collection>`,
`cargo run -- status <collection>`. `DEX_SERVER` defaults to `127.0.0.1:8801`.
Services are stubs in `src/services.rs`.
