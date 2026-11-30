// Command controller starts the meter process and triggers its entry points.
//
//	controller -server 127.0.0.1:8801 demo
//	controller submit <meterID> <sequence> <volume>
//	controller progress <meterID>
//	controller resolve <meterID> retry|skip
package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"
	"strconv"
	"sync"
	"time"

	"meterflow/meter"
)

func main() {
	server := flag.String("server", "127.0.0.1:8801", "Dex Server address")
	flag.Parse()
	args := flag.Args()
	if len(args) == 0 {
		log.Fatal("usage: controller [-server addr] demo | submit <meter> <seq> <volume> | progress <meter> | resolve <meter> retry|skip")
	}
	cacheDir, err := os.MkdirTemp("", "meterflow-cache-")
	must(err)
	defer os.RemoveAll(cacheDir)
	c, err := meter.StartController(*server, cacheDir, meter.StubConsumption{}, meter.StubLeakDetection{})
	must(err)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	defer func() {
		stopCtx, stop := context.WithTimeout(context.Background(), 30*time.Second)
		defer stop()
		must(c.Stop(stopCtx))
	}()

	switch args[0] {
	case "submit":
		seq, _ := strconv.ParseInt(args[2], 10, 64)
		volume, _ := strconv.ParseFloat(args[3], 64)
		must(c.SubmitReading(ctx, meter.Reading{MeterID: args[1], Sequence: seq, Volume: volume}))
		fmt.Println("accepted")
	case "progress":
		p, err := c.GetProgress(ctx, args[1])
		must(err)
		fmt.Printf("%+v\n", p)
	case "resolve":
		must(c.ResolveFailedReading(ctx, args[1], args[2]))
		fmt.Println("decision sent")
	case "demo":
		demo(ctx, c)
	default:
		log.Fatalf("unknown command %q", args[0])
	}
}

// demo sends a burst of 50 readings, concurrently and with repeats, for one meter.
func demo(ctx context.Context, c *meter.Controller) {
	const meterID = "demo-meter-1"
	var wg sync.WaitGroup
	for seq := int64(1); seq <= 50; seq++ {
		for repeat := 0; repeat < 2; repeat++ { // gateway repeats
			wg.Add(1)
			go func() {
				defer wg.Done()
				must(c.SubmitReading(ctx, meter.Reading{MeterID: meterID, Sequence: seq, Volume: float64(seq)}))
			}()
		}
	}
	wg.Wait()
	p, err := c.GetProgress(ctx, meterID)
	must(err)
	fmt.Printf("progress while handling: %+v\n", p)
	handled, err := c.WaitUntilMeterIdle(ctx, meterID)
	must(err)
	fmt.Printf("run closed after handling %d readings in its last run\n", handled)
	p, err = c.GetProgress(ctx, meterID)
	must(err)
	fmt.Printf("after: %+v\n", p)
}

func must(err error) {
	if err != nil {
		log.Fatal(err)
	}
}
