package gym

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// Controller is the staff-facing boundary. Member writes use RPCs, and reads
// use exact Attribute selections from a single committed snapshot.
type Controller struct {
	client *dex.Client
	flow   *GymFlow
}

func NewController(client *dex.Client, flow *GymFlow) *Controller {
	return &Controller{client: client, flow: flow}
}

var gymIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

func flowID(gymID string) (string, error) {
	if !gymIDPattern.MatchString(gymID) {
		return "", errors.New("gym ID must have 1 to 64 ASCII letters, digits, dots, underscores or hyphens, starting with a letter or digit")
	}
	return "gym-" + gymID, nil
}

func (c *Controller) Join(ctx context.Context, gymID, requestID string) (string, error) {
	id, err := flowID(gymID)
	if err != nil {
		return "", err
	}
	open, err := dex.InitialAttribute(session, rand.Text())
	if err != nil {
		return "", err
	}
	head, err := dex.InitialAttribute(logHead, checkInHead{})
	if err != nil {
		return "", err
	}
	return c.client.StartFlow(ctx, c.flow, id, nil, dex.StartFlowOptions{
		IDReusePolicy:  dex.IDReuseDisallow,
		Attributes:     []dex.InitialAttributeDef{open, head},
		RequestID:      requestOption(requestID),
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
	})
}

func (c *Controller) State(ctx context.Context, gymID string) (dex.FlowInfo, error) {
	id, err := flowID(gymID)
	if err != nil {
		return dex.FlowInfo{}, err
	}
	return c.client.DescribeFlow(ctx, id)
}

func (c *Controller) Leave(ctx context.Context, gymID string) error {
	id, err := flowID(gymID)
	if err != nil {
		return err
	}
	err = c.client.StopFlow(ctx, id, dex.StopOptions{Type: dex.GracefulCompleteFlow})
	var inactive *dex.FlowNotActiveOrNotFoundError
	var closing *dex.FlowClosingError
	if err != nil && !errors.As(err, &inactive) && !errors.As(err, &closing) {
		return err
	}
	result, err := c.client.WaitForFlow(ctx, id, dex.WaitForFlowOptions{})
	if err != nil {
		return err
	}
	if result.Status != dex.FlowCompleted {
		return fmt.Errorf("gym departure ended with status %s: %s", result.Status, result.ErrorMessage)
	}
	return nil
}

func (c *Controller) RegisterMember(ctx context.Context, gymID string, member Member, requestID string) (Member, error) {
	return c.writeMember(ctx, gymID, member.CardNumber, c.flow.RegisterMember, member, requestID)
}

func (c *Controller) UpdateMember(ctx context.Context, gymID, card string, patch MemberPatch, requestID string) (Member, error) {
	return c.writeMember(ctx, gymID, card, c.flow.UpdateMember, memberUpdate{CardNumber: card, Patch: patch}, requestID)
}

func (c *Controller) writeMember(ctx context.Context, gymID, rawCard string, rpc, input any, requestID string) (Member, error) {
	id, err := flowID(gymID)
	if err != nil {
		return Member{}, err
	}
	card, err := normalizeCard(rawCard)
	if err != nil {
		return Member{}, err
	}
	key := memberKey(card)
	var result memberWrite
	err = c.client.InvokeRPCWithOptions(ctx, id, rpc, input, &result, dex.RPCInvokeOptions{
		LockAttributeMapInstances: []dex.AttributeLock{dex.LockAttributeMap(members, key)},
		LoadAttributeMapInstances: []dex.AttributeMapLoad{members.Load(key)},
		RequestID:                 requestOption(requestID),
	})
	if err != nil {
		return Member{}, err
	}
	switch result.Problem {
	case "exists":
		return Member{}, ErrMemberExists
	case "missing":
		return Member{}, ErrMemberNotFound
	default:
		return result.Member, nil
	}
}

func (c *Controller) LookupMember(ctx context.Context, gymID, rawCard string) (Member, error) {
	id, err := flowID(gymID)
	if err != nil {
		return Member{}, err
	}
	card, err := normalizeCard(rawCard)
	if err != nil {
		return Member{}, err
	}
	key := memberKey(card)
	var enrollment string
	var member Member
	read, err := c.client.GetAttributes(ctx, id,
		dex.ReadAttribute(session, &enrollment),
		dex.ReadAttributeMapInstance(members, key, &member),
	)
	if err != nil {
		return Member{}, err
	}
	if enrollment == "" {
		return Member{}, ErrClosed
	}
	if !read.IsMapInstanceSet(members, key) {
		return Member{}, ErrMemberNotFound
	}
	return member, nil
}

