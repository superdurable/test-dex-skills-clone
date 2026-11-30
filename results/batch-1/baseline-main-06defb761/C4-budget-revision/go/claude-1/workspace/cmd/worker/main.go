// Command worker runs the budget revision Worker with fake external services.
package main

import (
	"context"
	"flag"
	"log"
	"os"
	"os/signal"
	"time"

	"budgetround/budgetround"
)

func main() {
	server := flag.String("server", "localhost:7233", "Dex Server address")
	cache := flag.String("cache", "", "blob cache directory (default: temp dir)")
	flag.Parse()
	dir := *cache
	if dir == "" {
		var err error
		if dir, err = os.MkdirTemp("", "budgetround-worker-"); err != nil {
			log.Fatal(err)
		}
		defer os.RemoveAll(dir)
	}
	app, err := budgetround.StartApplication(*server, dir, budgetround.NewFakeApprovals(), budgetround.NewFakeSpreadsheet())
	if err != nil {
		log.Fatal(err)
	}
	log.Println("worker registered; waiting for work")
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt)
	select {
	case <-stop:
	case err := <-app.WorkerFailed():
		log.Printf("worker stopped: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := app.Stop(ctx); err != nil {
		log.Printf("stop: %v", err)
	}
}
