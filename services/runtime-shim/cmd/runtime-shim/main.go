package main

import (
	"bufio"
	"fmt"
	"os"

	"github.com/Siemko/easier/services/runtime-shim/internal/redact"
)

func main() {
	r := redact.New(map[string]string{})
	scanner := bufio.NewScanner(os.Stdin)
	for scanner.Scan() {
		fmt.Println(r.Line(scanner.Text()))
	}
}
