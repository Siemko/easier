package main

import (
	"log"
	"net/http"
	"os"

	"github.com/Siemko/easier/services/iap/internal/proxy"
)

func main() {
	port := os.Getenv("IAP_PORT")
	if port == "" {
		port = "8080"
	}
	addr := ":" + port
	log.Printf("easier-iap listening on %s", addr)
	if err := http.ListenAndServe(addr, proxy.NewHandler()); err != nil {
		log.Fatal(err)
	}
}
