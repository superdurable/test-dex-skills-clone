package main

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"time"

	"climbinggym/gym"
	"github.com/superdurable/dex/sdk-go/dex"
)

type demoResult struct {
	ClosedRun     gym.GymRun  `json:"closed_run"`
	ReopenedRun   gym.GymRun  `json:"reopened_run"`
	Member        gym.Member  `json:"updated_member"`
	PageSizes     []int       `json:"page_sizes"`
	LatestCheckIn gym.CheckIn `json:"latest_check_in"`
}

func demo(ctx context.Context, c *gym.Controller) (demoResult, error) {
	var result demoResult
	id := fmt.Sprintf("demo-%d", time.Now().UnixNano())
	run, err := c.OpenGym(ctx, id, "join")
	if err != nil {
		return result, fmt.Errorf("open gym: %w", err)
	}
	result.ClosedRun = run
	info, err := c.Status(ctx, run)
	if err != nil || info.Status != dex.FlowRunning {
		return result, fmt.Errorf("expected an open gym, got %v (%v)", info.Status, err)
	}

	member, err := editMembers(ctx, c, run)
	if err != nil {
		return result, err
	}
	result.Member = member
	result.PageSizes, result.LatestCheckIn, err = pageThroughLog(ctx, c, run)
	if err != nil {
		return result, err
	}

	if err := c.CloseGym(ctx, run); err != nil {
		return result, fmt.Errorf("close gym: %w", err)
	}
	if err := c.CloseGym(ctx, run); err != nil {
		return result, fmt.Errorf("repeat closure: %w", err)
	}
	if _, err := c.GetMember(ctx, run, member.CardNumber); !errors.Is(err, gym.ErrGymUnavailable) {
		return result, fmt.Errorf("closed directory must reject access, got %v", err)
	}
	if _, err := c.ListCheckIns(ctx, run, ""); !errors.Is(err, gym.ErrGymUnavailable) {
		return result, fmt.Errorf("closed log must reject access, got %v", err)
	}

	reopened, err := c.OpenGym(ctx, id, "rejoin")
	if err != nil {
		return result, fmt.Errorf("reopen gym: %w", err)
	}
	if reopened.RunID == run.RunID {
		return result, errors.New("reopening must create a new run")
	}
	if _, err := c.GetMember(ctx, reopened, member.CardNumber); !errors.Is(err, gym.ErrMemberNotFound) {
		return result, fmt.Errorf("new run must have an empty directory, got %v", err)
	}
	page, err := c.ListCheckIns(ctx, reopened, "")
	if err != nil || len(page.Entries) != 0 {
		return result, fmt.Errorf("new run must have an empty log, got %d entries (%v)", len(page.Entries), err)
	}
	result.ReopenedRun = reopened
	return result, c.CloseGym(ctx, reopened)
}

