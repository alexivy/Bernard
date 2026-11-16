// Read configuration with the same public parser used by original pi-connect.
package main

import (
	"encoding/json"
	"fmt"
	"github.com/tasercake/pi-connect/config"
	"os"
)

func main() {
	if len(os.Args) != 2 {
		os.Exit(2)
	}
	cfg, err := config.Load(os.Args[1])
	if err != nil {
		fmt.Fprintln(os.Stderr, "IM setup configuration is invalid")
		os.Exit(1)
	}
	for _, project := range cfg.Projects {
		if project.Name != "bernard" {
			continue
		}
		platforms := []map[string]any{}
		for _, platform := range project.Platforms {
			platforms = append(platforms, map[string]any{"type": platform.Type, "options": platform.Options})
		}
		if err := json.NewEncoder(os.Stdout).Encode(platforms); err != nil {
			os.Exit(1)
		}
		return
	}
	os.Exit(1)
}
