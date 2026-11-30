// Command controller starts the gym process (Worker + Client) against a Dex
// server, triggers every user action, and reads the state back.
//
//	go run ./cmd/controller -addr 127.0.0.1:8801 [-checkins 1250]
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"sync"
	"time"

	"climbgym/gym"
)

func must(err error) {
	if err != nil {
		log.Fatalf("FAIL: %v", err)
	}
}

func ptr[T any](v T) *T { return &v }

func main() {
	addr := flag.String("addr", "127.0.0.1:8801", "Dex server gRPC address")
	checkins := flag.Int("checkins", 1250, "check-ins to record")
	gymID := flag.String("gym", fmt.Sprintf("demo-%d", time.Now().Unix()), "gym id")
	flag.Parse()

	cache, err := os.MkdirTemp("", "gym-cache-")
	must(err)
	defer os.RemoveAll(cache)
	app, err := gym.Start(*addr, cache)
	must(err)
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		must(app.Stop(ctx))
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()

	// Gym joins the chain.
	must(app.OpenGym(ctx, *gymID))
	fmt.Println("gym opened:", *gymID)

	// Register with messy card numbers; lookup with another spelling.
	_, err = app.RegisterMember(ctx, *gymID, gym.Member{Card: " abc-12345", Name: "Ada", Tier: "basic", WaiverSigned: "2026-01-05"})
	must(err)
	_, err = app.RegisterMember(ctx, *gymID, gym.Member{Card: "ABC-12345"})
	if !errors.Is(err, gym.ErrMemberExists) {
		log.Fatalf("FAIL: expected exists, got %v", err)
	}
	m, err := app.GetMember(ctx, *gymID, "aBc -12345 ")
	must(err)
	fmt.Printf("lookup: %+v\n", m)

	// Many desks register different members at once.
	var wg sync.WaitGroup
	for i := 0; i < 40; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, err := app.RegisterMember(ctx, *gymID, gym.Member{Card: fmt.Sprintf("xy-%05d", i), Name: fmt.Sprintf("Member %d", i), Tier: "basic"})
			must(err)
		}(i)
	}
	wg.Wait()
	fmt.Println("registered 40 members concurrently")

	// Two desks update the same member at once: nothing may be lost.
	var busy, ok int
	var mu sync.Mutex
	for _, p := range []gym.MemberPatch{{Tier: ptr("premium")}, {BelayCertified: ptr(true)}, {Name: ptr("Ada L.")}} {
		wg.Add(1)
		go func(p gym.MemberPatch) {
			defer wg.Done()
			for {
				_, err := app.UpdateMember(ctx, *gymID, "ABC-12345", p)
				if errors.Is(err, gym.ErrBusy) {
					mu.Lock()
					busy++
					mu.Unlock()
					continue
				}
				must(err)
				mu.Lock()
				ok++
				mu.Unlock()
				return
			}
		}(p)
	}
	wg.Wait()
	m, err = app.GetMember(ctx, *gymID, "abc-12345")
	must(err)
	fmt.Printf("after concurrent updates (busy retries=%d): %+v\n", busy, m)
	if m.Tier != "premium" || !m.BelayCertified || m.Name != "Ada L." {
		log.Fatal("FAIL: lost update")
	}
	_, err = app.UpdateMember(ctx, *gymID, "nobody-1", gym.MemberPatch{Tier: ptr("x")})
	fmt.Println("update unknown member ->", err)

	// Check-ins from several desks.
	for d := 0; d < 5; d++ {
		wg.Add(1)
		go func(d int) {
			defer wg.Done()
			for i := d; i < *checkins; i += 5 {
				for {
					err := app.CheckIn(ctx, *gymID, fmt.Sprintf("xy-%05d", i%40), time.Time{})
					if errors.Is(err, gym.ErrBusyLog) {
						time.Sleep(50 * time.Millisecond)
						continue
					}
					must(err)
					break
				}
			}
		}(d)
	}
	wg.Wait()
	for {
		n, err := app.LogSize(ctx, *gymID)
		must(err)
		if n >= int64(*checkins) {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}

	// Page through the log newest first.
	first, err := app.CheckInPage(ctx, *gymID, 0)
	must(err)
	again, err := app.CheckInPage(ctx, *gymID, first.Cursor)
	must(err)
	if fmt.Sprint(first.Entries) != fmt.Sprint(again.Entries) {
		log.Fatal("FAIL: page changed on re-read")
	}
	total, pages, cursor := 0, 0, int64(0)
	next := int64(-1)
	lastSeq := int64(1 << 62)
	for {
		p, err := app.CheckInPage(ctx, *gymID, cursor)
		must(err)
		for _, e := range p.Entries {
			if e.Seq != lastSeq-1 && lastSeq != 1<<62 {
				log.Fatalf("FAIL: gap at %d", e.Seq)
			}
			lastSeq = e.Seq
		}
		total += len(p.Entries)
		pages++
		if !p.HasMore {
			break
		}
		cursor, next = p.Next, p.Next
	}
	_ = next
	fmt.Printf("paged %d entries in %d pages (newest first), page 1 newest seq=%d\n", total, pages, first.Entries[0].Seq)
	if total != *checkins {
		log.Fatal("FAIL: entry count")
	}

	// Gym leaves the chain: everything closes together.
	must(app.CloseGym(ctx, *gymID))
	_, err = app.GetMember(ctx, *gymID, "abc-12345")
	fmt.Println("lookup after leaving ->", err)
	if !errors.Is(err, gym.ErrGymClosed) {
		log.Fatal("FAIL: expected closed")
	}
	fmt.Println("OK")
}