func requestOption(id string) *string {
	if id == "" {
		return nil
	}
	return &id
}

// CheckIn retries only explicit lock conflicts, which Dex rejects before
// running the handler. Supply a request ID to retry a lost response safely.
func (c *Controller) CheckIn(ctx context.Context, gymID, rawCard, requestID string) (CheckIn, error) {
	id, err := flowID(gymID)
	if err != nil {
		return CheckIn{}, err
	}
	card, err := normalizeCard(rawCard)
	if err != nil {
		return CheckIn{}, err
	}
	options := dex.RPCInvokeOptions{RequestID: requestOption(requestID)}
	for delay := 5 * time.Millisecond; ; delay = min(delay*2, 100*time.Millisecond) {
		var entry CheckIn
		err := c.client.InvokeRPCWithOptions(ctx, id, c.flow.RecordCheckIn, card, &entry, options)
		var conflict *dex.RPCLockConflictError
		if !errors.As(err, &conflict) {
			return entry, err
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return CheckIn{}, ctx.Err()
		case <-timer.C:
		}
	}
}

// Page.Cursor identifies this page, including a partial or empty first page.
// Page.NextCursor identifies the next older page, when there is one.
type Page struct {
	Entries    []CheckIn `json:"entries"`
	Cursor     string    `json:"cursor"`
	NextCursor string    `json:"next_cursor,omitempty"`
}

func pageCursor(enrollment string, upper uint64) string {
	return enrollment + ":" + strconv.FormatUint(upper, 10)
}

func (c *Controller) ReadPage(ctx context.Context, gymID, cursor string) (Page, error) {
	id, err := flowID(gymID)
	if err != nil {
		return Page{}, err
	}
	if cursor == "" {
		var enrollment string
		var head checkInHead
		_, err := c.client.GetAttributes(ctx, id, dex.ReadAttribute(session, &enrollment), dex.ReadAttribute(logHead, &head))
		if err != nil {
			return Page{}, err
		}
		if enrollment == "" {
			return Page{}, ErrClosed
		}
		if head.Count == 0 {
			return Page{Entries: []CheckIn{}, Cursor: pageCursor(enrollment, 0)}, nil
		}
		cursor = pageCursor(enrollment, head.Count)
	}
	enrollment, offset, ok := strings.Cut(cursor, ":")
	upper, err := strconv.ParseUint(offset, 10, 64)
	if !ok || enrollment == "" || err != nil || cursor != pageCursor(enrollment, upper) {
		return Page{}, ErrInvalidCursor
	}
	return c.readPage(ctx, id, enrollment, upper)
}

func (c *Controller) readPage(ctx context.Context, id, enrollment string, upper uint64) (Page, error) {
	var currentEnrollment string
	var head checkInHead
	var tail []CheckIn
	reads := []dex.AttributeRead{
		dex.ReadAttribute(session, &currentEnrollment),
		dex.ReadAttribute(logHead, &head),
	}
	page := Page{Cursor: pageCursor(enrollment, upper), Entries: make([]CheckIn, 0, min(upper, pageSize))}
	var chunks [2][]CheckIn
	var lower, first uint64
	if upper > 0 {
		lower = upper - min(upper, pageSize) + 1
		first = chunkIndex(lower)
		reads = append(reads, dex.ReadAttributeMapInstance(logChunks, tailKey, &tail))
		for index := first; index <= chunkIndex(upper); index++ {
			reads = append(reads, dex.ReadAttributeMapInstance(logChunks, chunkKey(index), &chunks[index-first]))
		}
	}
	if _, err := c.client.GetAttributes(ctx, id, reads...); err != nil {
		return Page{}, err
	}
	if currentEnrollment == "" {
		return Page{}, ErrClosed
	}
	if currentEnrollment != enrollment || upper > head.Count {
		return Page{}, ErrInvalidCursor
	}
	if upper == 0 {
		return page, nil
	}
	for seq := upper; seq >= lower; seq-- {
		index := chunkIndex(seq)
		chunk := chunks[index-first]
		if index == head.Count/pageSize {
			chunk = tail
		}
		slot := (seq - 1) % pageSize
		if slot >= uint64(len(chunk)) || chunk[slot].Sequence != seq {
			return Page{}, fmt.Errorf("check-in sequence %d missing from its chunk", seq)
		}
		page.Entries = append(page.Entries, chunk[slot])
	}
	if lower > 1 {
		page.NextCursor = pageCursor(enrollment, lower-1)
	}
	return page, nil
}
