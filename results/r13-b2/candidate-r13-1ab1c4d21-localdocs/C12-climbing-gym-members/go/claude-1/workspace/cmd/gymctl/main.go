// gymctl: minimal controller. Usage: gymctl -addr HOST:PORT <command> args...
//   worker                                  run the Worker until interrupted
//   join GYM | leave GYM
//   register GYM CARD NAME TIER WAIVER(YYYY-MM-DD) BELAY(true|false)
//   update GYM CARD [name=..] [tier=..] [waiver=..] [belay=true|false]
//   member GYM CARD
//   checkin GYM CARD
//   log GYM [BEFORE]
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"time"

	"gymdir/gym"
)

func main() {
	addr := flag.String("addr", "127.0.0.1:8801", "Dex server address")
	cacheDir := flag.String("cache-dir", os.TempDir()+"/gymctl-cache", "blob cache dir")
	flag.Parse()
	args := flag.Args()
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, "command required")
		os.Exit(2)
	}
	if err := run(*addr, *cacheDir, args); err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}

func run(addr, cacheDir string, a []string) error {
	isWorker := a[0] == "worker"
	if !isWorker {
		cacheDir += "-client"
	}
	c, err := gym.NewController(addr, cacheDir, isWorker)
	if err != nil {
		return err
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		_ = c.Close(ctx)
	}()
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	need := func(n int) error {
		if len(a) < n {
			return fmt.Errorf("%s: missing arguments", a[0])
		}
		return nil
	}
	var out any
	switch a[0] {
	case "worker":
		sig := make(chan os.Signal, 1)
		signal.Notify(sig, os.Interrupt)
		fmt.Println("worker running")
		<-sig
		return nil
	case "join":
		if err = need(2); err == nil {
			err = c.JoinGym(ctx, a[1])
		}
	case "leave":
		if err = need(2); err == nil {
			err = c.LeaveGym(ctx, a[1])
		}
	case "register":
		if err = need(7); err == nil {
			b, _ := strconv.ParseBool(a[6])
			out, err = c.RegisterMember(ctx, a[1], gym.Member{CardNumber: a[2], Name: a[3], Tier: a[4], WaiverSigned: a[5], BelayCertified: b})
		}
	case "update":
		if err = need(3); err == nil {
			p := gym.MemberPatch{CardNumber: a[2]}
			for _, kv := range a[3:] {
				k, v, _ := strings.Cut(kv, "=")
				switch k {
				case "name":
					p.Name = &v
				case "tier":
					p.Tier = &v
				case "waiver":
					p.WaiverSigned = &v
				case "belay":
					b, _ := strconv.ParseBool(v)
					p.BelayCertified = &b
				}
			}
			out, err = c.UpdateMember(ctx, a[1], p)
		}
	case "member":
		if err = need(3); err == nil {
			out, err = c.GetMember(ctx, a[1], a[2])
		}
	case "checkin":
		if err = need(3); err == nil {
			out, err = c.CheckIn(ctx, a[1], a[2], time.Time{})
		}
	case "log":
		if err = need(2); err == nil {
			var before int64
			if len(a) > 2 {
				before, _ = strconv.ParseInt(a[2], 10, 64)
			}
			out, err = c.CheckInPage(ctx, a[1], before)
		}
	default:
		err = fmt.Errorf("unknown command %q", a[0])
	}
	if err != nil {
		return err
	}
	if out != nil {
		b, _ := json.MarshalIndent(out, "", "  ")
		fmt.Println(string(b))
	}
	return nil
}
