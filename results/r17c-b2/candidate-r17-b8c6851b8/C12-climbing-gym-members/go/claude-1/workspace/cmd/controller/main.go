// Controller: starts the Worker and Client, then runs one command per stdin line
// (or the built-in scenario with `controller demo`). Server address comes from
// DEX_FLOW_SERVICE_ADDRESS (default 127.0.0.1:8801).
//
//	join <gym>                         leave <gym>
//	register <gym> <card> <name> <tier> <waiver YYYY-MM-DD> <belay true|false>
//	update <gym> <card> [name=..] [tier=..] [waiver=..] [belay=true|false]
//	get <gym> <card>                   checkin <gym> <card>
//	log <gym> [month seq]              (first page, or the cursor printed as "next")
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	"gymapp/gym"
)

func main() {
	addr := os.Getenv("DEX_FLOW_SERVICE_ADDRESS")
	if addr == "" {
		addr = "127.0.0.1:8801"
	}
	dir, err := os.MkdirTemp("", "gym-cache-")
	if err != nil {
		panic(err)
	}
	defer os.RemoveAll(dir)
	app, err := gym.Start(addr, dir)
	if err != nil {
		fmt.Fprintln(os.Stderr, "start:", err)
		os.Exit(1)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_ = app.Stop(ctx)
	}()
	var lines []string
	if len(os.Args) > 1 && os.Args[1] == "demo" {
		lines = []string{
			"join demo-" + strconv.FormatInt(time.Now().Unix(), 10),
		}
		g := strings.TrimPrefix(lines[0], "join ")
		lines = append(lines,
			"register "+g+" abc-12345 Ada gold 2026-01-02 false",
			"get "+g+"  ' ABC-12345'",
			"update "+g+" abc-12345 belay=true tier=platinum",
			"get "+g+" ABC-12345",
			"checkin "+g+" abc-12345", "checkin "+g+" ABC-12345",
			"log "+g, "leave "+g)
	} else {
		sc := bufio.NewScanner(os.Stdin)
		for sc.Scan() {
			lines = append(lines, sc.Text())
		}
	}
	for _, l := range lines {
		run(app, l)
	}
}

func run(app *gym.Application, line string) {
	f := strings.Fields(strings.ReplaceAll(line, "'", ""))
	if len(f) < 2 {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	now := time.Now()
	var err error
	switch f[0] {
	case "join":
		err = app.JoinGym(ctx, f[1], now)
	case "leave":
		err = app.LeaveGym(ctx, f[1], now)
	case "register":
		if len(f) < 7 {
			err = fmt.Errorf("usage: register gym card name tier waiver belay")
			break
		}
		b, _ := strconv.ParseBool(f[6])
		err = app.RegisterMember(ctx, f[1], gym.Member{Card: f[2], Name: f[3], Tier: f[4], WaiverSigned: f[5], BeltCertified: b})
	case "update":
		u := gym.MemberUpdate{Card: f[2]}
		for _, kv := range f[3:] {
			k, v, _ := strings.Cut(kv, "=")
			switch k {
			case "name":
				u.Name = &v
			case "tier":
				u.Tier = &v
			case "waiver":
				u.WaiverSigned = &v
			case "belay":
				b, _ := strconv.ParseBool(v)
				u.BeltCertified = &b
			}
		}
		err = app.UpdateMember(ctx, f[1], u)
	case "get":
		var m gym.Member
		var found bool
		m, found, err = app.GetMember(ctx, f[1], strings.Join(f[2:], " "))
		if err == nil {
			out, _ := json.Marshal(map[string]any{"found": found, "member": m})
			fmt.Println(string(out))
			return
		}
	case "checkin":
		err = app.RecordCheckIn(ctx, f[1], f[2], now)
	case "log":
		var cur *gym.Cursor
		if len(f) >= 4 {
			s, _ := strconv.ParseInt(f[3], 10, 64)
			cur = &gym.Cursor{Month: f[2], Seq: s}
		}
		var p gym.Page
		p, err = app.ListCheckIns(ctx, f[1], cur, now)
		if err == nil {
			out, _ := json.Marshal(p)
			fmt.Println(string(out))
			return
		}
	default:
		err = fmt.Errorf("unknown command %q", f[0])
	}
	if err != nil {
		fmt.Println("ERROR:", err)
		return
	}
	fmt.Println("ok:", line)
}
