package meter

import "context"

// ConsumptionService records volumes on the household's consumption record.
// It ignores repeats of the same reference.
type ConsumptionService interface {
	AddReading(ctx context.Context, reference string, meterID string, volume float64) error
}

// LeakDetectionService checks a recorded reading for leaks.
type LeakDetectionService interface {
	CheckForLeak(ctx context.Context, meterID string, sequence int64, volume float64) (bool, error)
}

// StubConsumption is the fixed-result replacement of the consumption service.
type StubConsumption struct{}

func (StubConsumption) AddReading(context.Context, string, string, float64) error { return nil }

// StubLeakDetection is the fixed-result replacement of the leak service.
type StubLeakDetection struct{}

func (StubLeakDetection) CheckForLeak(context.Context, string, int64, float64) (bool, error) {
	return false, nil
}
