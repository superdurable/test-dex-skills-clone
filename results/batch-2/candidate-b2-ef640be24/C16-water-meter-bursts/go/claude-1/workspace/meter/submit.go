package meter

import (
	"context"
	"errors"
	"fmt"
	"strconv"

	"github.com/superdurable/dex/sdk-go/dex"
)

func formatSequence(sequence int64) string { return strconv.FormatInt(sequence, 10) }

// maxSubmitRounds bounds the publish-or-start loop; it only repeats on a lost start race or a close race.
const maxSubmitRounds = 5

// SubmitReading accepts one reading from the gateway. It is safe to call concurrently and to repeat.
//
// It first publishes to the meter's running Flow. When no run is open it starts one with the reading
// as start input. The start uses a Request ID derived from the reading, so a gateway resend of the
// same reading that reaches the same run attaches to it instead of starting another.
// If another caller wins the start race, the next round publishes to the run that caller started.
func SubmitReading(ctx context.Context, client *dex.Client, flow *MeterReadingsFlow, reading Reading) error {
	flowID := FlowID(reading.MeterID)
	requestID := "reading-" + reading.Reference()
	for round := 0; round < maxSubmitRounds; round++ {
		err := client.InvokeRPC(ctx, flowID, flow.PublishReading, reading, nil)
		if err == nil {
			return nil
		}
		var notActive *dex.FlowNotActiveOrNotFoundError
		var notFound *dex.FlowNotFoundError
		var closing *dex.FlowClosingError
		if !errors.As(err, &notActive) && !errors.As(err, &notFound) && !errors.As(err, &closing) {
			return err
		}
		_, err = client.StartFlow(ctx, flow, flowID, NextReading{First: &reading}, dex.StartFlowOptions{
			IDReusePolicy:  dex.IDReuseAllowIfNotRunning,
			RequestID:      &requestID,
			AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		})
		var alreadyStarted *dex.FlowAlreadyStartedError
		if err == nil {
			return nil
		}
		if !errors.As(err, &alreadyStarted) {
			return err
		}
		// A run is open now (or still closing): publish to it on the next round.
	}
	return fmt.Errorf("reading %s not accepted after %d rounds", reading.Reference(), maxSubmitRounds)
}
