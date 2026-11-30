package climbinggym

import (
	"context"
	"errors"
	"fmt"
	"os"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	lockConflictAttempts = 3
	lockConflictBackoff  = 200 * time.Millisecond
)

// ErrTryAgain tells a front desk that another desk is changing the same record.
var ErrTryAgain = errors.New("another desk is changing this record; try again")

// ClimbingGymController opens and closes gyms and runs every front desk action.
type ClimbingGymController struct {
	client *dex.Client
	flow   *ClimbingGymFlow
}

// NewClimbingGymController returns a controller over an existing Client.
func NewClimbingGymController(client *dex.Client, flow *ClimbingGymFlow) *ClimbingGymController {
	return &ClimbingGymController{client: client, flow: flow}
}

// GymFlowID returns the Flow ID of one gym.
func GymFlowID(gymID string) string {
	return "gym-" + gymID
}

// OpenGym opens the gym's directory and log when it joins the chain; the run has no Flow timeout.
func (controller *ClimbingGymController) OpenGym(ctx context.Context, gymID string) (string, error) {
	logState, err := dex.InitialAttribute(CheckInLog, CheckInLogState{NextSequence: 1})
	if err != nil {
		return "", err
	}
	currentChunk, err := dex.InitialAttributeMapValue(CheckInChunks, CurrentCheckInChunk, CheckInChunk{CheckIns: []CheckIn{}})
	if err != nil {
		return "", err
	}
	flowID := GymFlowID(gymID)
	// A retried open of the same gym returns the run it started.
	requestID := "open-gym-" + gymID
	_, err = controller.client.StartFlow(ctx, controller.flow, flowID, nil, dex.StartFlowOptions{
		Attributes:     []dex.InitialAttributeDef{logState, currentChunk},
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		RequestID:      &requestID,
	})
	return flowID, err
}

// CloseGym closes the gym's directory and log as one unit when it leaves the chain.
func (controller *ClimbingGymController) CloseGym(ctx context.Context, gymID string) error {
	return controller.client.StopFlow(ctx, GymFlowID(gymID), dex.StopOptions{Type: dex.GracefulCompleteFlow})
}

// RegisterMember registers a member, or replaces the record; it locks only the card's partition.
func (controller *ClimbingGymController) RegisterMember(ctx context.Context, gymID string, member GymMember) (GymMember, error) {
	_, partitionName, err := CardPartition(member.CardNumber)
	if err != nil {
		return GymMember{}, err
	}
	var saved GymMember
	err = retryOnLockConflict(func() error {
		return controller.client.InvokeRPCWithOptions(ctx, GymFlowID(gymID), controller.flow.UpsertMember, member, &saved,
			lockAndLoadPartition(partitionName))
	})
	return saved, err
}

// UpdateMember changes some fields of one member; it locks only the card's partition.
func (controller *ClimbingGymController) UpdateMember(ctx context.Context, gymID string, change GymMemberChange) (GymMember, error) {
	_, partitionName, err := CardPartition(change.CardNumber)
	if err != nil {
		return GymMember{}, err
	}
	var saved GymMember
	err = retryOnLockConflict(func() error {
		return controller.client.InvokeRPCWithOptions(ctx, GymFlowID(gymID), controller.flow.UpdateMember, change, &saved,
			lockAndLoadPartition(partitionName))
	})
	return saved, err
}

// FindMember looks a member up by card number, loading only that card's partition.
func (controller *ClimbingGymController) FindMember(ctx context.Context, gymID, cardNumber string) (GymMember, error) {
	_, partitionName, err := CardPartition(cardNumber)
	if err != nil {
		return GymMember{}, err
	}
	var member GymMember
	err = controller.client.InvokeRPCWithOptions(ctx, GymFlowID(gymID), controller.flow.GetMemberByCard, cardNumber, &member,
		dex.RPCInvokeOptions{
			LoadAttributeMapInstances: []dex.AttributeMapLoad{MembersByCardPartition.Load(partitionName)},
		})
	return member, err
}

