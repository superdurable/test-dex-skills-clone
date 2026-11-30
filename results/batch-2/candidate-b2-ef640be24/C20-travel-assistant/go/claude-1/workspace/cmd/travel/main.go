// Command travel runs the travel assistant Worker and the HTTP controller,
// wired to the fixed-result services.
package main

import (
	"context"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"time"

	"travelassistant/controller"
	"travelassistant/fakes"
	"travelassistant/travel"
)

func main() {
	dexAddress := flag.String("dex", "127.0.0.1:8801", "Dex Server address printed by `dexcli dev`")
	listen := flag.String("listen", "127.0.0.1:8080", "controller HTTP address")
	flag.Parse()

	cacheDir, err := os.MkdirTemp("", "travel-cache-")
	if err != nil {
		log.Fatal(err)
	}
	defer os.RemoveAll(cacheDir)
	services, _ := fakes.Services()
	app, err := travel.StartApplication(*dexAddress, cacheDir, services)
	if err != nil {
		log.Fatal(err)
	}
	server := &http.Server{Addr: *listen, Handler: controller.New(app).Handler()}
	go func() {
		if err := server.ListenAndServe(); err != http.ErrServerClosed {
			log.Fatal(err)
		}
	}()
	log.Printf("travel assistant: controller on http://%s, Dex at %s", *listen, *dexAddress)

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt)
	<-stop
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_ = server.Shutdown(ctx) // stop admitting requests first, then drain the Worker
	if err := app.Stop(ctx); err != nil {
		log.Print(err)
	}
}
