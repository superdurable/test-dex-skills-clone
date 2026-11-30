package meterreadings

import (
	"fmt"
	"sync"
)

// LeakCheckResult is the leak service's answer for one reading.
type LeakCheckResult struct {
	LeakSuspected bool `json:"leakSuspected"`
}

// FakeConsumptionService ignores a repeated reference, as the real service does.
type FakeConsumptionService struct {
	mutex   sync.Mutex
	applied map[string]bool
}

// NewFakeConsumptionService returns an empty fake consumption record.
func NewFakeConsumptionService() *FakeConsumptionService {
	return &FakeConsumptionService{applied: map[string]bool{}}
}

// AddToConsumptionRecord adds a reading to the household record; a repeated reference is ignored.
func (service *FakeConsumptionService) AddToConsumptionRecord(reading MeterReading, reference string) error {
	service.mutex.Lock()
	defer service.mutex.Unlock()
	if service.applied[reference] {
		return nil
	}
	service.applied[reference] = true
	fmt.Printf("consumption record of %s += %.1f L (%s)\n", reading.MeterID, reading.VolumeLiters, reference)
	return nil
}

// FakeLeakDetectionService never finds a leak.
type FakeLeakDetectionService struct{}

// CheckForLeak checks one reading for a leak.
func (FakeLeakDetectionService) CheckForLeak(reading MeterReading) (LeakCheckResult, error) {
	fmt.Printf("leak check of %s sequence %d: no leak\n", reading.MeterID, reading.Sequence)
	return LeakCheckResult{LeakSuspected: false}, nil
}