// CheckIn adds one check-in with the time the front desk recorded.
func (controller *ClimbingGymController) CheckIn(ctx context.Context, gymID, cardNumber string, checkedInAtMillis int64) (CheckIn, error) {
	var checkIn CheckIn
	input := CheckInInput{CardNumber: cardNumber, CheckedInAtMillis: checkedInAtMillis}
	err := retryOnLockConflict(func() error {
		return controller.client.InvokeRPC(ctx, GymFlowID(gymID), controller.flow.RecordCheckIn, input, &checkIn)
	})
	return checkIn, err
}

// ReadCheckInPage reads one page of the log, newest first; pass "" for the newest page.
func (controller *ClimbingGymController) ReadCheckInPage(ctx context.Context, gymID, pageToken string) (CheckInPage, error) {
	token, err := ValidateCheckInPageToken(pageToken)
	if err != nil {
		return CheckInPage{}, err
	}
	var page CheckInPage
	err = controller.client.InvokeRPCWithOptions(ctx, GymFlowID(gymID), controller.flow.GetCheckInPage,
		CheckInPageRequest{PageToken: token}, &page,
		dex.RPCInvokeOptions{LoadAttributeMapInstances: []dex.AttributeMapLoad{CheckInChunks.Load(token)}})
	return page, err
}

func lockAndLoadPartition(partitionName string) dex.RPCInvokeOptions {
	return dex.RPCInvokeOptions{
		LockAttributeMapInstances: []dex.AttributeLock{dex.LockAttributeMap(MembersByCardPartition, partitionName)},
		LoadAttributeMapInstances: []dex.AttributeMapLoad{MembersByCardPartition.Load(partitionName)},
	}
}

// retryOnLockConflict retries an idempotent write a few times; then the desk is told to try again.
func retryOnLockConflict(invoke func() error) error {
	for attempt := 1; ; attempt++ {
		err := invoke()
		var conflict *dex.RPCLockConflictError
		if err == nil || !errors.As(err, &conflict) {
			return err
		}
		if attempt >= lockConflictAttempts {
			return fmt.Errorf("%w: %v", ErrTryAgain, err)
		}
		time.Sleep(lockConflictBackoff * time.Duration(attempt))
	}
}

// OpenClimbingGymController builds the Flow, its Registry, a blob cache, and a Client.
func OpenClimbingGymController() (*ClimbingGymController, func() error, error) {
	flow := NewClimbingGymFlow()
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return nil, nil, err
	}
	directory := ".dex-blob-cache/climbing-gym"
	if err := os.MkdirAll(directory, 0o755); err != nil {
		return nil, nil, err
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: directory, MaxBytes: 1 << 28})
	if err != nil {
		return nil, nil, err
	}
	address := os.Getenv("DEX_SERVER_ADDRESS")
	if address == "" {
		address = "127.0.0.1:8801"
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		return nil, nil, errors.Join(err, cache.Close())
	}
	closeAll := func() error { return errors.Join(client.Close(), cache.Close()) }
	return NewClimbingGymController(client, flow), closeAll, nil
}

// RunClimbingGymDemo walks through every desk action once against a running Dex server.
func RunClimbingGymDemo(ctx context.Context, controller *ClimbingGymController) error {
	const gymID = "boulder-north"
	if _, err := controller.OpenGym(ctx, gymID); err != nil {
		return err
	}
	if _, err := controller.RegisterMember(ctx, gymID, GymMember{
		CardNumber:       " abc-12345",
		FullName:         "Mira Hollis",
		MembershipTier:   "monthly",
		WaiverSignedDate: "2026-03-14",
	}); err != nil {
		return err
	}
	belayCertified := true
	if _, err := controller.UpdateMember(ctx, gymID, GymMemberChange{CardNumber: "ABC-12345", BelayCertified: &belayCertified}); err != nil {
		return err
	}
	member, err := controller.FindMember(ctx, gymID, "Abc-12345 ")
	if err != nil {
		return err
	}
	fmt.Println(member)
	if _, err := controller.CheckIn(ctx, gymID, "abc-12345", 1_790_000_000_000); err != nil {
		return err
	}
	newest, err := controller.ReadCheckInPage(ctx, gymID, "")
	if err != nil {
		return err
	}
	fmt.Println(newest.CheckIns)
	if newest.OlderPageToken != "" {
		older, err := controller.ReadCheckInPage(ctx, gymID, newest.OlderPageToken)
		if err != nil {
			return err
		}
		fmt.Println(older.CheckIns)
	}
	return controller.CloseGym(ctx, gymID)
}
