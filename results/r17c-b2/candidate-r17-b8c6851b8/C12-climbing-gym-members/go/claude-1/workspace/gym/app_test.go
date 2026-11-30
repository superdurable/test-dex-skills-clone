package gym

import (
	"context"
	"fmt"
	"os"
	"sync"
	"testing"
	"time"
)

// Needs a running Dex Server: DEX_FLOW_SERVICE_ADDRESS=host:port go test ./gym
func TestConcurrent(t *testing.T) {
	addr := os.Getenv("DEX_FLOW_SERVICE_ADDRESS")
	if addr == "" {
		t.Skip("no Dex Server")
	}
	app, err := Start(addr, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer app.Stop(context.Background())
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	g := fmt.Sprintf("t-%d", time.Now().UnixNano())
	if err := app.JoinGym(ctx, g, time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := app.RegisterMember(ctx, g, Member{Card: "x-1", Name: "n"}); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := app.RecordCheckIn(ctx, g, "x-1", time.Now()); err != nil {
				t.Error(err)
			}
		}()
	}
	tier, belay := "gold", true
	wg.Add(2)
	go func() { defer wg.Done(); app.UpdateMember(ctx, g, MemberUpdate{Card: " X-1", Tier: &tier}) }()
	go func() { defer wg.Done(); app.UpdateMember(ctx, g, MemberUpdate{Card: "x-1 ", BeltCertified: &belay}) }()
	wg.Wait()
	m, _, _ := app.GetMember(ctx, g, "X-1")
	if m.Tier != "gold" || !m.BeltCertified {
		t.Fatalf("lost update: %+v", m)
	}
	p, err := app.ListCheckIns(ctx, g, nil, time.Now())
	if err != nil || len(p.Entries) != 20 {
		t.Fatalf("log %v %d", err, len(p.Entries))
	}
	_ = app.LeaveGym(ctx, g, time.Now())
}
