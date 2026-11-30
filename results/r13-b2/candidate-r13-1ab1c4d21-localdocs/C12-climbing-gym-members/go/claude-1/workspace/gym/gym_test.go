package gym

import (
	"context"
	"errors"
	"fmt"
	"os"
	"sync"
	"testing"
	"time"
)

// Needs a Dex server: GYM_DEX_ADDR=127.0.0.1:18801 go test ./gym
func TestGym(t *testing.T) {
	addr := os.Getenv("GYM_DEX_ADDR")
	if addr == "" {
		t.Skip("GYM_DEX_ADDR not set")
	}
	c, err := NewController(addr, t.TempDir(), true)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close(context.Background())
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	g := fmt.Sprintf("Test Gym %d", time.Now().UnixNano())
	if err := c.JoinGym(ctx, g); err != nil {
		t.Fatal(err)
	}
	if err := c.JoinGym(ctx, g); err != nil {
		t.Fatal(err)
	}
	r, err := c.RegisterMember(ctx, g, Member{CardNumber: " abc-12345", Name: "Ann", Tier: "gold", WaiverSigned: "2026-01-02"})
	if err != nil || r.Status != "created" {
		t.Fatal(r, err)
	}
	r, _ = c.RegisterMember(ctx, g, Member{CardNumber: "ABC-12345", Name: "X"})
	if r.Status != "exists" {
		t.Fatal(r)
	}
	r, err = c.GetMember(ctx, g, "abc -12345 ")
	if err != nil || r.Status != "found" || r.Member.Name != "Ann" {
		t.Fatal(r, err)
	}
	// concurrent updates of different fields of the same member: none lost
	var wg sync.WaitGroup
	tier, name, cert := "platinum", "Ann B", true
	for _, p := range []MemberPatch{{Tier: &tier}, {Name: &name}, {BelayCertified: &cert}} {
		p.CardNumber = "Abc-12345"
		wg.Add(1)
		go func() {
			defer wg.Done()
			if r, err := c.UpdateMember(ctx, g, p); err != nil || r.Status != "updated" {
				t.Error(r, err)
			}
		}()
	}
	// concurrent registers of different members
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r, err := c.RegisterMember(ctx, g, Member{CardNumber: fmt.Sprintf("m-%d", i), Name: "N"})
			if err != nil || r.Status != "created" {
				t.Error(r, err)
			}
		}()
	}
	wg.Wait()
	r, _ = c.GetMember(ctx, g, "abc-12345")
	if r.Member.Tier != "platinum" || r.Member.Name != "Ann B" || !r.Member.BelayCertified {
		t.Fatalf("lost update: %+v", r.Member)
	}
	if r, _ = c.UpdateMember(ctx, g, MemberPatch{CardNumber: "nope"}); r.Status != "not_found" {
		t.Fatal(r)
	}
	// check-ins
	const n = 250
	for i := 0; i < n; i += 10 {
		for j := 0; j < 10; j++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if _, err := c.CheckIn(ctx, g, " abc-12345", time.Time{}); err != nil {
					t.Error(err)
				}
			}()
		}
		wg.Wait()
	}
	p1, err := c.CheckInPage(ctx, g, 0)
	if err != nil || len(p1.Entries) != 100 || p1.Entries[0].Seq != n-1 || p1.NextBefore != 150 {
		t.Fatal(len(p1.Entries), p1.NextBefore, err)
	}
	c.CheckIn(ctx, g, "abc-12345", time.Time{})
	again, _ := c.CheckInPage(ctx, g, p1.Before)
	if fmt.Sprint(again) != fmt.Sprint(p1) {
		t.Fatal("page changed")
	}
	p2, _ := c.CheckInPage(ctx, g, p1.NextBefore)
	p3, _ := c.CheckInPage(ctx, g, p2.NextBefore)
	if len(p2.Entries) != 100 || len(p3.Entries) != 50 || p3.NextBefore != 0 || p3.Entries[49].Seq != 0 || p2.Entries[0].Seq != 149 {
		t.Fatal(len(p2.Entries), len(p3.Entries), p3.NextBefore)
	}
	if err := c.LeaveGym(ctx, g); err != nil {
		t.Fatal(err)
	}
	if _, err := c.GetMember(ctx, g, "abc-12345"); !errors.Is(err, ErrGymClosed) {
		t.Fatal(err)
	}
}