func editMembers(ctx context.Context, c *gym.Controller, run gym.GymRun) (gym.Member, error) {
	cards := []string{" abc-12345 ", " DEF-67890"}
	if err := parallel(len(cards), func(i int) error {
		input := gym.Registration{
			OperationID: "register", CardNumber: cards[i], Name: fmt.Sprintf("Member %d", i+1),
			Tier: "Standard", WaiverSignedOn: "2026-01-15",
		}
		_, err := c.RegisterMember(ctx, run, input)
		return err
	}); err != nil {
		return gym.Member{}, fmt.Errorf("register at two desks: %w", err)
	}
	member, err := c.GetMember(ctx, run, "ABC-12345")
	if err != nil || member.CardNumber != "ABC-12345" || member.Revision != 1 {
		return gym.Member{}, fmt.Errorf("lookup normalized card: %+v (%v)", member, err)
	}

	tier := "Plus"
	if err := parallel(len(cards), func(i int) error {
		_, err := c.UpdateMember(ctx, run, gym.Update{
			OperationID: "change-tier", CardNumber: cards[i], ExpectedRevision: 1, Tier: &tier,
		})
		return err
	}); err != nil {
		return gym.Member{}, fmt.Errorf("update different members concurrently: %w", err)
	}

	name, belay := "Avery Rivera", true
	edits := []gym.Update{
		{OperationID: "change-name", CardNumber: cards[0], ExpectedRevision: 2, Name: &name},
		{OperationID: "certify", CardNumber: "ABC-12345", ExpectedRevision: 2, BelayCertified: &belay},
	}
	outcomes := make([]error, len(edits))
	_ = parallel(len(edits), func(i int) error {
		_, outcomes[i] = c.UpdateMember(ctx, run, edits[i])
		return nil
	})
	conflicts := 0
	for i, err := range outcomes {
		if err == nil {
			continue
		}
		if !errors.Is(err, gym.ErrStaleRevision) {
			return gym.Member{}, err
		}
		conflicts++
		edits[i].ExpectedRevision = 3
		if _, err := c.UpdateMember(ctx, run, edits[i]); err != nil {
			return gym.Member{}, fmt.Errorf("retry conflicted edit: %w", err)
		}
	}
	member, err = c.GetMember(ctx, run, "aBc-12345")
	if err != nil || conflicts != 1 || member.Name != name || !member.BelayCertified || member.Tier != tier || member.Revision != 4 {
		return gym.Member{}, fmt.Errorf("expected one conflict and both changes, got %d conflicts, %+v (%v)", conflicts, member, err)
	}
	return member, nil
}

func pageThroughLog(ctx context.Context, c *gym.Controller, run gym.GymRun) ([]int, gym.CheckIn, error) {
	for i := 1; i <= 205; i++ {
		if _, err := c.RecordCheckIn(ctx, run, gym.Visit{
			OperationID: fmt.Sprintf("visit-%d", i), CardNumber: " abc-12345 ",
		}); err != nil {
			return nil, gym.CheckIn{}, fmt.Errorf("check in: %w", err)
		}
	}
	first, err := c.ListCheckIns(ctx, run, "")
	if err != nil || len(first.Entries) != 100 || first.NextCursor == "" || first.Entries[0].Sequence != 205 {
		return nil, gym.CheckIn{}, fmt.Errorf("expected first page of 100 from check-in 205 (%v)", err)
	}

	visit := gym.Visit{OperationID: "visit-206", CardNumber: "ABC-12345"}
	latest, err := c.RecordCheckIn(ctx, run, visit)
	if err != nil || latest.Sequence != 206 {
		return nil, latest, fmt.Errorf("expected new check-in 206 (%v)", err)
	}
	repeat, err := c.RecordCheckIn(ctx, run, visit)
	if err != nil || repeat != latest {
		return nil, latest, fmt.Errorf("check-in retry returned a different entry (%v)", err)
	}
	page, err := c.ListCheckIns(ctx, run, first.Cursor)
	if err != nil || !reflect.DeepEqual(page, first) {
		return nil, latest, fmt.Errorf("the first page changed after an append (%v)", err)
	}

	sizes := make([]int, 0, 3)
	expected := uint64(205)
	previousTime := latest.Time
	for {
		sizes = append(sizes, len(page.Entries))
		for _, entry := range page.Entries {
			if entry.Sequence != expected || entry.Time.After(previousTime) || entry.CardNumber != visit.CardNumber {
				return nil, latest, fmt.Errorf("unexpected entry while reading check-in %d", expected)
			}
			expected--
			previousTime = entry.Time
		}
		if page.NextCursor == "" {
			break
		}
		page, err = c.ListCheckIns(ctx, run, page.NextCursor)
		if err != nil {
			return nil, latest, err
		}
	}
	if expected != 0 || !reflect.DeepEqual(sizes, []int{100, 100, 5}) {
		return nil, latest, fmt.Errorf("unexpected page sizes %v or missing entries", sizes)
	}
	return sizes, latest, nil
}

func parallel(count int, action func(int) error) error {
	results := make(chan error, count)
	for i := range count {
		go func() { results <- action(i) }()
	}
	var err error
	for range count {
		err = errors.Join(err, <-results)
	}
	return err
}
