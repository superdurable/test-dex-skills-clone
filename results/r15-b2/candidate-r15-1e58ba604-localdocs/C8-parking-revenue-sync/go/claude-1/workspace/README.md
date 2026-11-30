# Parking sync agreement (Dex, Go)
Flow: `parking/flow.go`. Controller: `cmd/controller` (`go run ./cmd/controller --address <dex grpc> <cmd>`).
Commands: worker | start <id> <exports> [intervalSeconds] | export-now <id> | skip-next <id> | retry <id> <n> | skip <id> <n> | status <id> | wait <id>
Needs DEX_TEST_SERVICES_URL. Run `worker` in one process, the others from any shell.
